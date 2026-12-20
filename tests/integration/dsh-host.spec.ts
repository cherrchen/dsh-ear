/**
 * Real-host integration lane (gate G3): boots a REAL DSH 0.3.0-rc.4 `web`
 * profile in-process through the runtime's own `runProfile`, with this
 * plugin installed by the real `dsh plugin --profile web add` chain into a
 * scratch `$DSH_HOME`. No DSH service is mocked — assertions go through the
 * same surfaces a web client uses (`ctx.sessionController` Remote methods,
 * the `externalAgentRuntime` Remote namespace, `ctx.agents`/`ctx.sessions`).
 *
 * The external harness is the adapter-acp stdio fixture agent: a real ACP
 * child process, no model calls. Scenarios are selected per agent through
 * the plugin's `agents[]` cordis config injected by a `--patch` overlay.
 *
 * Lane: `pnpm test:host` (opt-in; `tests/integration/**` is excluded from
 * `pnpm test`). Requires `pnpm build` first — the profile installs the
 * plugin package's `lib/`.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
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

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')

/**
 * Real-agent lane: `devin acp` is probed synchronously at collection time
 * (`it.runIf` evaluates before `beforeAll`). When present, the overlay
 * configures a `devin-real` agent and one test drives a single short prompt
 * through the whole host stack — the same path M2 validated standalone.
 */
