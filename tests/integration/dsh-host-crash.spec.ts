/**
 * Host-crash lane (gate G6.1e) — a REAL `dsh` child process, SIGKILLed
 * mid-turn, then respawned against the same `$DSH_HOME`.
 *
 * The in-process lane cannot produce this state: every graceful teardown
 * path cancels the turn and balances the log before the binding store
 * closes. SIGKILL skips all of it — the session log is left with an OPEN
 * `turn/start` and the fixture harness is orphaned (a grandchild SIGKILL
 * cannot reap; that residue is asserted and cleaned up explicitly).
 *
 * On respawn the plugin's eager re-registration runs `resumeExternalSession`;
 * upstream `sessionData.open(write)` reads the stored log and stores the
 * synthetic `turn/end {kind:'interrupted'}` that balances the orphaned turn —
 * and the next prompt resumes the SAME external session on a new harness
 * process.
 *
 * The spec drives the real `/api` wire surface exactly as a browser does:
 * the child's stdout `dsh web: <authenticatedUrl>` is traded for the
 * session cookie, then `POST /api/<ns>/<method>` with the client-request
 * envelope.
 *
 * Lane: `pnpm test:host` (opt-in). Requires `pnpm build` first.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dshRuntimeLib, prepareScratchHome, writeOverlay, type DshRuntimeLib } from './support/host.ts'

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')

interface WireEvent {
  readonly seq: number
  readonly type: string
  readonly data: unknown
}

interface RpcResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly code: string; readonly message: string }
}

interface DshChild {
  readonly proc: ChildProcess
  readonly origin: string
  readonly cookie: string
  readonly stderr: string[]
}

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let overlayPath = ''
let pidFile = ''
let storeFile = ''
let subPidFile = ''
let mcpLogPath = ''
let scriptedCallsLog = ''
const children: DshChild[] = []
const orphanPids: number[] = []

let externalSessionId = ''

function isPidAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readPid(path = pidFile): number | undefined {
  if (!existsSync(path)) return undefined
  const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

function readStore(): { counter: number; sessions: Record<string, unknown> } {
  return JSON.parse(readFileSync(storeFile, 'utf8')) as {
    counter: number
    sessions: Record<string, unknown>
  }
}

/** Wait for the child's `dsh web: <url>` readiness line. */
function waitForReadyUrl(proc: ChildProcess, stderr: string[], timeoutMs = 90_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(
        new Error(
          `dsh child did not print its URL within ${timeoutMs}ms; stderr: ${stderr.join('').slice(-2000)}`,
        ),
      )
    }, timeoutMs)
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const match = /dsh web: (https?:\/\/\S+)/.exec(buffer)
      if (match !== null) {
        cleanup()
        resolve(match[1]!)
      }
    }
    const onExit = (code: number | null) => {
      cleanup()
      reject(
        new Error(
          `dsh child exited ${code} before printing its URL; stderr: ${stderr.join('').slice(-2000)}`,
        ),
      )
    }
    const cleanup = () => {
      clearTimeout(timer)
      proc.stdout?.off('data', onData)
      proc.off('exit', onExit)
    }
    proc.stdout?.on('data', onData)
    proc.on('exit', onExit)
  })
}

