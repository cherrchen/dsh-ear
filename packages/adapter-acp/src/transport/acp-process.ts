/**
 * Process transport for the Generic ACP Adapter: spawns the harness command,
 * wires its stdio into an ACP ndjson stream, keeps a bounded stderr tail for
 * failure diagnostics, and terminates the whole process tree on close.
 *
 * @module @dsh-ear/adapter-acp/transport/acp-process
 */

import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import os from 'node:os'
import type { AgentDefinition } from '@dsh-ear/contracts'
import { ndJsonStream } from '@agentclientprotocol/sdk'
import type { Stream } from '@agentclientprotocol/sdk'

/** How much stderr history is retained for failure details. */
export const STDERR_TAIL_BYTES = 64 * 1024

/** Injected process factory; tests substitute a fake child. */
export type SpawnImpl = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

/** Terminal facts of the spawned process. */
export interface AcpProcessExit {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  /** Present when the process could not be spawned at all (e.g. ENOENT). */
  readonly spawnError?: Error
}

/** A live harness process plus its ACP stream. */
export interface AcpProcess {
  readonly pid: number | undefined
  /** Bidirectional ACP message stream over the child's stdin/stdout. */
  readonly stream: Stream
  /** Resolves once, on process exit or spawn error. */
  readonly exited: Promise<AcpProcessExit>
  /** Last {@link STDERR_TAIL_BYTES} of stderr, lossy UTF-8. */
  stderrTail(): string
  /** Whether {@link close} was already requested. */
  readonly closing: boolean
  /**
   * Terminate the process tree: SIGTERM to the process group, then SIGKILL
   * after `shutdownGraceMs`. Resolves once the process has exited.
   */
  close(graceMs: number): Promise<void>
}

/**
 * POSIX system base variables admitted by the `minimal` environment policy.
 * Locale `LC_*` variables are admitted by prefix, not by this list.
 */
export const POSIX_BASE_ENV: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TERM',
  'TMPDIR',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
]

/** Windows system base variables admitted by the `minimal` environment policy. */
export const WINDOWS_BASE_ENV: readonly string[] = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'COMMONPROGRAMFILES',
  'TEMP',
  'TMP',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
]

/** Environment variable name admitted by `passEnv` and `launch.env`. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function copyEnv(name: string, target: NodeJS.ProcessEnv): void {
  const value = process.env[name]
  if (value !== undefined) target[name] = value
}

/**
 * The `minimal` policy environment: system base variables (platform-specific,
 * plus `LC_*`), the explicitly passed-through names, and finally the
 * definition's `launch.env` additions.
 */
function minimalLaunchEnv(definition: AgentDefinition): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of process.platform === 'win32' ? WINDOWS_BASE_ENV : POSIX_BASE_ENV) {
    copyEnv(name, env)
  }
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('LC_')) copyEnv(name, env)
  }
  for (const name of definition.launch.passEnv ?? []) {
    // Names come from validated config; a malformed name is ignored rather than
    // widening the allowlist with an unexpected key.
    if (typeof name === 'string' && ENV_NAME.test(name)) copyEnv(name, env)
  }
  return { ...env, ...definition.launch.env }
}

/**
 * Environment handed to the harness process (ADR-0010).
 *
 * The default `minimal` policy carries only the platform's system base
 * variables, {@link AgentLaunchSpec.passEnv} entries, and the definition's
 * `launch.env`. Host-only secrets (`DEEPSEEK*`, `DSH_*`, cloud credentials,
 * Desktop/Web tokens) stay out of the harness process unless the runtime
 * explicitly opts into `envPolicy: 'inherit'` or names the variable in
 * `passEnv`.
 * @param definition - launch definition whose policy and additions decide the result.
 * @returns the environment object handed to `spawn`.
 */
export function buildLaunchEnv(definition: AgentDefinition): NodeJS.ProcessEnv {
  const policy = definition.launch.envPolicy === 'inherit' ? 'inherit' : 'minimal'
  if (policy === 'inherit') return { ...process.env, ...definition.launch.env }
  return minimalLaunchEnv(definition)
}

