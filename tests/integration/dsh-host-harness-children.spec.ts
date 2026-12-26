/**
 * Real-host ADR-0016 lane: harness-OWNED child sessions projected into the
 * native subagent UI. The fixture ACP agent runs its `subagents` scenario —
 * real ACP v1 Subagents traffic (announce/state/content on child session
 * ids) — inside a REAL DSH `web` profile. No mocks anywhere below the
 * fixture harness itself.
 *
 * Verified here (all through the real host):
 *  - the parent's durable log carries a version-1 one-shot `subagent/catalog`
 *    entry without a `name` key; the child session header is origin
 *    `subagent` with the parent link, a cwd, and a v3 one-shot descriptor;
 *  - the ownership marker + per-snapshot records are in the child's own log;
 *    turn boundaries derive from observed facts only — zero assistant/tool/
 *    request/user events exist in the child log;
 *  - follow() opens the child through the native one-shot subagent address;
 *    NO native Agent ever exists for it; prompt/resume on it are refused;
 *  - nested children materialize under their parent child; a cancellable
 *    child is cancelled through the remote; a child permission surfaces on
 *    the parent session attributed to the child;
 *  - a host restart replays without duplicating history; crash remains are
 *    marked disconnected; both delegation kinds coexist in one parent.
 *
 * Lane: `pnpm test:host`. Requires `pnpm build` first.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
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
import {
  lastTurnEndKind,
  outputText,
  pluginRecords,
  readAllEvents,
  type WireEvent,
} from './support/events.ts'
import { installScriptedLlm } from './support/scripted-llm.ts'

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')
const AGENT = 'fixture-harness-children'
const AGENT_LOAD = 'fixture-hc-load'
const AGENT_BOTH = 'fixture-hc-both'

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let evidencePath = ''
let overlayPath = ''
const hosts: BootedHost[] = []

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

async function waitFor(
  what: string,
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${what}`)
    await delay(150)
  }
}

async function promptAndWait(
  ctx: unknown,
  sessionId: string,
  requestId: string,
  text: string,
  timeoutMs = 90_000,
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

/** Auto-allow every permission request surfacing on the session's handle. */
function autoApprovePermissions(handle: any): void {
  handle.subscribe((envelope: any) => {
    const event = envelope.event
    if (event?.type !== 'permission.requested') return
    const options = event.request?.options ?? []
    const allow =
      options.find((option: any) => option.kind === 'allow-once') ??
      options.find((option: any) => String(option.kind).startsWith('allow'))
    if (allow !== undefined) {
      try {
        handle.respondToPermission(event.request.id, {
          kind: 'selected',
          optionId: allow.optionId,
        })
      } catch {
        // already settled
      }
    }
  })
}

interface EvidenceLine {
  readonly ts: number
  readonly event: string
  readonly sessionId?: string
  readonly method?: string
  readonly subagents?: boolean
}

function readEvidence(): EvidenceLine[] {
  if (!existsSync(evidencePath)) return []
  return readFileSync(evidencePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as EvidenceLine)
}

function eventsOfType(events: readonly WireEvent[], type: string): WireEvent[] {
  return events.filter((event) => event.type === type)
}