function probeDevin(): boolean {
  try {
    execFileSync('devin', ['--version'], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return true
  } catch {
    return false
  }
}
const devinAvailable = probeDevin()

interface WireEvent {
  readonly seq: number
  readonly type: string
  readonly data: unknown
  readonly ignorable?: true
}

interface SessionStateLike {
  readonly running: boolean
  readonly active: boolean
  readonly queue: readonly { readonly id: string; readonly rpcId?: string }[] | null
}

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
const hosts: BootedHost[] = []
const pidFiles = new Map<string, string>()

const ids = { main: '', slow: '', queue: '', nofind: '', native: '' }
let mainExternalSessionId = ''

function sig(): AbortSignal {
  return AbortSignal.timeout(170_000)
}

function sessionController(ctx: unknown): any {
  return service(ctx, 'sessionController')
}
function nativeService(ctx: unknown): any {
  return service(ctx, 'externalAgentNative')
}
function modelController(ctx: unknown): any {
  return service(ctx, 'modelController')
}

function externalRemote(ctx: unknown): any {
  return service(ctx, 'externalAgentRuntimeRemote')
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
function agentYaml(id: string, scenario: string, tag: string): string {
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
  ].join('\n')
}

/** The `--patch` overlay that configures the service row's `agents[]`. */
function buildOverlay(options: { drop?: readonly string[] } = {}): string {
  const drop = new Set(options.drop ?? [])
  const entries: string[] = []
  if (!drop.has('fixture-main')) entries.push(agentYaml('fixture-main', 'tool,resume,config,facts', 'main'))
  if (!drop.has('fixture-slow')) entries.push(agentYaml('fixture-slow', 'slow,cancel-honor,resume', 'slow'))
  // `slow` WITHOUT `cancel-honor`: the fixture's cancelled set is sticky per
  // session, so a session cancelled once can never complete a later prompt —
  // the queue test needs a session that was never cancelled.
  if (!drop.has('fixture-queue')) entries.push(agentYaml('fixture-queue', 'slow,resume', 'queue'))
  if (!drop.has('fixture-nofind')) entries.push(agentYaml('fixture-nofind', 'not-found,resume', 'nofind'))
  if (devinAvailable) {
    entries.push(
      [
        '      - id: "devin-real"',
        '        displayName: "Devin (real ACP)"',
        '        command: "devin"',
        '        args:',
        '          - "acp"',
      ].join('\n'),
    )
  }
  return ['- id: dsh-ear-service', '  config:', '    agents:', ...entries, ''].join('\n')
}

/**
 * Read one session's event log. A live (announced) session is read from its
 * in-memory `Session.snapshotEvents()` — always current, no persistence
 * flush lag. A cold/unannounced session falls back to paging the Remote
 * `session.events` surface, which reads the persisted log.
 */
async function readAllEvents(ctx: unknown, sc: any, sessionId: string): Promise<WireEvent[]> {
  const live = service<any>(ctx, 'sessions').get(sessionId) as
    { snapshotEvents(): readonly { seq: number; type: string; data: unknown }[] } | undefined
  if (live !== undefined) {
    return live.snapshotEvents().map((event) => ({ seq: event.seq, type: event.type, data: event.data }))
  }
  const bySeq = new Map<number, WireEvent>()
  let beforeSeq: number | undefined
  for (let page = 0; page < 50; page += 1) {
    const request: Record<string, unknown> = {
      address: { kind: 'session', sessionId },
      maxMessages: 500,
    }
    if (beforeSeq !== undefined) request.beforeSeq = beforeSeq
    const result = await sc.events(request, sig())
    const records = (result.records ?? []) as { type?: string; event?: WireEvent }[]
    let added = 0
    let minSeq = Number.POSITIVE_INFINITY
    for (const record of records) {
      const event = record.event
      if (event === undefined || bySeq.has(event.seq)) continue
      bySeq.set(event.seq, event)
      added += 1
      minSeq = Math.min(minSeq, event.seq)
    }
    if (result.hasMore !== true || added === 0) break
    beforeSeq = Number.isFinite(minSeq) ? minSeq : undefined
    if (beforeSeq === undefined) break
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

function ofType(events: readonly WireEvent[], type: string): WireEvent[] {
  return events.filter((event) => event.type === type)
}

/** `reason.kind` of the latest `turn/end`, or `undefined` when absent. */
function lastTurnEndKind(events: readonly WireEvent[]): string | undefined {
  const last = ofType(events, 'turn/end').at(-1)
  const reason = (last?.data as { reason?: { kind?: string } } | undefined)?.reason
  return reason?.kind
}

function pluginRecords(events: readonly WireEvent[], kind: string): WireEvent[] {
  return ofType(events, `plugin:dsh-ear/${kind}`)
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await delay(100)
  }
}

let currentOverlay = ''

async function bootHost(): Promise<BootedHost> {
  const host = await bootWebHost({ home, overlayPath: currentOverlay, workdir })
  hosts.push(host)
  return host
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`host-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  expect(existsSync(fixtureAgent), `fixture agent exists at ${fixtureAgent}`).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  currentOverlay = writeOverlay(home, 'ear-host.overlay.yml', buildOverlay())
  // The REAL install chain: `dsh plugin --profile web add <package dir>`.
  const installCode = await lib.installPluginProfile('web', home)
  expect(installCode, 'dsh plugin --profile web add exits 0').toBe(0)
  await bootHost()
  console.log(`[host-it] scratch $DSH_HOME: ${home}`)
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('real DSH host integration', () => {
  it('boots with the plugin mounted and all fixture agents configured', async () => {
    const remote = externalRemote(hosts[0]!.ctx)
    const defined = (await remote.listAgents({}, sig())) as { id: string }[]
    const ids = defined.map((agent) => agent.id)
    expect(ids).toContain('fixture-main')
    expect(ids).toContain('fixture-slow')
    expect(ids).toContain('fixture-queue')
    expect(ids).toContain('fixture-nofind')
  })

  it('external and native sessions coexist; the binding is durable', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)

    const created = (await remote.createExternalSession(
      { agentId: 'fixture-main', cwd: workdir },
      sig(),
    )) as { sessionId: string }
    ids.main = created.sessionId

    const native = (await sc.create({ cwd: workdir })) as { sessionId: string }
    ids.native = native.sessionId

    const list = (await sc.list({}, sig())) as {
      items: { sessionId: string; agentAvailable: boolean }[]
    }
    const byId = new Map(list.items.map((item) => [item.sessionId, item]))
    expect(byId.get(ids.main)?.agentAvailable).toBe(true)
    expect(byId.get(ids.native)?.agentAvailable).toBe(true)

    const nativeState = (await sc.state({ sessionId: ids.native }, sig())) as SessionStateLike
    expect(nativeState.active).toBe(true)

    const binding = (await remote.getBinding({ sessionId: ids.main }, sig())) as {
      status: string
      host?: { kind: string; ref: string }
      agentDefinitionId: string
      externalSessionId?: string
    }
    expect(binding.status).toBe('active')
    expect(binding.host?.kind).toBe('dsh')
    expect(binding.agentDefinitionId).toBe('fixture-main')
    expect(typeof binding.externalSessionId).toBe('string')
    mainExternalSessionId = binding.externalSessionId as string
  })

  it('a native prompt reaches the external agent; honest events and plugin records land', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)
    await sc.prompt(
      {
        requestId: 'req-main-1',
        sessionId: ids.main,
        mode: 'queue',
        content: [{ type: 'text', text: 'hello fixture' }],
      },
      sig(),
    )
    const waited = (await sc.wait({ sessionId: ids.main, timeoutMs: 30_000 }, sig())) as {
      reason: string
    }
    expect(waited.reason).toBe('idle')

    const events = await readAllEvents(ctx, sc, ids.main)
    const types = events.map((event) => event.type)
    expect(types).toContain('turn/start')
    expect(types).toContain('user/message')
    expect(types).toContain('turn/end')

    const turnEnd = ofType(events, 'turn/end').at(-1)
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(turnEnd).toBeDefined()

    const userMessage = ofType(events, 'user/message')[0]
    expect(JSON.stringify(userMessage?.data)).toContain('hello fixture')
    expect(JSON.stringify(userMessage?.data)).toContain('req-main-1')

    const pluginTypes = types.filter((type) => type.startsWith('plugin:dsh-ear/'))
    expect(pluginTypes).toContain('plugin:dsh-ear/binding')
    expect(pluginTypes).toContain('plugin:dsh-ear/output')
    expect(pluginTypes).toContain('plugin:dsh-ear/turn')

    const outputKinds = pluginRecords(events, 'output').map(
      (record) => (record.data as { event?: { type?: string } }).event?.type,
    )
    expect(outputKinds).toContain('tool.observed')
    expect(outputKinds).toContain('message.delta')

    const sessionKinds = pluginRecords(events, 'session').map(
      (record) => (record.data as { event?: { type?: string } }).event?.type,
    )
    expect(sessionKinds).toContain('config.updated')
    expect(sessionKinds).toContain('usage.reported')
    expect(sessionKinds).toContain('session.info')
    expect(sessionKinds).toContain('commands.updated')

    // The plugin's own Remote surface exposes the runtime-owned config.
    const options = (await remote.configOptions({ sessionId: ids.main }, sig())) as {
      id: string
    }[]
    expect(options.length).toBeGreaterThan(0)
    const target = options.find((option) => option.id === 'verbose') ?? options[0]!
    const updated = (await remote.setConfigOption(
      {
        sessionId: ids.main,
        optionId: target.id,
        value: target.id === 'verbose' ? 'true' : 'smart',
      },
      sig(),
    )) as unknown[]
    expect(updated.length).toBeGreaterThan(0)

    const store = readFixtureStore('main')
    expect(Object.keys(store.sessions)).toContain(mainExternalSessionId)
  })

  it('selecting another harness model on an external session opens a new session', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)
    const native = nativeService(ctx)
    const agent = agents(ctx).get(ids.main)
    expect(agent).toBeDefined()
    expect(agent.model.current()).toBeUndefined()

    // A second runtime makes the cross-harness branch reachable without any
    // model-provider credentials: the registry entry itself becomes a virtual
    // provider group in the native catalog.
    await native.createRuntime({
      id: 'fixture-handoff',
      displayName: 'Fixture handoff',
      command: process.execPath,
      args: [fixtureAgent],
      env: {
        FIXTURE_SCENARIO: 'resume',
        FIXTURE_SESSION_STORE: join(home, 'handoff.sessions.json'),
        FIXTURE_PIDFILE: join(home, 'handoff.pid'),
      },
      models: ['fast'],
    })
    const catalog = (await modelController(ctx).catalog()) as {
      groups: { id: string; models: { id: string }[] }[]
    }
    expect(
      catalog.groups.find((entry) => entry.id === 'fixture-handoff'),
      'the registered runtime appears in the native catalog',
    ).toBeDefined()
    const before = ((await remote.listBindings({}, sig())) as unknown[]).length

    const picked = (await sc.selectModel({
      sessionId: ids.main,
      provider: 'fixture-handoff',
      model: 'fast',
    })) as { selected: { provider: string } }
    expect(picked.selected.provider).toBe('fixture-handoff')

    // The handoff opens the other harness's session and records the marker
    // the browser navigates on; the current session keeps its own harness.
    await waitFor(async () => {
      const events = await readAllEvents(ctx, sc, ids.main)
      return pluginRecords(events as never, 'handoff').some((record) => {
        const data = record.data as { sessionId?: string }
        return typeof data.sessionId === 'string' && data.sessionId.length > 0
      })
    }, 60_000)
    expect(agent.model.current()).toBeUndefined()

    let handoffSessionId = ''
    await waitFor(async () => {
      const bindings = (await remote.listBindings({}, sig())) as {
        sessionId: string
        agentDefinitionId: string
      }[]
      handoffSessionId =
        bindings.find((binding) => binding.agentDefinitionId === 'fixture-handoff')?.sessionId ?? ''
      return handoffSessionId !== '' && bindings.length === before + 1
    }, 60_000)

    // Leave the host as the later tests expect it: close the created session
    // and drop the temporary runtime.
    await remote.closeSession({ sessionId: handoffSessionId }, sig())
    await native.deleteRuntime('fixture-handoff')
  })

  it('the native cancel path stops an external turn', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)
    const created = (await remote.createExternalSession(
      { agentId: 'fixture-slow', cwd: workdir },
      sig(),
    )) as { sessionId: string }
    ids.slow = created.sessionId

    await sc.prompt(
      {
        requestId: 'req-slow-1',
        sessionId: ids.slow,
        mode: 'queue',
        content: [{ type: 'text', text: 'slow turn' }],
      },
      sig(),
    )
    await waitFor(async () => {
      const state = (await sc.state({ sessionId: ids.slow }, sig())) as SessionStateLike
      return state.running
    }, 15_000)

    const cancelled = (await sc.cancel({ sessionId: ids.slow })) as { accepted: boolean }
    expect(cancelled.accepted).toBe(true)

    const waited = (await sc.wait({ sessionId: ids.slow, timeoutMs: 30_000 }, sig())) as {
      reason: string
    }
    expect(waited.reason).toBe('idle')

    const events = await readAllEvents(ctx, sc, ids.slow)
    expect(lastTurnEndKind(events)).toBe('aborted')
  })

  it('the native queue edit removes a pending input on the external inbox', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)
    const created = (await remote.createExternalSession(
      { agentId: 'fixture-queue', cwd: workdir },
      sig(),
    )) as { sessionId: string }
    ids.queue = created.sessionId

    await sc.prompt(
      {
        requestId: 'req-queue-1',
        sessionId: ids.queue,
        mode: 'queue',
        content: [{ type: 'text', text: 'turn A' }],
      },
      sig(),
    )
    await waitFor(async () => {
      const state = (await sc.state({ sessionId: ids.queue }, sig())) as SessionStateLike
      return state.running
    }, 15_000)

    await sc.prompt(
      {
        requestId: 'req-queue-2',
        sessionId: ids.queue,
        mode: 'queue',
        content: [{ type: 'text', text: 'turn B queued' }],
      },
      sig(),
    )

    let itemId: string | undefined
    await waitFor(async () => {
      const state = (await sc.state({ sessionId: ids.queue }, sig())) as SessionStateLike
      const item = (state.queue ?? []).find((entry) => entry.rpcId === 'req-queue-2')
      itemId = item?.id
      return itemId !== undefined
    }, 15_000)

    await sc.updateQueue({
      sessionId: ids.queue,
      itemId,
      action: { kind: 'remove' },
    })

    // Turn A completes; the removed input never becomes a turn.
    await agents(ctx).get(ids.queue).whenIdle()

    const events = await readAllEvents(ctx, sc, ids.queue)
    expect(ofType(events, 'turn/start').length).toBe(1)
    const claimedTexts = ofType(events, 'user/message').map((event) => JSON.stringify(event.data))
    expect(claimedTexts.some((text) => text.includes('turn B queued'))).toBe(false)
    expect(lastTurnEndKind(events)).toBe('completed')
  })

  it('a native fork of an external session is refused (preset sentinel, veto as backup)', async () => {
    const sc = sessionController(hosts[0]!.ctx)
    // Sentinel-stamped sessions fail even earlier than the veto: the forked
    // child inherits `agentPreset: EXTERNAL_SESSION_AGENT_PRESET`, and preset
    // resolution rejects the unregistered id before `agent/created` runs.
    // Pre-sentinel sessions still hit the veto's fork refusal instead.
    await expect(sc.fork({ sessionId: ids.main })).rejects.toThrow(
      /forks of external sessions are not supported|refusing to publish native fork|Unknown agent preset/,
    )
  })

  it('creates the never-resolvable external session used by the veto check', async () => {
    const remote = externalRemote(hosts[0]!.ctx)
    const created = (await remote.createExternalSession(
      { agentId: 'fixture-nofind', cwd: workdir },
      sig(),
    )) as { sessionId: string }
    ids.nofind = created.sessionId
    const pidBefore = readPid('nofind')
    expect(isPidAlive(pidBefore)).toBe(true)
  })

  it('restart: lazy re-registration, same-session resume, and fail-closed veto', async () => {
    const storeBefore = readFixtureStore('main')
    const mainPidBefore = readPid('main')
    expect(mainPidBefore).toBeDefined()

    // Boot #2 drops `fixture-nofind` from agents[]: its binding survives but
    // the definition is gone, so eager re-registration fails and the session
    // stays unregistered — exactly the fail-closed case the veto guards.
    currentOverlay = writeOverlay(
      home,
      'ear-host-boot2.overlay.yml',
      buildOverlay({ drop: ['fixture-nofind'] }),
    )
    await hosts[0]!.shutdown.shutdown(0)
    hosts.shift()
    expect(isPidAlive(mainPidBefore)).toBe(false)

    const host2 = await bootHost()
    const ctx = host2.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)

    // Lazy re-registration publishes the agent without spawning the harness.
    await waitFor(async () => agents(ctx).get(ids.main) !== undefined, 60_000)
    const pidAfterBoot = readPid('main')
    expect(pidAfterBoot).toBe(mainPidBefore)
    expect(isPidAlive(pidAfterBoot)).toBe(false)

    // The unregistered binding stayed unregistered.
    expect(agents(ctx).get(ids.nofind)).toBeUndefined()

    const binding = (await remote.getBinding({ sessionId: ids.main }, sig())) as {
      status: string
      externalSessionId?: string
    }
    expect(binding.status).toBe('active')
    expect(binding.externalSessionId).toBe(mainExternalSessionId)

    // First prompt after restart attaches lazily and resumes the SAME
    // external session — no new fixture session is minted.
    await sc.prompt(
      {
        requestId: 'req-main-2',
        sessionId: ids.main,
        mode: 'queue',
        content: [{ type: 'text', text: 'after restart' }],
      },
      sig(),
    )
    const waited = (await sc.wait({ sessionId: ids.main, timeoutMs: 30_000 }, sig())) as {
      reason: string
    }
    expect(waited.reason).toBe('idle')

    const pidNow = readPid('main')
    expect(pidNow).toBeDefined()
    expect(pidNow).not.toBe(mainPidBefore)
    expect(isPidAlive(pidNow)).toBe(true)

    const storeAfter = readFixtureStore('main')
    expect(storeAfter.counter).toBe(storeBefore.counter)
    expect(Object.keys(storeAfter.sessions).sort()).toEqual(Object.keys(storeBefore.sessions).sort())

    const events = await readAllEvents(ctx, sc, ids.main)
    expect(ofType(events, 'turn/start').length).toBe(2)
    expect(
      ofType(events, 'user/message').some((event) => JSON.stringify(event.data).includes('after restart')),
    ).toBe(true)

    // Fail-closed: a native resume attempt on the unregistered external
    // session is refused — the preset sentinel rejects it at
    // `composeAgent`→`agentPresets.resolve` before the factory runs (the
    // `agent/created` veto remains the backup for pre-sentinel sessions) —
    // and its persisted log stays readable afterwards.
    await expect(
      sc.prompt(
        {
          requestId: 'req-nofind-1',
          sessionId: ids.nofind,
          mode: 'queue',
          content: [{ type: 'text', text: 'must never run' }],
        },
        sig(),
      ),
    ).rejects.toThrow(/refusing to publish a native agent|external-session binding|Unknown agent preset/)

    const nofindEvents = await readAllEvents(ctx, sc, ids.nofind)
    expect(nofindEvents.length).toBeGreaterThan(0)
    expect(pluginRecords(nofindEvents, 'binding').length).toBe(1)
  })

  it.runIf(devinAvailable)(
    'real devin acp: external session create + prompt + records through the host',
    async () => {
      // Runs on the second boot — also proves external creation works after
      // a host restart, not only on a fresh profile.
      const ctx = hosts[0]!.ctx
      const sc = sessionController(ctx)
      const remote = externalRemote(ctx)

      const created = (await remote.createExternalSession(
        { agentId: 'devin-real', cwd: workdir },
        sig(),
      )) as { sessionId: string }
      const sessionId = created.sessionId

      await sc.prompt(
        {
          requestId: 'req-devin-1',
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: 'Reply with exactly: OK' }],
        },
        sig(),
      )
      const waited = (await sc.wait({ sessionId, timeoutMs: 120_000 }, sig())) as {
        reason: string
      }
      expect(waited.reason).toBe('idle')

      const events = await readAllEvents(ctx, sc, sessionId)
      expect(lastTurnEndKind(events)).toBe('completed')
      const outputKinds = pluginRecords(events, 'output').map(
        (record) => (record.data as { event?: { type?: string } }).event?.type,
      )
      expect(outputKinds.length).toBeGreaterThan(0)

      const binding = (await remote.getBinding({ sessionId }, sig())) as {
        status: string
        agentDefinitionId: string
      }
      expect(binding.status).toBe('active')
      expect(binding.agentDefinitionId).toBe('devin-real')
    },
    240_000,
  )

  it('shutdown leaves no fixture processes and bindings stay active', async () => {
    // Shut down the second host, then verify every spawned fixture exited.
    const host2 = hosts.pop()
    await host2?.shutdown.shutdown(0)

    for (const tag of ['main', 'slow', 'queue', 'nofind']) {
      const pid = readPid(tag)
      if (pid !== undefined) {
        expect(isPidAlive(pid), `fixture ${tag} pid ${pid} exited`).toBe(false)
      }
    }

    // The durable binding record still says active — the runtime detaches,
    // it never closes the binding on host shutdown.
    const evidence = findBindingEvidence(ids.main)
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