/** Spawn the real `dsh` CLI and complete the browser auth exchange. */
async function startDsh(): Promise<DshChild> {
  const cli = lib.resolveDshCliPath()
  const proc = spawn(
    process.execPath,
    [cli, '--profile', 'web', '--patch', overlayPath, '--port', '0', '--host', '127.0.0.1', '--no-open'],
    {
      env: { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const stderr: string[] = []
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr.push(chunk.toString('utf8'))
    if (stderr.length > 200) stderr.shift()
  })
  const readyUrl = await waitForReadyUrl(proc, stderr)
  // Trade the launch token for the signed session cookie — the same
  // exchange `GET /?token=…` performs for a browser.
  const exchange = await fetch(readyUrl, { redirect: 'manual' })
  expect([302, 303], 'token exchange redirect status').toContain(exchange.status)
  const setCookies = exchange.headers.getSetCookie()
  expect(setCookies.length).toBeGreaterThan(0)
  const cookie = setCookies[0]!.split(';', 1)[0]!
  const origin = new URL(readyUrl).origin
  const child: DshChild = { proc, origin, cookie, stderr }
  children.push(child)
  return child
}

async function apiCall(
  child: DshChild,
  namespace: string,
  method: string,
  request: Record<string, unknown>,
): Promise<RpcResult> {
  const endpoint = `${namespace}/${method}`
  const response = await fetch(`${child.origin}/api/${endpoint}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: child.cookie,
      origin: child.origin,
    },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: randomUUID(),
      method: endpoint,
      // The gateway keys arguments by the host method's parameter name.
      payload: { args: endpoint === 'session/list' ? { _request: request } : { request } },
    }),
  })
  expect(response.status, `POST /api/${endpoint} status`).toBe(200)
  const envelope = (await response.json()) as {
    type: string
    result: RpcResult
  }
  expect(envelope.type).toBe('server-response')
  return envelope.result
}

async function apiOk<T>(
  child: DshChild,
  namespace: string,
  method: string,
  request: Record<string, unknown>,
): Promise<T> {
  const result = await apiCall(child, namespace, method, request)
  expect(result.ok, `${namespace}/${method} ok: ${JSON.stringify(result.error)}`).toBe(true)
  return result.value as T
}

async function sessionEvents(child: DshChild, sessionId: string): Promise<WireEvent[]> {
  const bySeq = new Map<number, WireEvent>()
  let beforeSeq: number | undefined
  for (let page = 0; page < 50; page += 1) {
    const request: Record<string, unknown> = {
      address: { kind: 'session', sessionId },
      maxMessages: 500,
    }
    if (beforeSeq !== undefined) request.beforeSeq = beforeSeq
    const result = await apiCall(child, 'session', 'events', request)
    // Before eager re-registration announces the session, the address does
    // not resolve — treat it as "no events yet" so waitFor keeps polling.
    if (!result.ok) {
      if (result.error?.code === 'session/not-found') return []
      throw new Error(`session/events failed: ${JSON.stringify(result.error)}`)
    }
    const page = result.value as { records?: { event?: WireEvent }[]; hasMore?: boolean }
    let added = 0
    let minSeq = Number.POSITIVE_INFINITY
    for (const record of page.records ?? []) {
      const event = record.event
      if (event === undefined || bySeq.has(event.seq)) continue
      bySeq.set(event.seq, event)
      added += 1
      minSeq = Math.min(minSeq, event.seq)
    }
    if (page.hasMore !== true || added === 0) break
    beforeSeq = Number.isFinite(minSeq) ? minSeq : undefined
    if (beforeSeq === undefined) break
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

function lastTurnEnd(events: readonly WireEvent[]): { kind?: string; error?: { code?: string } } | undefined {
  const last = events.filter((event) => event.type === 'turn/end').at(-1)
  return (last?.data as { reason?: { kind?: string; error?: { code?: string } } } | undefined)?.reason
}

async function sessionState(child: DshChild, sessionId: string): Promise<{ running: boolean }> {
  return apiOk(child, 'session', 'state', { sessionId })
}

/**
 * Locate the session's durable JSONL log under `$DSH_HOME/sessions/`, if the
 * write-behind pipeline has materialized it yet. Generation filename is an
 * upstream contract pinned by the DSH version; any `session.*` log counts.
 */
function sessionLogPath(sessionId: string): string | undefined {
  const sessionsRoot = join(home, 'sessions')
  if (!existsSync(sessionsRoot)) return undefined
  for (const workspace of readdirSync(sessionsRoot)) {
    const dir = join(sessionsRoot, workspace, sessionId)
    if (!existsSync(dir)) continue
    const log = readdirSync(dir).find(
      (name) => name.startsWith('session.') && (name.endsWith('.zstd') || name.endsWith('.jsonl')),
    )
    if (log !== undefined) return join(dir, log)
  }
  return undefined
}

async function sessionWait(
  child: DshChild,
  sessionId: string,
  timeoutMs: number,
): Promise<{ reason: string }> {
  return apiOk(child, 'session', 'wait', { sessionId, timeoutMs })
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await delay(150)
  }
}

function stopChild(child: DshChild | undefined): Promise<void> {
  if (child === undefined || child.proc.exitCode !== null || child.proc.killed) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.proc.kill('SIGKILL')
      resolve()
    }, 15_000)
    child.proc.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.proc.kill('SIGTERM')
  })
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`crash-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  expect(existsSync(fixtureAgent)).toBe(true)
  pidFile = join(home, 'kill.pid')
  storeFile = join(home, 'kill.sessions.json')
  subPidFile = join(home, 'sub.pid')
  mcpLogPath = join(home, 'sub.mcp.jsonl')
  scriptedCallsLog = join(home, 'scripted.calls.jsonl')
  process.env.DSH_TELEMETRY_DISABLED = '1'
  process.env.SCRIPTED_CALLS_LOG = scriptedCallsLog
  overlayPath = writeOverlay(
    home,
    'ear-crash.overlay.yml',
    [
      '- id: dsh-ear-service',
      '  config:',
      '    agents:',
      '      - id: "fixture-kill"',
      '        displayName: "fixture-kill"',
      `        command: ${JSON.stringify(process.execPath)}`,
      '        args:',
      `          - ${JSON.stringify(fixtureAgent)}`,
      '        env:',
      '          FIXTURE_SCENARIO: "slow,resume"',
      `          FIXTURE_SESSION_STORE: ${JSON.stringify(storeFile)}`,
      `          FIXTURE_PIDFILE: ${JSON.stringify(pidFile)}`,
      '      - id: "fixture-kill-sub"',
      '        displayName: "fixture-kill-sub"',
      `        command: ${JSON.stringify(process.execPath)}`,
      '        args:',
      `          - ${JSON.stringify(fixtureAgent)}`,
      '        env:',
      '          FIXTURE_SCENARIO: "mcp,resume"',
      `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, 'sub.sessions.json'))}`,
      `          FIXTURE_PIDFILE: ${JSON.stringify(subPidFile)}`,
      `          FIXTURE_MCP_LOG: ${JSON.stringify(mcpLogPath)}`,
      '        nativeSubagents: true',
      '',
    ].join('\n'),
  )
  expect(await lib.installPluginProfile('web', home), 'plugin install').toBe(0)
  const scriptedFixture = join(lib.REPO_ROOT, '..', '..', 'tests', 'fixtures', 'scripted-llm-plugin')
  expect(existsSync(scriptedFixture), `scripted fixture plugin exists at ${scriptedFixture}`).toBe(true)
  expect(await lib.installPluginProfile('web', home, scriptedFixture), 'scripted plugin install').toBe(0)
}, 600_000)

afterAll(async () => {
  for (const child of children.splice(0)) {
    const tail = child.stderr.slice(-10).join('')
    if (tail.trim().length > 0) console.log(`[host-crash] ${child.origin} stderr tail:\n${tail}`)
    await stopChild(child)
  }
  // SIGKILL orphans the fixture grandchild — reap it explicitly.
  for (const pid of orphanPids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}, 120_000)

describe('host SIGKILL mid-turn → interrupted closer → resume (G6.1e)', () => {
  it('crash leaves an open turn; respawn balances it and resumes', async () => {
    // Boot #1: create the external session and start a slow turn.
    const child1 = await startDsh()
    const created = await apiOk<{ sessionId: string }>(
      child1,
      'externalAgentRuntime',
      'createExternalSession',
      {
        agentId: 'fixture-kill',
        cwd: workdir,
      },
    )
    externalSessionId = created.sessionId
    expect(externalSessionId).not.toBe('')

    await apiOk(child1, 'session', 'prompt', {
      requestId: 'req-kill-1',
      sessionId: externalSessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'slow turn before SIGKILL' }],
    })
    await waitFor(async () => (await sessionState(child1, externalSessionId)).running, 30_000, 'turn running')

    // The JSONL backend is write-behind (~200ms batching window): a SIGKILL
    // inside that window legitimately loses the just-appended events — with
    // nothing earlier materialized the session "never existed". Wait until
    // turn/start is in the live log AND the durable log has materialized past
    // its drain window, so the crash leaves a DURABLE open turn for
    // sessionData.open(write) to balance.
    await waitFor(
      async () =>
        (await sessionEvents(child1, externalSessionId)).some((event) => event.type === 'turn/start'),
      30_000,
      'turn/start appended',
    )
    await waitFor(
      async () => sessionLogPath(externalSessionId) !== undefined,
      30_000,
      'session log materialized',
    )
    await delay(600)

    // The fixture harness pid BEFORE the kill — it becomes an orphan.
    const fixturePidBefore = readPid()
    expect(fixturePidBefore, 'fixture pid recorded').toBeDefined()
    const storeBefore = readStore()

    // SIGKILL: no graceful dispose, no turn/end, no binding close.
    child1.proc.kill('SIGKILL')
    await new Promise<void>((resolve) => child1.proc.once('exit', () => resolve()))
    orphanPids.push(fixturePidBefore!)
    // The fixture grandchild cannot be reaped by SIGKILL — record whether it
    // survived (stdin EOF may still end it) for the report; afterAll reaps.
    console.log(
      `[host-crash] orphan fixture pid ${fixturePidBefore} alive after SIGKILL: ${isPidAlive(fixturePidBefore)}`,
    )
    console.log(`[host-crash] child1 stderr tail:\n${child1.stderr.slice(-30).join('')}`)

    // Boot #2 against the same home: eager re-registration resumes the
    // binding and appends the interrupted closer for the orphaned turn.
    const child2 = await startDsh()
    await waitFor(
      async () => {
        const events = await sessionEvents(child2, externalSessionId)
        return events.some(
          (event) =>
            event.type === 'turn/end' &&
            (event.data as { reason?: { kind?: string } }).reason?.kind === 'interrupted',
        )
      },
      60_000,
      'interrupted turn/end appended after respawn',
    )

    const events = await sessionEvents(child2, externalSessionId)
    const ends = events.filter((event) => event.type === 'turn/end')
    // Exactly one turn/end — the synthetic interrupted closer balancing the
    // orphaned turn/start; no second fabricated close.
    expect(ends).toHaveLength(1)
    expect(lastTurnEnd(events)?.kind).toBe('interrupted')
    // The log still holds the orphaned turn/start it balances; rc.4 repair
    // closes the harness step before closing its turn.
    expect(events.filter((event) => event.type === 'turn/start')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'step/start')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'step/end')).toHaveLength(1)

    // Resume works: the next prompt attaches lazily on a NEW harness
    // process and completes a second turn on the SAME external session.
    // The interrupted closer is persisted before agents.announce completes.
    // Wait for publication before prompting, or the native resolver can still
    // encounter the unregistered external preset during cold boot.
    await waitFor(
      async () => {
        const { items } = await apiOk<{ items: { sessionId: string; agentAvailable: boolean }[] }>(
          child2,
          'session',
          'list',
          {},
        )
        return items.some((item) => item.sessionId === externalSessionId && item.agentAvailable)
      },
      30_000,
      'external agent available after re-registration',
    )
    await apiOk(child2, 'session', 'prompt', {
      requestId: 'req-kill-2',
      sessionId: externalSessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'after host crash' }],
    })
    const waited = await sessionWait(child2, externalSessionId, 60_000)
    expect(waited.reason).toBe('idle')
    const after = await sessionEvents(child2, externalSessionId)
    expect(lastTurnEnd(after)?.kind).toBe('completed')
    expect(after.filter((event) => event.type === 'turn/start')).toHaveLength(2)
    expect(after.filter((event) => event.type === 'step/start')).toHaveLength(2)
    expect(after.filter((event) => event.type === 'step/end')).toHaveLength(2)

    // Same external session: the fixture store gained no new session and
    // the counter did not move (resume, not recreate).
    const storeAfter = readStore()
    expect(storeAfter.counter).toBe(storeBefore.counter)
    expect(Object.keys(storeAfter.sessions).sort()).toEqual(Object.keys(storeBefore.sessions).sort())

    // The respawned fixture is a different process; the orphaned one from
    // the SIGKILL is reaped in afterAll (SIGKILL cannot reach grandchildren).
    const fixturePidAfter = readPid()
    expect(fixturePidAfter).toBeDefined()
    expect(fixturePidAfter).not.toBe(fixturePidBefore)
    expect(isPidAlive(fixturePidAfter)).toBe(true)

    // Graceful stop of child2 leaves no fixture process behind.
    await stopChild(child2)
    await waitFor(async () => !isPidAlive(fixturePidAfter), 30_000, 'respawned fixture exits')
  }, 300_000)
})

