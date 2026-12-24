/**
 * Known-harness detection for the runtime registry (Phase B).
 *
 * The catalog is product knowledge owned by the composition root; this module
 * only resolves a known command on the Host PATH and reports what it found.
 * It never executes a harness (no `--version`, no login probe): presence is a
 * suggestion the user still confirms by registering it.
 *
 * @module @dsh-ear/adapter-dsh/native/harness-detection
 */

import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, resolve } from 'node:path'

/** One harness this distribution knows by name. */
export interface KnownHarnessDefinition {
  /** Stable runtime id the detection offers; also the virtual provider id. */
  readonly id: string
  readonly displayName: string
  /** Executable to look for on the Host PATH. */
  readonly command: string
  /** Launch arguments that put the executable into ACP mode. */
  readonly args: readonly string[]
  /** Optional ACP compatibility flavor the preset launches with. */
  readonly flavor?: string
  /**
   * Environment variable names the preset's harness reads credentials from.
   * The registration form asks for these values; empty means the harness
   * manages its own login.
   */
  readonly envKeys?: readonly string[]
  /** Declared virtual model ids, when the catalog knows them. */
  readonly models?: readonly string[]
  /**
   * How the catalog resolved this preset, when it knows: a plugin-local script
   * (`local`), an executable the user puts on PATH (`path`), or nothing found
   * (`missing`).
   */
  readonly source?: 'local' | 'path' | 'missing'
  /** Authentication is never probed; detection only reports `unknown`. */
  readonly auth?: 'unknown'
  /** Whether the preset resolved to a runnable target at catalog build time. */
  readonly available?: boolean
  /**
   * Display-only resolved target. For `source === 'local'` it is the bundled
   * script the launch layer re-resolves at start; for `path` the executable
   * the catalog found. It is never persisted into a launch definition.
   */
  readonly path?: string
}

/** One catalog entry found on this Host. */
export interface DetectedHarness extends KnownHarnessDefinition {
  /** Absolute path the command resolves to. */
  readonly path: string
  /** Whether the registry (or the read-only cordis config) already declares the id. */
  readonly registered: boolean
}

/** Windows resolves bare commands through PATHEXT; POSIX through the execute bit. */
const WINDOWS_EXECUTABLE_EXTENSIONS = ['.exe', '.cmd', '.bat', '.com'] as const

function executableAt(path: string): boolean {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    // Not a runnable file: keep looking.
    return false
  }
}

/**
 * Resolve one command to its absolute executable, using PATH lookup order.
 *
 * A command that carries a path separator is tested as given (resolved from
 * the Host process cwd), never searched on PATH.
 * @param command - executable name or path from the catalog.
 * @param env - environment whose PATH is searched; defaults to the Host's.
 * @returns the absolute path of the first runnable match, or undefined.
 */
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (command.length === 0) return undefined
  if (command.includes('/') || command.includes('\\')) {
    const candidate = isAbsolute(command) ? command : resolve(command)
    return executableAt(candidate) ? candidate : undefined
  }
  const path = env['PATH'] ?? env['Path'] ?? env['path'] ?? ''
  const extensions = process.platform === 'win32' ? ['', ...WINDOWS_EXECUTABLE_EXTENSIONS] : ['']
  for (const directory of path.split(delimiter)) {
    if (directory.length === 0) continue
    for (const extension of extensions) {
      const candidate = resolve(directory, command + extension)
      if (executableAt(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Detect every catalog harness present on this Host.
 *
 * Registration is reported alongside detection so the GUI can offer only the
 * absent ids and show the rest as already registered.
 * @param catalog - harnesses this distribution knows by name.
 * @param registered - whether an id is already declared, read by the caller.
 * @param env - environment whose PATH is searched; defaults to the Host's.
 * @returns the found harnesses, unregistered first, in catalog order.
 */
export function detectKnownHarnesses(
  catalog: readonly KnownHarnessDefinition[],
  registered: (id: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): DetectedHarness[] {
  const found: DetectedHarness[] = []
  for (const definition of catalog) {
    const path = definition.source === 'local' ? definition.path : resolveExecutable(definition.command, env)
    if (path === undefined) continue
    found.push({ ...definition, path, registered: registered(definition.id) })
  }
  return found.sort((left, right) => {
    if (left.registered !== right.registered) return left.registered ? 1 : -1
    return left.displayName.localeCompare(right.displayName)
  })
}
