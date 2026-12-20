/**
 * Packed-artifact host lane (gate G6.6) — REAL DSH 0.3.0-rc.4 `web`
 * profile booted against a scratch `$DSH_HOME` where the plugin was
 * installed EXCLUSIVELY from `pnpm pack` output (`dsh plugin add <tgz>`),
 * never from the workspace checkout.
 *
 * Verified here (all through the real installed artifact):
 *  - the packed tarball installs and the composed profile boots;
 *  - external session create + native prompt + streamed turn work;
 *  - zero MCP injection by default;
 *  - with a contributed tool attached+granted and the session resumed, the
 *    fixture agent (FIXTURE_MCP_NO_HTTP=1 → no HTTP transport) connects
 *    through the STDIO endpoint: the harness spawns
 *    `bin/mcp-stdio-proxy.mjs` resolved inside the INSTALLED plugin copy
 *    under the scratch home — proven by the proxy path the fixture logged
 *    being a realpath inside `$DSH_HOME`, not the repo — and a real
 *    `tools/call` reaches the in-host contributor handler.
 *
 * Lane: `pnpm test:host` (opt-in). Requires `pnpm build` first — the pack
 * step reads `lib/`.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  bootWebHost,
  dshRuntimeLib,
  prepareScratchHome,
  service,
  writeOverlay,
  type BootedHost,
  type DshRuntimeLib,
} from './support/host.ts'
import { lastTurnEndKind, outputText, readAllEvents, type WireEvent } from './support/events.ts'

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')
const CONTRIBUTOR_REL = join('..', '..', 'tests', 'fixtures', 'tool-contributor-plugin')

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let contributorDir = ''
let mcpLogPath = ''
let packDir = ''
let tarball = ''
let overlayPath = ''
const hosts: BootedHost[] = []

interface PackModule {
  packTarball(): { dir: string; tarball: string }
}

// Imported via a computed file URL (same pattern as support/host.ts) so tsc
// does not try to resolve the .mjs into the tests program.
const PACK_URL = new URL('../../packages/plugin/scripts/check-pack.mjs', import.meta.url)

function sig(): AbortSignal {
  return AbortSignal.timeout(170_000)
}

function sessionController(ctx: unknown): any {
  return service(ctx, 'sessionController')
}

function externalRemote(ctx: unknown): any {
  return service(ctx, 'externalAgentRuntimeRemote')
}

function runtime(ctx: unknown): any {
  return service(ctx, 'externalAgentRuntime')
}

function fixtureTools(ctx: unknown): any {
  return service(ctx, 'earFixtureTools')
}

interface McpLogLine {
  readonly ts: number
  readonly event: string
  readonly sessionId?: string
  readonly server?: string
  readonly target?: string
  readonly args?: string[]
  readonly tools?: string[]
  readonly tool?: string
  readonly isError?: boolean
  readonly text?: string
  readonly count?: number
}

function readMcpLog(): McpLogLine[] {
  if (!existsSync(mcpLogPath)) return []
  return readFileSync(mcpLogPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as McpLogLine)
}

function mcpEvents(event: string): McpLogLine[] {
  return readMcpLog().filter((line) => line.event === event)
}

/** First `bin/mcp-stdio-proxy.mjs` found under the scratch home, if any. */
function findInstalledProxy(root: string): string | undefined {
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const entry of entries) {
      const path = join(dir, entry)
      let isDir = false
      try {
        isDir = statSync(path).isDirectory()
      } catch {
        continue
      }
      if (isDir) {
        // pnpm's virtual store nests the package several levels deep; the
        // scratch home stays small, so a generous cap is safe.
        if (path.split(sep).length - root.split(sep).length < 14) stack.push(path)
      } else if (entry === 'mcp-stdio-proxy.mjs' && path.includes(`${sep}bin${sep}`)) {
        return path
      }
    }
  }
  return undefined
}