// ---------------------------------------------------------------------------
// ADR-0015: SIGKILL while a delegated child is running
// ---------------------------------------------------------------------------

interface McpLogLine {
  readonly ts: number
  readonly event: string
  readonly sessionId?: string
  readonly tools?: string[]
  readonly tool?: string
  readonly isError?: boolean
  readonly text?: string
}

function readMcpLog(): McpLogLine[] {
  if (!existsSync(mcpLogPath)) return []
  return readFileSync(mcpLogPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as McpLogLine)
}

/** The latest MCP call result for one exposed tool name suffix, parsed as JSON when possible. */
function lastToolResult(toolSuffix: string): { isError: boolean; json: any; text: string } {
  const entry = readMcpLog()
    .filter((line) => line.event === 'mcp-call' && line.tool?.endsWith(toolSuffix))
    .at(-1)
  expect(entry, `mcp-call log entry for ${toolSuffix}`).toBeDefined()
  let json: any
  try {
    json = JSON.parse(entry?.text ?? '')
  } catch {
    json = undefined
  }
  return { isError: entry?.isError === true, json, text: entry?.text ?? '' }
}

/** Exposed (possibly prefixed) MCP names of the delegation tools from the latest connect. */
function exposedDelegationTools(): { start: string; status: string } {
  const connect = readMcpLog()
    .filter((line) => line.event === 'mcp-connect')
    .at(-1)
  const names = connect?.tools ?? []
  const find = (suffix: string): string => {
    const name = names.find((entry) => entry.endsWith(suffix))
    expect(name, `exposed tool ending ${suffix} in ${names.join(',')}`).toBeDefined()
    return name as string
  }
  return { start: find('dsh_subagent_start'), status: find('dsh_subagent_status') }
}

