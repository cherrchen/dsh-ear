/**
 * Plugin lifecycle hardening lane (gate G6.1) — REAL DSH 0.3.0-rc.4 `web`
 * profile, in-process boot, no mocked services.
 *
 * Covered here:
 *  (a) service-row disable/re-enable mid-host: the cordis loader's own
 *      `Entry.update({disabled})` runs the same dispose/re-apply path a
 *      config edit takes — live external agents detach (harness process and
 *      MCP endpoint released), the durable binding stays `active`, and
 *      re-enable cold-re-registers so the next prompt resumes the SAME
 *      external session on a NEW harness process.
 *  (b) contributor-plugin unload mid-session: disposing the fixture
 *      contributor's loader entry runs its real `ctx.effect` cleanup —
 *      grants revoked, attachments detached, the session MCP endpoint
 *      closed — and a harness holding a CACHED tool definition gets refused;
 *      re-apply registers fresh tools and the call works again.
 *  (d) harness crash mid-turn: the fixture `crash` scenario exits(42) after
 *      one chunk — the turn closes `error` (RUNTIME_EXITED), the session
 *      detaches, and the next prompt re-attaches on a new process.
 *  (e-graceful) host restart while a turn runs: `shutdown.shutdown()` is the
 *      graceful path — the turn closes `aborted` BEFORE the log balances, so
 *      upstream `sessionData.open(write)` has nothing to repair; resume works. The
 *      SIGKILL residue variant (`turn/end {kind:'interrupted'}`) is covered
 *      by `dsh-host-crash.spec.ts`, which drives a real `dsh` child process.
 *
 * Lane: `pnpm test:host` (opt-in). Requires `pnpm build` first.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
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
import { setLoaderEntryDisabled } from './support/loader.ts'
import { lastTurnEndKind, outputText, readAllEvents, type WireEvent } from './support/events.ts'

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')
const CONTRIBUTOR_REL = join('..', '..', 'tests', 'fixtures', 'tool-contributor-plugin')

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let contributorDir = ''
let mcpLogPath = ''
let crashMarkerPath = ''
const hosts: BootedHost[] = []
const pidFiles = new Map<string, string>()
let overlayPath = ''

const ids = { mcp: '', crash: '', slow: '' }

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

function agents(ctx: unknown): any {
  return service(ctx, 'agents')
}

function readPid(tag: string): number | undefined {
  const file = pidFiles.get(tag)
  if (file === undefined || !existsSync(file)) return undefined
  const pid = Number.parseInt(readFileSync(file, 'utf8').trim(), 10)
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

function isPidAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readFixtureStore(tag: string): { counter: number; sessions: Record<string, unknown> } {
  const file = join(home, `${tag}.sessions.json`)
  return JSON.parse(readFileSync(file, 'utf8')) as {
    counter: number
    sessions: Record<string, unknown>
  }
}

/** One `agentYaml` block per configured fixture agent. */
function agentYaml(id: string, scenario: string, tag: string, extraEnv: string[] = []): string {
  const pidFile = join(home, `${tag}.pid`)
  pidFiles.set(tag, pidFile)
  return [
    `      - id: ${JSON.stringify(id)}`,
    `        displayName: ${JSON.stringify(id)}`,
    `        command: ${JSON.stringify(process.execPath)}`,
    `        args:`,
    `          - ${JSON.stringify(fixtureAgent)}`,
    `        env:`,
    `          FIXTURE_SCENARIO: ${JSON.stringify(scenario)}`,
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, `${tag}.sessions.json`))}`,
    `          FIXTURE_PIDFILE: ${JSON.stringify(pidFile)}`,
    ...extraEnv,
  ].join('\n')
}

function buildOverlay(): string {
  return [
    '- id: dsh-ear-service',
    '  config:',
    '    agents:',
    agentYaml('fixture-mcp', 'mcp,resume', 'lc-mcp', [
      `          FIXTURE_MCP_LOG: ${JSON.stringify(mcpLogPath)}`,
    ]),
    agentYaml('fixture-slow', 'slow,cancel-honor,resume', 'lc-slow'),
    agentYaml('fixture-crash', 'crash,resume', 'lc-crash', [
      `          FIXTURE_CRASH_MARKER: ${JSON.stringify(crashMarkerPath)}`,
    ]),
    '',
  ].join('\n')
}

interface McpLogLine {
  readonly event: string
  readonly sessionId?: string
  readonly server?: string
  readonly target?: string
  readonly tools?: string[]
  readonly tool?: string
  readonly isError?: boolean
  readonly text?: string
  readonly error?: string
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

/** The port of the latest HTTP MCP endpoint the fixture connected to. */
function latestMcpPort(): number {
  const connects = mcpEvents('mcp-connect').filter((line) => line.target !== undefined)
  const target = connects.at(-1)?.target
  expect(target, 'fixture logged an MCP connect with a target URL').toBeDefined()
  const port = Number(new URL(target!).port)
  expect(Number.isInteger(port) && port > 0, `MCP target ${target} has a port`).toBe(true)
  return port
}

/** One TCP connect probe: resolves true when the port accepts, false on refusal. */
function probePort(port: number, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    const done = (open: boolean) => {
      socket.destroy()
      resolve(open)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    setTimeout(() => done(false), timeoutMs).unref()
  })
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
  const waited = (await sc.wait({ sessionId, timeoutMs }, sig())) as {
    reason: string
  }
  expect(waited.reason).toBe('idle')
  return readAllEvents(ctx, sc, sessionId)
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await delay(100)
  }
}

async function bootHost(): Promise<BootedHost> {
  const host = await bootWebHost({ home, overlayPath, workdir })
  hosts.push(host)
  return host
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`lifecycle-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  contributorDir = join(lib.REPO_ROOT, CONTRIBUTOR_REL)
  mcpLogPath = join(home, 'lifecycle.mcp.jsonl')
  crashMarkerPath = join(home, 'lc-crash.marker')
  expect(existsSync(fixtureAgent), `fixture agent exists at ${fixtureAgent}`).toBe(true)
  expect(existsSync(contributorDir), `contributor plugin exists at ${contributorDir}`).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(home, 'ear-lifecycle.overlay.yml', buildOverlay())
  // The REAL install chain for BOTH bundles.
  expect(await lib.installPluginProfile('web', home), 'main plugin install').toBe(0)
  expect(await lib.installPluginProfile('web', home, contributorDir), 'contributor plugin install').toBe(0)
  await bootHost()
  console.log(`[host-lifecycle] scratch $DSH_HOME: ${home}`)
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('plugin lifecycle hardening (G6.1)', () => {
  it('(b) contributor unload mid-session: cached MCP call refused, re-apply restores', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const rt = runtime(ctx)
    const fx = fixtureTools(ctx)
    expect(fx, 'earFixtureTools service provided by the fixture plugin').toBeDefined()

    const created = (await remote.createExternalSession({ agentId: 'fixture-mcp', cwd: workdir }, sig())) as {
      sessionId: string
    }
    ids.mcp = created.sessionId

    // Attach + grant echo, then detach+resume so session-start injection
    // publishes the endpoint (ACP v1 has no live MCP update).
    const contributor = rt.tools.contributor('fixture.tools')
    const echoId = fx.registrations.echo.toolId as string
    await contributor.attach(ids.mcp, echoId)
    contributor.grant(ids.mcp, echoId)
    const handle = rt.getSession(ids.mcp)
    expect(handle, 'runtime session handle').toBeDefined()
    await handle.detach()
    await rt.resumeSession(ids.mcp)

    // Baseline: the fixture's real MCP client calls the contributed tool.
    const callsRef = fx.calls as unknown[]
    const callsBefore = callsRef.length
    const baseline = await promptAndWait(
      ctx,
      ids.mcp,
      'req-lc-mcp-1',
      'mcp-call fixture_tools__echo {"value":"pre-unload"}',
    )
    expect(lastTurnEndKind(baseline)).toBe('completed')
    expect(outputText(baseline)).toContain('echo:pre-unload')
    expect(callsRef.length).toBe(callsBefore + 1)
    const endpointPort = latestMcpPort()
    expect(await probePort(endpointPort), 'MCP endpoint accepts before unload').toBe(true)

    // REAL cordis dispose of the contributor's loader entry — the same path
    // a config edit / plugin removal takes, running its ctx.effect cleanup
    // (contributor.dispose(): revoke grants, detach every tool).
    await setLoaderEntryDisabled(ctx, { id: 'ear-fixture-tool-contributor' }, true)
    expect(fixtureTools(ctx), 'earFixtureTools withdrawn with the plugin').toBeUndefined()

    // ACP tool injection is `session-start`: the endpoint belongs to the
    // attach generation and correctly stays open until the session detaches
    // — the AUTHORITY that refuses is the tool gateway, not the socket. The
    // harness still holds the cached tool definition and its MCP client is
    // still connected; every call is denied before the handler runs.
    expect(
      await probePort(endpointPort),
      'session-start endpoint outlives the contributor until detach',
    ).toBe(true)
    const deniedEvents = await promptAndWait(
      ctx,
      ids.mcp,
      'req-lc-mcp-2',
      'mcp-call fixture_tools__echo {"value":"post-unload"}',
    )
    expect(lastTurnEndKind(deniedEvents)).toBe('completed')
    expect(callsRef.length, 'contributor handler never ran for the cached-definition call').toBe(
      callsBefore + 1,
    )
    const deniedCall = mcpEvents('mcp-call').at(-1)
    expect(deniedCall?.isError, 'gateway denied the cached-definition call').toBe(true)
    expect(deniedCall?.text).toContain('denied')
    expect(outputText(deniedEvents)).toContain('denied')

    // Re-apply: the entry re-imports and re-runs apply — fresh contributor,
    // fresh toolIds, fresh registrations.
    await setLoaderEntryDisabled(ctx, { id: 'ear-fixture-tool-contributor' }, false)
    await waitFor(async () => fixtureTools(ctx) !== undefined, 30_000)
    const fx2 = fixtureTools(ctx)
    expect(fx2.registrations.echo.toolId).not.toBe(echoId)

    // Re-attach + grant + re-publish the endpoint, then the call works again.
    const contributor2 = rt.tools.contributor('fixture.tools')
    const echoId2 = fx2.registrations.echo.toolId as string
    await contributor2.attach(ids.mcp, echoId2)
    contributor2.grant(ids.mcp, echoId2)
    const live = rt.getSession(ids.mcp)
    await live.detach()
    // Detach is what releases a session-start endpoint: the attach
    // generation's server closes with the connection.
    expect(await probePort(endpointPort), 'endpoint released on detach').toBe(false)
    await rt.resumeSession(ids.mcp)
    const restored = await promptAndWait(
      ctx,
      ids.mcp,
      'req-lc-mcp-3',
      'mcp-call fixture_tools__echo {"value":"post-reapply"}',
    )
    expect(lastTurnEndKind(restored)).toBe('completed')
    expect(outputText(restored)).toContain('echo:post-reapply')
    // The re-applied plugin owns a fresh calls log; the old one stayed put.
    expect((fx2.calls as unknown[]).length).toBe(1)
    expect(callsRef.length).toBe(callsBefore + 1)
  }, 300_000)

  it('(a) service row disable releases harness+endpoint; re-enable cold-re-registers', async () => {
    const ctx = hosts[0]!.ctx

    // The fixture-mcp session from (b) is still live and attached with an
    // open endpoint — the strongest dispose target.
    const pidBefore = readPid('lc-mcp')
    expect(pidBefore, 'fixture-mcp harness pid recorded').toBeDefined()
    expect(isPidAlive(pidBefore)).toBe(true)
    const portBefore = latestMcpPort()
    expect(await probePort(portBefore), 'endpoint open before disable').toBe(true)

    await setLoaderEntryDisabled(ctx, { id: 'dsh-ear-service' }, true)

    // Everything the row owned is gone: runtime service, DSH integration,
    // Remote namespace — and the published agent.
    expect(service(ctx, 'externalAgentRuntime'), 'runtime service withdrawn').toBeUndefined()
    expect(service(ctx, 'externalAgentDsh'), 'integration service withdrawn').toBeUndefined()
    expect(service(ctx, 'externalAgentRuntimeRemote'), 'remote namespace withdrawn').toBeUndefined()
    expect(agents(ctx).get(ids.mcp), 'external agent unpublished').toBeUndefined()

    // The harness process and the MCP endpoint are released.
    await waitFor(async () => !isPidAlive(pidBefore), 30_000)
    expect(await probePort(portBefore), 'endpoint refuses after disable').toBe(false)

    // Re-enable: apply re-runs, the composition rebuilds, and the eager
    // cold re-registration pass republishes the agent WITHOUT spawning the
    // harness (attach stays lazy until the next prompt).
    await setLoaderEntryDisabled(ctx, { id: 'dsh-ear-service' }, false)
    await waitFor(async () => service(ctx, 'externalAgentRuntime') !== undefined, 60_000)
    await waitFor(async () => agents(ctx).get(ids.mcp) !== undefined, 60_000)
    expect(isPidAlive(pidBefore), 're-enable did not respawn the harness').toBe(false)

    // The durable binding survived the whole cycle unchanged.
    const remote2 = externalRemote(ctx)
    const binding = (await remote2.getBinding({ sessionId: ids.mcp }, sig())) as {
      status: string
      externalSessionId?: string
    }
    expect(binding.status).toBe('active')
    expect(typeof binding.externalSessionId).toBe('string')

    // Next prompt attaches lazily, resumes the SAME external session, and
    // completes — on a brand-new harness process.
    const storeBefore = readFixtureStore('lc-mcp')
    const events = await promptAndWait(ctx, ids.mcp, 'req-lc-a-1', 'after re-enable')
    expect(lastTurnEndKind(events)).toBe('completed')
    const pidAfter = readPid('lc-mcp')
    expect(pidAfter).toBeDefined()
    expect(pidAfter).not.toBe(pidBefore)
    expect(isPidAlive(pidAfter)).toBe(true)
    const storeAfter = readFixtureStore('lc-mcp')
    expect(storeAfter.counter).toBe(storeBefore.counter)
    expect(Object.keys(storeAfter.sessions).sort()).toEqual(Object.keys(storeBefore.sessions).sort())
  }, 300_000)

  it('creates a native chat from a workspace blank hint after EAR reload', async () => {
    const ctx = hosts[0]!.ctx
    const workspace = (await service<any>(ctx, 'workspaceController').create({ path: workdir })).workspace
    const { workspaceId } = workspace
    const { sessionId } = await externalRemote(ctx).createExternalSession(
      { agentId: 'fixture-mcp', cwd: workspace.path },
      sig(),
    )
    const sc = sessionController(ctx)
    await setLoaderEntryDisabled(ctx, { id: 'dsh-ear-service' }, true)
    await setLoaderEntryDisabled(ctx, { id: 'dsh-ear-service' }, false)
    await waitFor(async () => agents(ctx).get(sessionId) !== undefined, 60_000)

    const fresh = await sc.create({ workspaceId, sessionId })
    expect(fresh.sessionId).not.toBe(sessionId)
    expect((await sc.create({ workspaceId, sessionId: fresh.sessionId })).sessionId).toBe(fresh.sessionId)
    const remote = externalRemote(ctx)
    expect((await remote.getBinding({ sessionId }, sig())).status).toBe('active')
    await remote.closeSession({ sessionId }, sig())
    expect((await sc.create({ workspaceId, sessionId })).sessionId).not.toBe(sessionId)
    expect((await remote.getBinding({ sessionId }, sig())).status).toBe('closed')
  })

  it('preset sentinel: agentPresets.select/recompose refuse to rebind an external session', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)

    // A fresh external session is blank, so `select` reaches recompose —
    // exactly the path that could append `agent-preset/selected` over the
    // header's unregistered sentinel. The scope guard must stop it there.
    const created = (await remote.createExternalSession({ agentId: 'fixture-mcp', cwd: workdir }, sig())) as {
      sessionId: string
    }
    const sessionId = created.sessionId
    const agent = agents(ctx).get(sessionId)
    expect(agent, 'external agent published').toBeDefined()

    const presets = service<any>(ctx, 'agentPresets')
    expect(presets, 'agent preset registry mounted (web profile)').toBeDefined()
    // The public select path reports the preset-free refusal as the contract
    // code the session controller uses to decline blank reuse; the lower-level
    // recompose path still hits the pre-bound scope parent.
    await expect(presets.select(agent, 'minimal')).rejects.toMatchObject({
      name: 'RemoteError',
      code: 'agent-preset/locked',
    })
    await expect(presets.recompose(agent.ctx, 'minimal')).rejects.toThrow(/already bound/)

    // The recorded preset is still the sentinel and no selection event
    // landed in the log.
    // (literal mirrors EXTERNAL_SESSION_AGENT_PRESET in adapter-dsh)
    expect(presets.presetForSession(agent.session)).toBe('dsh-ear')
    const sc = sessionController(ctx)
    const events = await readAllEvents(ctx, sc, sessionId)
    expect(events.some((event) => event.type === 'agent-preset/selected')).toBe(false)
  }, 300_000)

  it('(d) harness crash mid-turn: turn closes error, next prompt re-attaches', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)

    const created = (await remote.createExternalSession(
      { agentId: 'fixture-crash', cwd: workdir },
      sig(),
    )) as { sessionId: string }
    ids.crash = created.sessionId

    const pidBefore = readPid('lc-crash')
    expect(pidBefore, 'crash fixture pid recorded').toBeDefined()

    // First prompt: the fixture emits one chunk then exits(42) mid-turn.
    const crashed = await promptAndWait(ctx, ids.crash, 'req-lc-crash-1', 'crash please')
    expect(lastTurnEndKind(crashed)).toBe('error')
    const turnEnd = crashed.filter((event) => event.type === 'turn/end').at(-1)
    const reason = (turnEnd?.data as { reason?: { kind?: string; error?: { code?: string } } })?.reason
    expect(reason?.kind).toBe('error')
    expect(reason?.error?.code).toBe('RUNTIME_EXITED')

    // The dead harness is gone; the session detached rather than closing.
    await waitFor(async () => !isPidAlive(pidBefore), 30_000)
    const binding = (await remote.getBinding({ sessionId: ids.crash }, sig())) as {
      status: string
    }
    expect(binding.status).toBe('active')

    // Next prompt re-attaches: the marker file means the respawned fixture
    // does NOT crash again — the turn completes on the SAME external session.
    const storeBefore = readFixtureStore('lc-crash')
    const events = await promptAndWait(ctx, ids.crash, 'req-lc-crash-2', 'after crash')
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(events.filter((event) => event.type === 'turn/start').length).toBe(2)
    const pidAfter = readPid('lc-crash')
    expect(pidAfter).toBeDefined()
    expect(pidAfter).not.toBe(pidBefore)
    expect(isPidAlive(pidAfter)).toBe(true)
    const storeAfter = readFixtureStore('lc-crash')
    expect(storeAfter.counter).toBe(storeBefore.counter)
    expect(Object.keys(storeAfter.sessions).sort()).toEqual(Object.keys(storeBefore.sessions).sort())
  }, 300_000)

  it('(e-graceful) host restart mid-turn: turn closes, resume works', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const sc = sessionController(ctx)

    const created = (await remote.createExternalSession(
      { agentId: 'fixture-slow', cwd: workdir },
      sig(),
    )) as { sessionId: string }
    ids.slow = created.sessionId

    // Host status can be running before ACP receives the prompt. Observe
    // live output because the persisted log coalesces deltas until turn end.
    let streamed = false
    const unsubscribe = runtime(ctx)
      .getSession(ids.slow)
      .subscribe(({ event }: { event: { type: string } }) => {
        if (event.type === 'message.delta') streamed = true
      })
    try {
      await sc.prompt(
        {
          requestId: 'req-lc-slow-1',
          sessionId: ids.slow,
          mode: 'queue',
          content: [{ type: 'text', text: 'slow turn before restart' }],
        },
        sig(),
      )
      await waitFor(async () => {
        if (!streamed) return false
        const state = (await sc.state({ sessionId: ids.slow }, sig())) as { running: boolean }
        return state.running
      }, 30_000)
    } finally {
      unsubscribe()
    }

    // Graceful shutdown mid-turn: cordis disposal cancels the agent, the
    // turn closes `aborted`, and the persisted log is BALANCED — so the
    // sessionData.open(write) repair finds nothing to do. (The SIGKILL
    // variant that leaves an open turn is dsh-host-crash.spec.ts.)
    const pidBefore = readPid('lc-slow')
    await hosts[0]!.shutdown.shutdown(0)
    hosts.shift()
    await waitFor(async () => !isPidAlive(pidBefore), 30_000)

    await bootHost()
    const ctx2 = hosts[0]!.ctx
    const sc2 = sessionController(ctx2)
    const remote2 = externalRemote(ctx2)

    // Eager cold re-registration publishes the agent; attach stays lazy.
    await waitFor(async () => agents(ctx2).get(ids.slow) !== undefined, 60_000)

    const events = await readAllEvents(ctx2, sc2, ids.slow)
    expect(lastTurnEndKind(events)).toBe('aborted')
    // Balanced log → no synthetic interrupted closer was appended.
    const turnEnds = events.filter((event) => event.type === 'turn/end')
    expect(turnEnds).toHaveLength(1)

    // Resume works: the next prompt attaches lazily and completes the turn.
    const resumed = await promptAndWait(ctx2, ids.slow, 'req-lc-slow-2', 'after restart')
    expect(lastTurnEndKind(resumed)).toBe('completed')
    expect(resumed.filter((event) => event.type === 'turn/start').length).toBe(2)
    const pidAfter = readPid('lc-slow')
    expect(pidAfter).toBeDefined()
    expect(pidAfter).not.toBe(pidBefore)

    const binding = (await remote2.getBinding({ sessionId: ids.slow }, sig())) as {
      status: string
    }
    expect(binding.status).toBe('active')
  }, 300_000)

  it('shutdown leaves no fixture processes and bindings stay active', async () => {
    // Shut down the remaining host, then verify every spawned fixture exited.
    const host2 = hosts.pop()
    await host2?.shutdown.shutdown(0)

    for (const tag of ['lc-mcp', 'lc-crash', 'lc-slow']) {
      const pid = readPid(tag)
      if (pid !== undefined) {
        expect(isPidAlive(pid), `fixture ${tag} pid ${pid} exited`).toBe(false)
      }
    }

    // The durable binding record still says active — the runtime detaches,
    // it never closes the binding on host shutdown.
    const evidence = findBindingEvidence(ids.slow)
    expect(evidence).toMatch(/"status"\s*:\s*"active"/)
  })
})

/** Locate the durable binding record under the scratch home (post-shutdown). */
function findBindingEvidence(sessionId: string): string {
  const hits: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.pnpm') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(path)
        continue
      }
      if (!/\.jsonl?$/.test(entry.name)) continue
      if (statSync(path).size > 8 * 1024 * 1024) continue
      const text = readFileSync(path, 'utf8')
      if (text.includes(sessionId) && text.includes('agentDefinitionId')) hits.push(text)
    }
  }
  walk(home)
  expect(hits.length, 'durable binding record found under $DSH_HOME').toBeGreaterThan(0)
  return hits.join('\n')
}