async function promptAndWait(
  ctx: unknown,
  sessionId: string,
  requestId: string,
  text: string,
  timeoutMs = 60_000,
): Promise<readonly WireEvent[]> {
  const sc = sessionController(ctx)
  await sc.prompt(
    {
      requestId,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    },
    sig(),
  )
  const waited = (await sc.wait({ sessionId, timeoutMs }, sig())) as { reason: string }
  expect(waited.reason).toBe('idle')
  return readAllEvents(ctx, sc, sessionId)
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  process.env.DSH_TELEMETRY_DISABLED = '1'

  // 1. Pack the REAL tarball — the same artifact `pnpm pack`/npm publish ships.
  const packModule = (await import(pathToFileURL(fileURLToPath(PACK_URL)).href)) as PackModule
  const pack = packModule.packTarball()
  packDir = pack.dir
  tarball = pack.tarball
  console.log(`[host-packed] tarball: ${tarball}`)

  // 2. Scratch home; the plugin installs ONLY from the tarball.
  home = await prepareScratchHome(`host-packed-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  contributorDir = join(lib.REPO_ROOT, CONTRIBUTOR_REL)
  mcpLogPath = join(home, 'packed.mcp.jsonl')
  expect(existsSync(fixtureAgent)).toBe(true)
  expect(existsSync(contributorDir)).toBe(true)

  overlayPath = writeOverlay(
    home,
    'ear-packed.overlay.yml',
    [
      '- id: dsh-ear-service',
      '  config:',
      '    agents:',
      '      - id: "packed-stdio"',
      '        displayName: "Packed Stdio"',
      `        command: ${JSON.stringify(process.execPath)}`,
      '        args:',
      `          - ${JSON.stringify(fixtureAgent)}`,
      '        env:',
      '          FIXTURE_SCENARIO: "mcp,resume"',
      '          FIXTURE_MCP_NO_HTTP: "1"',
      `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, 'packed.sessions.json'))}`,
      `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, 'packed.pid'))}`,
      `          FIXTURE_MCP_LOG: ${JSON.stringify(mcpLogPath)}`,
      '',
    ].join('\n'),
  )

  expect(await lib.installPluginProfile('web', home, tarball), 'tarball install').toBe(0)
  expect(await lib.installPluginProfile('web', home, contributorDir), 'contributor install').toBe(0)

  // Provenance guard: the stdio proxy the endpoint will hand out must be the
  // copy INSIDE this scratch home (installed from the tarball), not the repo.
  const installedProxy = findInstalledProxy(home)
  expect(installedProxy, 'bin/mcp-stdio-proxy.mjs installed under the scratch home').toBeDefined()
  // realpath both sides: $DSH_HOME may sit behind a symlinked tmp dir.
  expect(realpathSync(installedProxy!).startsWith(realpathSync(home))).toBe(true)
  console.log(`[host-packed] installed proxy: ${installedProxy}`)

  hosts.push(await bootWebHost({ home, overlayPath, workdir }))
  console.log(`[host-packed] scratch $DSH_HOME: ${home}`)
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
  if (packDir !== '') rmSync(packDir, { recursive: true, force: true })
}, 120_000)

describe('packed artifact: real host boot + external session (G6.6)', () => {
  it('boots from the tarball; external session create+prompt works; zero MCP injection by default', async () => {
    const ctx = hosts[0]!.ctx
    const fx = fixtureTools(ctx)
    expect(fx, 'earFixtureTools service from the contributor plugin').toBeDefined()

    const remote = externalRemote(ctx)
    const created = (await remote.createExternalSession(
      { agentId: 'packed-stdio', cwd: workdir },
      sig(),
    )) as { sessionId: string }
    expect(created.sessionId.startsWith('external-')).toBe(true)

    const events = await promptAndWait(ctx, created.sessionId, 'req-packed-zero', 'status please')
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('mcp-tools:none')
    expect(mcpEvents('mcp-servers').every((line) => line.count === 0)).toBe(true)
    expect(mcpEvents('mcp-connect')).toHaveLength(0)
  }, 180_000)

  it('stdio endpoint spawns the installed-tarball proxy; contributed tool call succeeds', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const rt = runtime(ctx)
    const fx = fixtureTools(ctx)
    const sc = sessionController(ctx)

    const created = (await remote.createExternalSession(
      { agentId: 'packed-stdio', cwd: workdir },
      sig(),
    )) as { sessionId: string }
    const sessionId = created.sessionId

    const contributor = rt.tools.contributor('fixture.tools')
    const echoId = fx.registrations.echo.toolId as string
    await contributor.attach(sessionId, echoId)
    contributor.grant(sessionId, echoId)

    // Session-start injection is honest: ACP v1 has no live MCP update, so
    // the endpoint arrives on the next attach — detach + eager resume.
    const handle = rt.getSession(sessionId)
    expect(handle).toBeDefined()
    await handle.detach()
    await rt.resumeSession(sessionId)

    // The fixture advertised NO http transport, so the adapter opened the
    // stdio endpoint: the fixture spawned the proxy bin the endpoint named.
    const connect = mcpEvents('mcp-connect').at(-1)
    expect(connect, 'fixture MCP connect logged').toBeDefined()
    expect([...(connect?.tools ?? [])]).toContain('fixture_tools__echo')
    const proxyArg = connect?.args?.[0]
    expect(proxyArg, 'stdio endpoint hands the proxy script as argv[1]').toBeDefined()
    expect(proxyArg).toMatch(/mcp-stdio-proxy\.mjs$/)
    // The decisive provenance check: the executed proxy resolves INSIDE the
    // scratch home — i.e. the copy `dsh plugin add <tgz>` installed — never
    // the workspace checkout.
    const resolvedProxy = realpathSync(proxyArg!)
    expect(resolvedProxy.startsWith(realpathSync(home))).toBe(true)
    console.log(`[host-packed] harness spawned proxy: ${resolvedProxy}`)

    const callsBefore = fx.calls.length as number
    const events = await promptAndWait(
      ctx,
      sessionId,
      'req-packed-call',
      'mcp-call fixture_tools__echo {"value":"packed-stdio"}',
    )
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('echo:packed-stdio')
    expect(fx.calls.length).toBe(callsBefore + 1)
    expect(fx.calls.at(-1)).toMatchObject({ tool: 'echo', args: { value: 'packed-stdio' } })
    expect(mcpEvents('mcp-call').at(-1)).toMatchObject({
      tool: 'fixture_tools__echo',
      isError: false,
    })

    // The session list sees the packed-install external session natively.
    const list = (await sc.list({}, sig())) as { items: { sessionId: string }[] }
    expect(list.items.some((item) => item.sessionId === sessionId)).toBe(true)
  }, 240_000)
})