/**
 * Working directory of the harness process itself (NOT the session cwd, which
 * travels inside ACP `session/new`). Defaults to the user's home directory;
 * `runtimeOptions.processCwd` overrides it for harnesses that resolve
 * resources relative to their own cwd.
 */
export function resolveProcessCwd(definition: AgentDefinition): string {
  const override = definition.runtimeOptions?.['processCwd']
  return typeof override === 'string' && override.length > 0 ? override : os.homedir()
}

/**
 * Spawn one harness process. The child gets `detached: true` on POSIX so it
 * leads its own process group and {@link AcpProcess.close} can signal the
 * whole tree (harnesses spawn their own children). On Windows `detached` is
 * off and the tree is killed through `taskkill /T /F` — implemented but NOT
 * VERIFIED on this platform.
 */
export function spawnAcpProcess(
  definition: AgentDefinition,
  options: { spawnImpl?: SpawnImpl; shutdownGraceMs: number },
): AcpProcess {
  const spawnImpl = options.spawnImpl ?? nodeSpawn
  const isWindows = process.platform === 'win32'
  const child = spawnImpl(definition.launch.command, [...definition.launch.args], {
    env: buildLaunchEnv(definition),
    cwd: resolveProcessCwd(definition),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: !isWindows,
    windowsHide: true,
  })

  let spawnError: Error | undefined
  const exited = new Promise<AcpProcessExit>((resolve) => {
    let settled = false
    const finish = (exit: AcpProcessExit): void => {
      if (settled) return
      settled = true
      resolve(exit)
    }
    child.once('error', (error: Error) => {
      spawnError = error
      finish({ code: null, signal: null, spawnError: error })
    })
    child.once('exit', (code, signal) => {
      finish({ code, signal, ...(spawnError === undefined ? {} : { spawnError }) })
    })
    // 'close' covers the case where stdio ends without an 'exit' event.
    child.once('close', (code, signal) => {
      finish({ code, signal, ...(spawnError === undefined ? {} : { spawnError }) })
    })
  })

  // Bounded stderr tail for failure diagnostics only.
  const stderrChunks: Buffer[] = []
  let stderrBytes = 0
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk)
    stderrBytes += chunk.length
    while (stderrBytes > STDERR_TAIL_BYTES && stderrChunks.length > 0) {
      const head = stderrChunks[0]!
      const overflow = stderrBytes - STDERR_TAIL_BYTES
      if (head.length <= overflow) {
        stderrChunks.shift()
        stderrBytes -= head.length
      } else {
        stderrChunks[0] = head.subarray(overflow)
        stderrBytes -= overflow
      }
    }
  })

  // ndJsonStream(output, input): `output` is where WE write (child stdin),
  // `input` is where we read (child stdout).
  const stdin = Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>
  const stdout = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>
  const stream = ndJsonStream(stdin, stdout)

  let closing = false
  let closePromise: Promise<void> | undefined

  const signalGroup = (signal: NodeJS.Signals): void => {
    const pid = child.pid
    if (pid === undefined) return
    try {
      if (isWindows) {
        // Windows has no process groups for kill(); taskkill /T walks the tree.
        // NOT VERIFIED: no Windows host was available when this was written.
        nodeSpawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }).unref()
        return
      }
      // Negative pid signals the whole process group (detached: true).
      process.kill(-pid, signal)
    } catch {
      try {
        child.kill(signal)
      } catch {
        // Process already gone.
      }
    }
  }

  const close = (graceMs: number): Promise<void> => {
    if (closePromise !== undefined) return closePromise
    closing = true
    closePromise = (async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      signalGroup('SIGTERM')
      const winner = await Promise.race([
        exited.then(() => 'exited' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), graceMs)),
      ])
      if (winner === 'timeout') {
        signalGroup('SIGKILL')
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, graceMs))])
      } else {
        // The leader exited within the grace window, but harness children in
        // the same process group may still be running — they already saw
        // SIGTERM and had the whole grace period to exit.
        signalGroup('SIGKILL')
      }
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
    })()
    return closePromise
  }

  return {
    get pid() {
      return child.pid
    },
    get closing() {
      return closing
    },
    stream,
    exited,
    stderrTail: () => Buffer.concat(stderrChunks).toString('utf8'),
    close,
  }
}