function readScriptedCalls(): { model: string; text: string }[] {
  if (!existsSync(scriptedCallsLog)) return []
  return readFileSync(scriptedCallsLog, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { model: string; text: string })
}

async function promptAndIdle(
  child: DshChild,
  sessionId: string,
  requestId: string,
  text: string,
): Promise<void> {
  await apiOk(child, 'session', 'prompt', {
    requestId,
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text }],
  })
  const waited = await sessionWait(child, sessionId, 90_000)
  expect(waited.reason, `turn for ${requestId} settles idle`).toBe('idle')
}

describe('host SIGKILL with a delegated child running → interrupted ticket (ADR-0015)', () => {
  it('reboot reports interrupted, the same request_id starts no second child, the session resumes', async () => {
    // Boot #1: an opted-in session delegates one hanging child.
    const child3 = await startDsh()
    const created = await apiOk<{ sessionId: string }>(
      child3,
      'externalAgentRuntime',
      'createExternalSession',
      { agentId: 'fixture-kill-sub', cwd: workdir },
    )
    const sessionId = created.sessionId

    // First prompt attaches the endpoint and connects the fixture MCP client.
    await promptAndIdle(child3, sessionId, 'req-sub-warm', 'status please')
    const tools = exposedDelegationTools()

    // Start the hanging child with an idempotence key.
    const startArgs = JSON.stringify({
      description: 'crash child',
      prompt: 'task-crash-hang child',
      request_id: 'rid-crash',
    })
    await promptAndIdle(child3, sessionId, 'req-sub-start', `mcp-call ${tools.start} ${startArgs}`)
    const started = lastToolResult('dsh_subagent_start')
    expect(started.isError).toBe(false)
    const childId = started.json?.id as string
    expect(typeof childId).toBe('string')

    // The child is genuinely mid-turn: the native loop is inside the
    // (hanging) scripted model call.
    await waitFor(
      async () => readScriptedCalls().some((call) => call.text.includes('task-crash-hang')),
      30_000,
      'scripted model call entered',
    )

    // The delegation facts are written before the child even starts; give
    // the write-behind pipeline its drain window past the materialized log.
    await waitFor(async () => sessionLogPath(sessionId) !== undefined, 30_000, 'parent log materialized')
    await delay(600)

    const subPidBefore = readPid(subPidFile)
    expect(subPidBefore, 'sub fixture pid recorded').toBeDefined()

    child3.proc.kill('SIGKILL')
    await new Promise<void>((resolve) => child3.proc.once('exit', () => resolve()))
    orphanPids.push(subPidBefore!)

    // Boot #2: the resumed session's ledger folds requested+started with no
    // terminal fact into interrupted.
    const child4 = await startDsh()
    await waitFor(
      async () => {
        const { items } = await apiOk<{ items: { sessionId: string; agentAvailable: boolean }[] }>(
          child4,
          'session',
          'list',
          {},
        )
        return items.some((item) => item.sessionId === sessionId && item.agentAvailable)
      },
      60_000,
      'external agent available after re-registration',
    )

    // The session itself resumes: a prompt round-trips on it. Reconnect
    // means the exposed names may have been re-minted — re-read them.
    await promptAndIdle(
      child4,
      sessionId,
      'req-sub-status',
      `mcp-call ${exposedDelegationTools().status} {"id":"${childId}"}`,
    )
    const status = lastToolResult('dsh_subagent_status')
    expect(status.isError).toBe(false)
    expect(status.json?.id).toBe(childId)
    expect(status.json?.state).toBe('interrupted')

    // The same request_id is idempotent across the crash: no second child.
    await promptAndIdle(
      child4,
      sessionId,
      'req-sub-repeat',
      `mcp-call ${exposedDelegationTools().start} ${startArgs}`,
    )
    const repeated = lastToolResult('dsh_subagent_start')
    expect(repeated.isError).toBe(false)
    expect(repeated.json?.id).toBe(childId)
    expect(repeated.json?.state).toBe('interrupted')

    await promptAndIdle(child4, sessionId, 'req-sub-list', `mcp-call ${exposedDelegationTools().status} {}`)
    const list = lastToolResult('dsh_subagent_status')
    expect((list.json?.tasks as unknown[])?.length).toBe(1)

    // The respawned sub fixture is a new process; the orphan is reaped in afterAll.
    const subPidAfter = readPid(subPidFile)
    expect(subPidAfter).toBeDefined()
    expect(subPidAfter).not.toBe(subPidBefore)

    await stopChild(child4)
  }, 300_000)
})