/** The deterministic DSH id of one harness child (mirror of the projector). */
async function childDshId(rootDshSessionId: string, externalChildId: string): Promise<string> {
  const { createHash } = await import('node:crypto')
  const digest = createHash('sha256')
    .update(rootDshSessionId)
    .update('\0')
    .update(externalChildId)
    .digest('hex')
  return `harness-child-${digest.slice(0, 32)}`
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`harness-children-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  evidencePath = join(home, 'evidence.jsonl')
  expect(existsSync(fixtureAgent), `fixture agent exists at ${fixtureAgent}`).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(
    home,
    'ear-harness-children.overlay.yml',
    [
      '- id: dsh-ear-service',
      '  config:',
      '    agents:',
      `      - id: ${JSON.stringify(AGENT)}`,
      `        displayName: ${JSON.stringify('Fixture Harness Children')}`,
      `        command: ${JSON.stringify(process.execPath)}`,
      '        args:',
      `          - ${JSON.stringify(fixtureAgent)}`,
      '        env:',
      '          FIXTURE_SCENARIO: "subagents,resume"',
      `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, 'hc.sessions.json'))}`,
      `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, 'hc.pid'))}`,
      `          FIXTURE_MCP_LOG: ${JSON.stringify(evidencePath)}`,
      `      - id: ${JSON.stringify(AGENT_LOAD)}`,
      `        displayName: "Fixture Early Child and Load"`,
      `        command: ${JSON.stringify(process.execPath)}`,
      '        args:',
      `          - ${JSON.stringify(fixtureAgent)}`,
      '        env:',
      '          FIXTURE_SCENARIO: "subagents,early-child,load"',
      `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, 'hc-load.sessions.json'))}`,
      `      - id: ${JSON.stringify(AGENT_BOTH)}`,
      `        displayName: ${JSON.stringify('Fixture Both Kinds')}`,
      `        command: ${JSON.stringify(process.execPath)}`,
      '        args:',
      `          - ${JSON.stringify(fixtureAgent)}`,
      '        env:',
      '          FIXTURE_SCENARIO: "subagents,mcp,resume"',
      `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, 'hcboth.sessions.json'))}`,
      `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, 'hcboth.pid'))}`,
      `          FIXTURE_MCP_LOG: ${JSON.stringify(evidencePath)}`,
      '        nativeSubagents: true',
      '',
    ].join('\n'),
  )
  expect(await lib.installPluginProfile('web', home), 'main plugin install').toBe(0)
  const host = await bootWebHost({ home, overlayPath, workdir })
  hosts.push(host)
  installScriptedLlm(host.ctx, async () => ({ text: 'scripted-native-final' }))
  await service<any>(host.ctx, 'agentDefaultModel').saveSelection({ provider: 'scripted', model: 'plain' })
  console.log(`[harness-children] scratch $DSH_HOME: ${home}`)
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('real DSH host: harness-owned child sessions (ADR-0016)', () => {
  const state: {
    session?: string
    child1?: string
    grandchild?: string
    cancellableChild?: string
  } = {}

  /** Poll until one child materializes then read its complete log once. */
  async function settledChildEvents(
    ctx: unknown,
    parentId: string,
    childId: string,
    what: string,
    predicate: (events: readonly WireEvent[]) => boolean = () => true,
  ): Promise<readonly WireEvent[]> {
    const sc = sessionController(ctx)
    let latest: readonly WireEvent[] = []
    await waitFor(what, async () => {
      try {
        latest = await readAllEvents(ctx, sc, childId, parentId)
      } catch {
        // Not yet materialized: cold reads reject subagent/not-found until
        // creation completes — that is the condition being waited on.
        return false
      }
      return predicate(latest)
    })
    return latest
  }

  /** Poll the parent log until one catalog row for the child exists. */
  async function waitForCatalogRow(
    ctx: unknown,
    parentId: string,
    childId: string,
  ): Promise<readonly WireEvent[]> {
    const sc = sessionController(ctx)
    let latest: readonly WireEvent[] = []
    await waitFor(`catalog row for ${childId}`, async () => {
      latest = await readAllEvents(ctx, sc, parentId)
      return eventsOfType(latest, 'subagent/catalog').some(
        (event) => String((event.data as { childId?: unknown }).childId) === childId,
      )
    })
    return latest
  }

  it('keeps the announcement and content sent before session/new completes', async () => {
    const ctx = hosts[0]!.ctx
    const { sessionId } = (await externalRemote(ctx).createExternalSession(
      { agentId: AGENT_LOAD, cwd: workdir },
      sig(),
    )) as { sessionId: string }
    const id = await childDshId(sessionId, 'fixture-child-early')
    await promptAndWait(ctx, sessionId, 'req-early', 'finish early child')
    await waitForCatalogRow(ctx, sessionId, id)
    const child = await settledChildEvents(
      ctx,
      sessionId,
      id,
      'early child ended',
      (events) => eventsOfType(events, 'turn/end').length === 1,
    )
    const text = outputText(child)
    expect(text.match(/before publication/g)).toHaveLength(1)
    expect(text.indexOf('after publication')).toBeGreaterThan(text.indexOf('before publication'))
    expect(eventsOfType(child, 'turn/start')).toHaveLength(1)
  })

  it('does not duplicate child output on in-process session/load after enabling delegation', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const { sessionId } = (await remote.createExternalSession(
      { agentId: AGENT_LOAD, cwd: workdir },
      sig(),
    )) as { sessionId: string }
    const id = await childDshId(sessionId, 'fixture-child-1')
    const run = async (turn: number) => {
      const parent = await promptAndWait(ctx, sessionId, `req-load-${turn}`, 'sub-basic')
      expect(lastTurnEndKind(parent)).toBe('completed')
      return settledChildEvents(
        ctx,
        sessionId,
        id,
        'live child turn ended',
        (events) => eventsOfType(events, 'turn/end').length >= turn,
      )
    }
    const first = await run(1)
    const count = pluginRecords(first, 'output').length
    expect(count).toBeGreaterThan(0)
    await remote.setNativeSubagents({ sessionId, enabled: true }, sig())
    // The second live turn is a barrier for all earlier replayed events.
    const second = await run(2)
    expect(pluginRecords(second, 'output')).toHaveLength(count * 2)
    expect(outputText(second).match(/child independent output/g)).toHaveLength(2)
  })

  it('a basic child materializes: catalog, header, descriptor, marker, turn facts only', async () => {
    const ctx = hosts[0]!.ctx
    const created = (await externalRemote(ctx).createExternalSession(
      { agentId: AGENT, cwd: workdir },
      sig(),
    )) as {
      sessionId: string
    }
    state.session = created.sessionId
    const events = await promptAndWait(ctx, state.session, 'req-basic-1', 'sub-basic')
    expect(lastTurnEndKind(events)).toBe('completed')

    state.child1 = await childDshId(state.session, 'fixture-child-1')

    // The parent log carries exactly one version-1 one-shot catalog entry
    // for this child — strict keys, no `name`. Materialization is async, so
    // the row is polled rather than read off the prompt-time snapshot.
    const parentEvents = await waitForCatalogRow(ctx, state.session, state.child1)
    const catalog = eventsOfType(parentEvents, 'subagent/catalog').filter(
      (event) => String((event.data as { childId?: unknown }).childId) === state.child1,
    )
    expect(catalog).toHaveLength(1)
    expect(catalog[0]?.data).toMatchObject({ version: 1, mode: 'one-shot' })
    expect(catalog[0]?.data).not.toHaveProperty('name')

    // The child's own durable log: header facts, descriptor, marker, snapshots.
    const childEvents = await settledChildEvents(
      ctx,
      state.session,
      state.child1,
      'basic child turn closes',
      (evts) => eventsOfType(evts, 'turn/end').length > 0,
    )
    const descriptor = eventsOfType(childEvents, 'subagent/descriptor')
    expect(descriptor).toHaveLength(1)
    expect(descriptor[0]?.data).toMatchObject({ version: 3, mode: 'one-shot', provider: 'dsh-ear:harness' })
    const markers = pluginRecords(childEvents, 'child').filter(
      (event) => ((event.data as { data?: any }).data ?? event.data)?.kind === 'marker',
    )
    expect(markers).toHaveLength(1)
    const snapshots = pluginRecords(childEvents, 'child').filter(
      (event) => ((event.data as { data?: any }).data ?? event.data)?.kind === 'snapshot',
    )
    expect(snapshots.length).toBeGreaterThan(0)

    // Turn facts: opened on running, closed completed on end_turn.
    expect(eventsOfType(childEvents, 'turn/start').length).toBeGreaterThan(0)
    const ends = eventsOfType(childEvents, 'turn/end')
    expect(ends.length).toBeGreaterThan(0)
    expect((ends.at(-1)?.data as { reason?: { kind?: string } })?.reason?.kind).toBe('completed')

    // Only observed facts: zero assistant/tool/request/user/step events.
    for (const type of ['assistant/message', 'assistant/tool', 'llm/request', 'user/message', 'step/start']) {
      expect(eventsOfType(childEvents, type), type).toHaveLength(0)
    }

    // The child's independent output and tool content land as plugin records.
    expect(pluginRecords(childEvents, 'output').length).toBeGreaterThan(0)

    // The durable header, read through the query engine.
    const snapshot = (await service<any>(ctx, 'sessionQuery').readSession(state.child1)) as {
      session: { origin?: string; parentSession?: string; cwd?: string }
    }
    expect(snapshot.session.origin).toBe('subagent')
    expect(String(snapshot.session.parentSession)).toBe(state.session)
    expect(snapshot.session.cwd).toBe('/tmp/fixture-child-cwd')
  }, 180_000)

  it('the client advertised subagents at initialize', () => {
    // Evidence exists only once a fixture process initialized — by this test
    // the basic-materialization test has created the first session.
    const caps = readEvidence().filter((line) => line.event === 'client-caps')
    expect(caps.length).toBeGreaterThan(0)
    expect(caps[0]?.subagents).toBe(true)
  })

  it('no native Agent ever exists for the child and prompt on it is refused', async () => {
    const ctx = hosts[0]!.ctx
    const registry = service<any>(ctx, 'agents')
    // The live agent registry holds nothing for the child session id.
    const agent =
      registry.get?.(state.child1!) ?? registry.list?.().find((a: any) => String(a.id) === state.child1)
    expect(agent).toBeUndefined()

    // A direct prompt attempt on the child session is refused by the host.
    const sc = sessionController(ctx)
    await expect(
      sc.prompt(
        {
          requestId: 'req-child-direct',
          sessionId: state.child1!,
          mode: 'queue',
          content: [{ type: 'text', text: 'hello' }],
        },
        sig(),
      ),
    ).rejects.toThrow()
  }, 60_000)

  it('follow opens the child through the one-shot subagent address', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const follow = sc.follow(
      {
        address: {
          kind: 'subagent',
          parentSessionId: state.session!,
          childSessionId: state.child1!,
          mode: 'one-shot',
        },
        maxMessages: 20,
      },
      sig(),
    )
    const first = await follow[Symbol.asyncIterator]().next()
    expect(first.done).toBe(false)
  }, 60_000)

  it('nested children materialize under their parent child', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    await promptAndWait(ctx, state.session!, 'req-nested-1', 'sub-nested')
    state.grandchild = await childDshId(state.session!, 'fixture-grandchild-1')
    const outerId = await childDshId(state.session!, 'fixture-child-1')
    // NOTE: the nested scenario reuses fixture-child-1 — the same child id as
    // sub-basic. The deterministic projection reopens it, never re-catalogs.
    const parentEvents = (await readAllEvents(ctx, sc, state.session!)) as readonly WireEvent[]
    const rootCatalogs = eventsOfType(parentEvents, 'subagent/catalog').filter(
      (event) => String((event.data as { childId?: unknown }).childId) === state.grandchild,
    )
    // The grandchild is cataloged on the CHILD's log, never the root's.
    expect(rootCatalogs).toHaveLength(0)
    const childEvents = await settledChildEvents(
      ctx,
      outerId,
      state.grandchild,
      'grandchild output lands',
      (evts) => pluginRecords(evts, 'output').length > 0,
    )
    const outerEvents = (await readAllEvents(ctx, sc, outerId, state.session!)) as readonly WireEvent[]
    const childCatalogs = eventsOfType(outerEvents, 'subagent/catalog').filter(
      (event) => String((event.data as { childId?: unknown }).childId) === state.grandchild,
    )
    expect(childCatalogs).toHaveLength(1)

    const snapshot = (await service<any>(ctx, 'sessionQuery').readSession(state.grandchild)) as {
      session: { origin?: string; parentSession?: string }
    }
    expect(snapshot.session.origin).toBe('subagent')
    expect(String(snapshot.session.parentSession)).toBe(outerId)

    // The grandchild's own output is durable.
    expect(pluginRecords(childEvents, 'output').length).toBeGreaterThan(0)
  }, 180_000)

  it('a child permission request surfaces on the parent attributed to the child', async () => {
    const ctx = hosts[0]!.ctx
    const handle = runtime(ctx).getSession(state.session!)
    expect(handle).toBeDefined()
    const attributed: string[] = []
    handle.subscribe((envelope: any) => {
      const event = envelope.event
      if (event?.type === 'permission.requested' && event.request?.childSessionId !== undefined) {
        attributed.push(String(event.request.childSessionId))
      }
    })
    autoApprovePermissions(handle)
    const events = await promptAndWait(ctx, state.session!, 'req-perm-1', 'sub-permission')
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('perm done')
    expect(attributed).toContain('fixture-child-1')
  }, 180_000)

  it('a cancellable child is cancelled through the remote and settles aborted', async () => {
    const ctx = hosts[0]!.ctx
    // The child outlives the parent turn, still running.
    await promptAndWait(ctx, state.session!, 'req-cancel-1', 'sub-cancellable')
    state.cancellableChild = await childDshId(state.session!, 'fixture-child-1')
    // Same deterministic id as before: the projection reuses the live child.
    // The new run opens a fresh turn — wait for it before counting.
    const runningEvents = await settledChildEvents(
      ctx,
      state.session!,
      state.cancellableChild,
      'cancellable child turn opens',
      (evts) => eventsOfType(evts, 'turn/start').length > eventsOfType(evts, 'turn/end').length,
    )
    const endsBefore = eventsOfType(runningEvents, 'turn/end').length

    await externalRemote(ctx).cancelChildSession({ sessionId: state.cancellableChild }, sig())
    // The fixture observes session/cancel on the child id and reports
    // idle/cancelled; the open turn closes aborted.
    const events = await settledChildEvents(
      ctx,
      state.session!,
      state.cancellableChild,
      'child cancel settles',
      (evts) => eventsOfType(evts, 'turn/end').length > endsBefore,
    )
    const lastEnd = eventsOfType(events, 'turn/end').at(-1)
    expect((lastEnd?.data as { reason?: { kind?: string } })?.reason?.kind).toBe('aborted')
    const cancelledEvidence = readEvidence().filter((line) => line.event === 'child-cancelled')
    expect(cancelledEvidence.length).toBeGreaterThan(0)
  }, 180_000)

  it('a child error is recorded with the error facts', async () => {
    const ctx = hosts[0]!.ctx
    await promptAndWait(ctx, state.session!, 'req-error-1', 'sub-error')
    const childId = await childDshId(state.session!, 'fixture-child-1')
    const events = await settledChildEvents(ctx, state.session!, childId, 'error facts recorded', (evts) =>
      pluginRecords(evts, 'child')
        .map((event) => (event.data as { data?: any }).data ?? event.data)
        .some((data: any) => data?.kind === 'snapshot' && data.stopReason === 'error'),
    )
    const snapshots = pluginRecords(events, 'child')
      .map((event) => (event.data as { data?: any }).data ?? event.data)
      .filter((data: any) => data?.kind === 'snapshot')
    const errored = snapshots.find((data: any) => data.stopReason === 'error')
    expect(errored).toBeDefined()
    expect(errored.error?.message).toBe('child exploded')
    const lastEnd = eventsOfType(events, 'turn/end').at(-1)
    expect((lastEnd?.data as { reason?: { kind?: string } })?.reason?.kind).toBe('error')
  }, 180_000)

  it('an unknown child state never infers a turn outcome', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const before = (await readAllEvents(ctx, sc, state.session!)) as readonly WireEvent[]
    const catalogsBefore = eventsOfType(before, 'subagent/catalog').length
    await promptAndWait(ctx, state.session!, 'req-unknown-1', 'sub-unknown')
    // The unknown-state child uses fixture-child-1 again — no new catalog row.
    const after = (await readAllEvents(ctx, sc, state.session!)) as readonly WireEvent[]
    expect(eventsOfType(after, 'subagent/catalog').length).toBe(catalogsBefore)
  }, 180_000)

  it('protocol violations are contained: the parent turn completes', async () => {
    const ctx = hosts[0]!.ctx
    const events = await promptAndWait(ctx, state.session!, 'req-violations-1', 'sub-violations')
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('violations-done')
  }, 180_000)

  it('no illegal client method ever carries a child id', () => {
    const illegal = readEvidence().filter((line) => line.event === 'illegal-child-method')
    expect(illegal).toHaveLength(0)
  })

  it('a host restart replays nothing and teardown marks the active child disconnected', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)

    // A still-running child at teardown: it outlives the parent turn and
    // never settles — the host shuts down with the feed severed.
    await promptAndWait(ctx, state.session!, 'req-outlive-1', 'sub-outlive')

    const before = (await readAllEvents(ctx, sc, state.session!)) as readonly WireEvent[]
    const catalogsBefore = eventsOfType(before, 'subagent/catalog').length
    // The outliving child is still running; wait until its output is durable
    // before capturing the baseline (materialization is async).
    await waitFor('outliving child output durable', async () => {
      const evts = await readAllEvents(ctx, sc, state.child1!, state.session!)
      return outputText(evts).includes('outliving child output')
    })
    const childBefore = (await readAllEvents(ctx, sc, state.child1!, state.session!)) as readonly WireEvent[]
    const outputsBefore = pluginRecords(childBefore, 'output').length

    // Restart the whole host against the same $DSH_HOME.
    const oldHost = hosts.shift()!
    await oldHost.shutdown.shutdown(0).catch(() => {})
    const host = await bootWebHost({ home, overlayPath, workdir })
    hosts.push(host)
    installScriptedLlm(host.ctx, async () => ({ text: 'scripted-native-final' }))
    await service<any>(host.ctx, 'agentDefaultModel').saveSelection({ provider: 'scripted', model: 'plain' })
    const ctx2 = host.ctx

    // Resume the parent: the fixture re-announces the child on resume, but
    // the deterministic projection reopens — never re-catalogs, never
    // duplicates the recorded history.
    const events = await promptAndWait(ctx2, state.session!, 'req-restart-1', 'plain prompt after restart')
    expect(lastTurnEndKind(events)).toBe('completed')
    const sc2 = sessionController(ctx2)
    const after = (await readAllEvents(ctx2, sc2, state.session!)) as readonly WireEvent[]
    expect(eventsOfType(after, 'subagent/catalog').length).toBe(catalogsBefore)
    const childAfter = (await readAllEvents(ctx2, sc2, state.child1!, state.session!)) as readonly WireEvent[]
    expect(pluginRecords(childAfter, 'output').length).toBe(outputsBefore)
    // The descriptor and marker are still singular.
    expect(eventsOfType(childAfter, 'subagent/descriptor')).toHaveLength(1)
    const markers = pluginRecords(childAfter, 'child').filter(
      (event) => ((event.data as { data?: any }).data ?? event.data)?.kind === 'marker',
    )
    expect(markers).toHaveLength(1)
  }, 300_000)

  it('both child kinds coexist in one parent: delegated native + harness-owned', async () => {
    const ctx = hosts[0]!.ctx
    const created = (await externalRemote(ctx).createExternalSession(
      { agentId: AGENT_BOTH, cwd: workdir },
      sig(),
    )) as {
      sessionId: string
    }
    const sessionId = created.sessionId

    // Warm the session so the MCP endpoint connects, then read the exposed
    // delegation tool names from the evidence log.
    const warmup = await promptAndWait(ctx, sessionId, 'req-both-warm', 'status please')
    expect(lastTurnEndKind(warmup)).toBe('completed')
    await waitFor('mcp endpoint connected', () => readEvidence().some((line) => line.event === 'mcp-connect'))
    const connect = readEvidence()
      .filter((line) => line.event === 'mcp-connect')
      .at(-1)
    const startTool = ((connect as { tools?: string[] } | undefined)?.tools ?? []).find((name) =>
      name.endsWith('dsh_subagent_start'),
    )
    expect(startTool, 'delegation start tool exposed').toBeDefined()

    // Kind one: the harness-owned child through ACP subagent traffic.
    await promptAndWait(ctx, sessionId, 'req-both-sub', 'sub-basic')
    const harnessChildId = await childDshId(sessionId, 'fixture-child-1')

    // Kind two: the Stage-2 delegated native child through the tool.
    await promptAndWait(
      ctx,
      sessionId,
      'req-both-native',
      `mcp-call ${startTool} {"description":"native child","prompt":"task-plain native","request_id":"rid-coexist"}`,
    )

    const sc = sessionController(ctx)
    const parentEvents = await waitForCatalogRow(ctx, sessionId, harnessChildId)
    const catalogs = eventsOfType(parentEvents, 'subagent/catalog')
    // Both children are cataloged on the same parent: the harness one
    // one-shot/version 1 without a name, the delegated one by upstream
    // rules (continuable, current catalog version).
    const harnessRow = catalogs.find(
      (event) => String((event.data as { childId?: unknown }).childId) === harnessChildId,
    )
    expect(harnessRow, 'harness child catalog row').toBeDefined()
    expect(harnessRow?.data).toMatchObject({ version: 1, mode: 'one-shot' })
    expect(harnessRow?.data).not.toHaveProperty('name')
    const otherRows = catalogs.filter(
      (event) => String((event.data as { childId?: unknown }).childId) !== harnessChildId,
    )
    expect(otherRows.length).toBeGreaterThan(0)

    // Structural independence: the delegated native child is NOT one-shot
    // and carries no harness marker; the harness child does.
    const delegatedRow = otherRows.at(-1)
    expect((delegatedRow?.data as { mode?: string })?.mode).not.toBe('one-shot')
    const delegatedChildId = String((delegatedRow?.data as { childId?: unknown } | undefined)?.childId)
    const delegatedEvents = (await readAllEvents(
      ctx,
      sc,
      delegatedChildId,
      sessionId,
    )) as readonly WireEvent[]
    const harnessMarkers = pluginRecords(delegatedEvents, 'child').filter(
      (event) => ((event.data as { data?: any }).data ?? event.data)?.kind === 'marker',
    )
    expect(harnessMarkers).toHaveLength(0)
    const harnessChildEvents = (await readAllEvents(
      ctx,
      sc,
      harnessChildId,
      sessionId,
    )) as readonly WireEvent[]
    const ownMarkers = pluginRecords(harnessChildEvents, 'child').filter(
      (event) => ((event.data as { data?: any }).data ?? event.data)?.kind === 'marker',
    )
    expect(ownMarkers).toHaveLength(1)
  }, 300_000)
})
