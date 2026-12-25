/** Host-only: resolve optional adapter bins without importing or executing them. */
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { resolveExecutable } from '@dsh-ear/adapter-dsh'
import { adapterNode } from './compat/desktop-node.ts'
import { KNOWN_HARNESSES, type KnownHarness } from './known-harnesses.ts'

type Resolver = (specifier: string) => string
type Lookup = (command: string) => string | undefined
type Launch = Pick<KnownHarness, 'command' | 'args'>
const resolveLocal = createRequire(import.meta.url).resolve
const claudeCommands = ['claude-agent-acp', 'claude-code-acp'] as const

function localScript(bin: string, resolveManifest: Resolver): string | undefined {
  try {
    const name = `@agentclientprotocol/${bin}`
    // The Claude package exports package.json but not dist/index.js. Check
    // the published bin contract; never execute an arbitrary manifest path.
    const manifest = resolveManifest(`${name}/package.json`)
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
      name: string
      bin: Record<string, string>
    }
    const entry = pkg.bin[bin]
    if (pkg.name !== name || (entry !== 'dist/index.js' && entry !== './dist/index.js')) return undefined
    const file = join(dirname(manifest), 'dist/index.js')
    if (!statSync(file).isFile()) return undefined
    accessSync(file, constants.R_OK)
    return file
  } catch {
    // A missing, broken or unreadable optional install affects only this preset.
    return undefined
  }
}

function localAdapter(command: string, resolveManifest: Resolver, lookup: Lookup) {
  const bin = claudeCommands.some((name) => name === command) ? claudeCommands[0] : command
  if (bin !== claudeCommands[0] && bin !== 'codex-acp') return undefined
  const file = localScript(bin, resolveManifest)
  if (!file) return undefined
  const node = adapterNode(lookup)
  return node ? { file, node } : undefined
}

/** Rewrite only reserved bare adapter commands, never ids, paths or arguments. */
export function resolveHarnessLaunch<T extends Launch>(
  launch: T,
  resolveManifest: Resolver = resolveLocal,
  lookup: Lookup = resolveExecutable,
): T {
  const { command } = launch
  const claude = claudeCommands.some((name) => name === command)
  if (!claude && command !== 'codex-acp') return launch
  const local = localAdapter(command, resolveManifest, lookup)
  if (local) return { ...launch, command: local.node, args: [local.file, ...launch.args] }
  if (claude && !lookup(command)) {
    const alias = claudeCommands.find((name) => name !== command && lookup(name))
    if (alias) return { ...launch, command: alias }
  }
  return launch
}

/** File presence only. Neither credentials nor protocol support are inferred. */
interface DistributionEntry extends KnownHarness {
  readonly source: 'local' | 'path' | 'missing'
  readonly available: boolean
  readonly auth: 'unknown'
  /**
   * Resolved launch target for display only. For `source === 'local'` this is
   * the plugin-bundled script; the entry keeps the stable preset `command` and
   * `args` so a persisted definition survives package moves and upgrades, and
   * the launch path re-resolves it at start time.
   */
  readonly path?: string
}

export function distributionCatalog(
  resolveManifest: Resolver = resolveLocal,
  lookup: Lookup = resolveExecutable,
): readonly DistributionEntry[] {
  return KNOWN_HARNESSES.map((preset) => {
    const claude = claudeCommands.some((name) => name === preset.command)
    const local = localAdapter(preset.command, resolveManifest, lookup)
    if (local) {
      return { ...preset, source: 'local', available: true, auth: 'unknown', path: local.file }
    }
    // The Claude preset may only exist under its legacy command name.
    const command =
      claude && !lookup(preset.command)
        ? (claudeCommands.find((name) => name !== preset.command && lookup(name)) ?? preset.command)
        : preset.command
    const path = lookup(command)
    const available = path !== undefined
    return {
      ...preset,
      command,
      source: available ? 'path' : 'missing',
      available,
      auth: 'unknown',
      ...(path === undefined ? {} : { path }),
    }
  })
}
