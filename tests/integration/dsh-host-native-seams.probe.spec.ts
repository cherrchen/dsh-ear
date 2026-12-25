/**
 * B0 native-seams probes (evidence-only): boots a REAL DSH 0.3.0-rc.4 `web`
 * profile in-process — same machinery as `dsh-host.spec.ts` — with this
 * plugin plus the `tests/fixtures/native-seams-plugin` bundle installed by
 * the real `dsh plugin --profile web add` chain. No DSH service is mocked.
 *
 * The fixture plugin registers a virtual LLM provider `probe-ext` (models
 * m1/m2, stream always throws) and records `agent/pre-step` payloads,
 * `model/selection` session events, and an optional default-restore hook.
 * Each `it` below is one probe (P1–P5 from the B0 seam study); every probe
 * logs its raw observations and asserts the facts it relies on, so the spec
 * documents real host behavior rather than prescribing it.
 *
 * Lane: `pnpm test:host` picks this file up through the usual glob; it can
 * also be run alone with
 * `pnpm exec vitest run --config vitest.host.config.ts tests/integration/dsh-host-native-seams.probe.spec.ts`.
 * Requires `pnpm build` first.
 */

import { existsSync, mkdirSync } from 'node:fs'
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
import { lastTurnEndKind, ofType, readAllEvents } from './support/events.ts'

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')
const SEAMS_PLUGIN_REL = join('..', '..', 'tests', 'fixtures', 'native-seams-plugin')
const PROBE_PROVIDER = 'probe-ext'

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let seamsDir = ''
let overlayPath = ''
const hosts: BootedHost[] = []

const ids = { native: '', external: '', second: '' }
let workspaceId = ''
let workspacePath = ''
let defaultBefore: { provider: string; model: string; reasoningEffort?: string } | undefined

function sig(): AbortSignal {
  return AbortSignal.timeout(170_000)
}

function sessionController(ctx: unknown): any {
  return service(ctx, 'sessionController')
}

function externalRemote(ctx: unknown): any {
  return service(ctx, 'externalAgentRuntimeRemote')
}

function agents(ctx: unknown): any {
  return service(ctx, 'agents')
}

function workspaceController(ctx: unknown): any {
  return service(ctx, 'workspaceController')
}

function seams(ctx: unknown): any {
  return service(ctx, 'earNativeSeams')
}

function defaults(ctx: unknown): any {
  return service(ctx, 'agentDefaultModel')
}

function modelController(ctx: unknown): any {
  return service(ctx, 'modelController')
}

function sameSelection(
  left: { provider?: string; model?: string; reasoningEffort?: string } | undefined,
  right: { provider?: string; model?: string; reasoningEffort?: string } | undefined,
): boolean {
  return (
    left?.provider === right?.provider &&
    left?.model === right?.model &&
    left?.reasoningEffort === right?.reasoningEffort
  )
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await delay(100)
  }
}

/** The Remote-facing facts of one thrown error, for evidence logs. */
function errorFacts(error: unknown): { name: string; code?: string; message: string } {
  const failure = error as { name?: string; code?: string; message?: string }
  return {
    name: failure?.name ?? 'unknown',
    ...(failure?.code === undefined ? {} : { code: failure.code }),
    message: failure?.message ?? String(error),
  }
}

/** The `--patch` overlay configuring the single fixture agent. */
function buildOverlay(): string {
  return [
    '- id: dsh-ear-service',
    '  config:',
    '    agents:',
    '      - id: "fixture-probe"',
    '        displayName: "Fixture Probe"',
    `        command: ${JSON.stringify(process.execPath)}`,
    '        args:',
    `          - ${JSON.stringify(fixtureAgent)}`,
    '        env:',
    '          FIXTURE_SCENARIO: "resume"',
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, 'probe.sessions.json'))}`,
    `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, 'probe.pid'))}`,
    '',
  ].join('\n')
}

async function bootHost(): Promise<BootedHost> {
  const host = await bootWebHost({ home, overlayPath, workdir })
  hosts.push(host)
  return host
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`seams-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  seamsDir = join(lib.REPO_ROOT, SEAMS_PLUGIN_REL)
  expect(existsSync(fixtureAgent), `fixture agent exists at ${fixtureAgent}`).toBe(true)
  expect(existsSync(seamsDir), `seams fixture plugin exists at ${seamsDir}`).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(home, 'ear-seams.overlay.yml', buildOverlay())
  // The REAL install chain for BOTH bundles.
  expect(await lib.installPluginProfile('web', home), 'main plugin install').toBe(0)
  expect(await lib.installPluginProfile('web', home, seamsDir), 'seams plugin install').toBe(0)
  await bootHost()
  console.log(`[seams-it] scratch $DSH_HOME: ${home}`)
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('B0 native-seams probes on a real DSH host', () => {
  it('P1: virtual provider — catalog group, selectModel, default save, prompt failure', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const state = seams(ctx)
    const modelDefaults = defaults(ctx)
    expect(state, 'earNativeSeams service provided by the fixture plugin').toBeDefined()

    const catalog = (await modelController(ctx).catalog()) as {
      default: unknown
      routableProviders: string[]
      groups: { id: string; name: string; models: { id: string; name: string }[] }[]
      failures: { id: string; message: string }[]
    }
    const probeGroup = catalog.groups.find((group) => group.id === PROBE_PROVIDER)
    console.log(
      `[seams-P1] catalog.default=${JSON.stringify(catalog.default)} ` +
        `routable=${JSON.stringify(catalog.routableProviders)} ` +
        `probeGroup=${JSON.stringify(probeGroup)} failures=${JSON.stringify(catalog.failures)}`,
    )
    expect(probeGroup, 'probe-ext appears as a catalog group').toBeDefined()
    expect(probeGroup?.models.map((model) => model.id)).toEqual(['m1', 'm2'])

    const created = (await workspaceController(ctx).create({ path: workdir })) as {
      workspace: { workspaceId: string; path: string }
      created: boolean
    }
    workspaceId = created.workspace.workspaceId
    workspacePath = created.workspace.path
    console.log(`[seams-P1] workspace ${workspaceId} path=${workspacePath} created=${created.created}`)

    const native = (await sc.create({ workspaceId })) as { sessionId: string }
    ids.native = native.sessionId
    console.log(`[seams-P1] native blank session S=${ids.native}`)

    defaultBefore = { ...modelDefaults.currentSelection() }
    console.log(`[seams-P1] agentDefaultModel before=${JSON.stringify(defaultBefore)}`)

    const selected = (await sc.selectModel({
      sessionId: ids.native,
      provider: PROBE_PROVIDER,
      model: 'm1',
    })) as { selected: { provider: string; model: string } }
    console.log(`[seams-P1] selectModel result=${JSON.stringify(selected)}`)
    expect(selected.selected).toMatchObject({ provider: PROBE_PROVIDER, model: 'm1' })

    const immediate = { ...modelDefaults.currentSelection() }
    await waitFor(() => modelDefaults.currentSelection().provider === PROBE_PROVIDER, 15_000)
    const settled = { ...modelDefaults.currentSelection() }
    console.log(
      `[seams-P1] agentDefaultModel immediate=${JSON.stringify(immediate)} settled=${JSON.stringify(settled)}` +
        ` agent.model.current=${JSON.stringify(agents(ctx).get(ids.native)?.model.current())}`,
    )
    expect(settled.provider).toBe(PROBE_PROVIDER)
    expect(settled.model).toBe('m1')

    const streamBefore = state.streamCalls as number
    const prepareBefore = state.prepareCalls as number
    const preStepsBefore = (state.preSteps as unknown[]).length
    await sc.prompt(
      {
        requestId: 'req-seams-p1',
        sessionId: ids.native,
        mode: 'queue',
        content: [{ type: 'text', text: 'probe prompt' }],
      },
      sig(),
    )
    const waited = (await sc.wait({ sessionId: ids.native, timeoutMs: 60_000 }, sig())) as {
      reason: string
    }
    const events = await readAllEvents(ctx, sc, ids.native)
    const turnEnds = ofType(events, 'turn/end')
    console.log(
      `[seams-P1] prompt waited=${waited.reason} ` +
        `streamCalls=${state.streamCalls - streamBefore} prepareCalls=${state.prepareCalls - prepareBefore} ` +
        `turnEnds=${JSON.stringify(turnEnds.map((e) => (e.data as { reason?: unknown })?.reason))} ` +
        `newPreSteps=${JSON.stringify((state.preSteps as unknown[]).slice(preStepsBefore))}`,
    )
    expect(waited.reason).toBe('idle')
    expect(state.streamCalls - streamBefore).toBeGreaterThanOrEqual(1)
    const lastPreStep = (state.preSteps as { provider?: string; model?: string }[]).at(-1)
    expect(lastPreStep?.provider).toBe(PROBE_PROVIDER)
  }, 300_000)

  it('P2: blank-reuse of a live external session is declined, not adopted', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)

    const created = (await remote.createExternalSession(
      { agentId: 'fixture-probe', cwd: workspacePath },
      sig(),
    )) as { sessionId: string }
    ids.external = created.sessionId
    console.log(`[seams-P2] external session E=${ids.external} cwd=${workspacePath}`)

    let adopt: { ok: true; value: unknown } | { ok: false; error: ReturnType<typeof errorFacts> }
    try {
      const value = await sc.create({ workspaceId, sessionId: ids.external })
      adopt = { ok: true, value }
    } catch (error) {
      adopt = { ok: false, error: errorFacts(error) }
    }
    console.log(`[seams-P2] session.create({workspaceId, sessionId:E}) => ${JSON.stringify(adopt)}`)
    // The probe reaches `reuseLive` → `agentPresets.select`; the preset guard
    // reports `agent-preset/locked`, which the controller treats as "this blank
    // is not reusable" and answers by minting a fresh native session. The
    // external session is neither adopted over nor a hard `gateway/internal`
    // failure (the historical dsh-scope leak).
    expect(adopt.ok).toBe(true)
    let declinedToListId: string | undefined
    if (adopt.ok) {
      declinedToListId = (adopt.value as { sessionId: string }).sessionId
      expect(declinedToListId).not.toBe(ids.external)
    }

    const second = (await sc.create({ workspaceId })) as { sessionId: string }
    ids.second = second.sessionId
    console.log(`[seams-P2] session.create({workspaceId}) => S2=${ids.second}`)
    expect(second.sessionId).not.toBe(ids.external)
    expect(second.sessionId).not.toBe(declinedToListId)

    const list = (await sc.list({}, sig())) as {
      items: {
        sessionId: string
        blank: boolean
        agentAvailable: boolean
        updatedAt: string
      }[]
    }
    const ours = list.items
      .map((item, index) => ({ index, ...item }))
      .filter((item) => [ids.native, ids.external, ids.second].includes(item.sessionId))
    console.log(`[seams-P2] list order/flags=${JSON.stringify(ours)}`)
    const externalItem = list.items.find((item) => item.sessionId === ids.external)
    expect(externalItem, 'external session is listed').toBeDefined()
    expect(externalItem?.blank).toBe(true)
    // The unnamed create always mints: S2 is a second blank candidate, while
    // S already ran turns and reports blank=false.
    expect(list.items.find((item) => item.sessionId === ids.second)?.blank).toBe(true)
    expect(list.items.find((item) => item.sessionId === ids.native)?.blank).toBe(false)
  }, 300_000)

  it('mints a fresh chat when the workspace suggests a closed blank external session', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)
    const { sessionId } = await remote.createExternalSession(
      { agentId: 'fixture-probe', cwd: workspacePath },
      sig(),
    )
    await remote.closeSession({ sessionId }, sig())
    const closed = await remote.getBinding({ sessionId }, sig())
    expect(closed.status).toBe('closed')
    const fresh = await sc.create({ workspaceId, sessionId })
    expect(fresh.sessionId).not.toBe(sessionId)
    expect(agents(ctx).get(fresh.sessionId)).toBeDefined()
    expect(agents(ctx).get(sessionId)).toBeUndefined()
    expect(await remote.getBinding({ sessionId }, sig())).toEqual(closed)
    expect((await sc.create({ workspaceId, sessionId: fresh.sessionId })).sessionId).toBe(fresh.sessionId)
  })

  it('P3: model selection on an ExternalAgent', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const state = seams(ctx)

    const agent = agents(ctx).get(ids.external)
    expect(agent, 'external agent is live').toBeDefined()
    agent.session.append('model/selection', { provider: PROBE_PROVIDER, model: 'm1' })
    console.log(`[seams-P3] appended model/selection probe-ext/m1 to E=${ids.external}`)

    const projections = (await sc.projections({ sessionId: ids.external }, sig())) as {
      kind?: string
      values?: Record<string, unknown>
    } | null
    console.log(`[seams-P3] projections=${JSON.stringify(projections?.values?.modelSelection)}`)

    let selection: { ok: true; value: unknown } | { ok: false; error: ReturnType<typeof errorFacts> }
    try {
      const value = await sc.selectModel({
        sessionId: ids.external,
        provider: PROBE_PROVIDER,
        model: 'm1',
      })
      selection = { ok: true, value }
    } catch (error) {
      selection = { ok: false, error: errorFacts(error) }
    }
    console.log(`[seams-P3] selectModel on E => ${JSON.stringify(selection)}`)
    console.log(
      `[seams-P3] recorded model/selection events=${JSON.stringify(
        (state.modelSelections as { sessionId: string; selection: unknown }[]).filter(
          (entry) => entry.sessionId === ids.external,
        ),
      )}`,
    )
    // The picker accepts a cross-runtime selection and hands it off to a new
    // Session; the external session's own selection stays untouched.
    expect(selection.ok).toBe(true)
    await waitFor(async () => {
      const events = await readAllEvents(ctx, sc, ids.external)
      return events.some((event) => {
        if (event.type !== 'plugin:dsh-ear/handoff') return false
        const data = event.data as { sessionId?: string }
        return typeof data.sessionId === 'string' && data.sessionId.length > 0
      })
    }, 30_000)
    const projection = projections?.values?.modelSelection as
      { lastUsed?: unknown; next?: { provider?: string; model?: string } } | undefined
    expect(projection?.next).toMatchObject({ provider: PROBE_PROVIDER, model: 'm1' })
  }, 300_000)

  it('P4: agent/pre-step interception on the native session', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const state = seams(ctx)
    const streamCalls = () => state.streamCalls as number

    state.preStepMode = 'reject'
    const beforeReject = streamCalls()
    const preStepsBefore = (state.preSteps as unknown[]).length
    try {
      await sc.prompt(
        {
          requestId: 'req-seams-p4-reject',
          sessionId: ids.native,
          mode: 'queue',
          content: [{ type: 'text', text: 'probe reject' }],
        },
        sig(),
      )
      const waited = (await sc.wait({ sessionId: ids.native, timeoutMs: 60_000 }, sig())) as {
        reason: string
      }
      const events = await readAllEvents(ctx, sc, ids.native)
      console.log(
        `[seams-P4] reject: waited=${waited.reason} ` +
          `streamCallsDelta=${streamCalls() - beforeReject} ` +
          `turnEnds=${JSON.stringify(ofType(events, 'turn/end').map((e) => (e.data as { reason?: unknown })?.reason))} ` +
          `eventTypes=${JSON.stringify([...new Set(events.map((e) => e.type))])} ` +
          `newPreSteps=${JSON.stringify((state.preSteps as unknown[]).slice(preStepsBefore))}`,
      )
      expect(streamCalls() - beforeReject).toBe(0)
    } finally {
      state.preStepMode = 'pass'
    }

    const beforePass = streamCalls()
    const preStepsBeforePass = (state.preSteps as unknown[]).length
    await sc.prompt(
      {
        requestId: 'req-seams-p4-pass',
        sessionId: ids.native,
        mode: 'queue',
        content: [{ type: 'text', text: 'probe pass' }],
      },
      sig(),
    )
    const waited = (await sc.wait({ sessionId: ids.native, timeoutMs: 60_000 }, sig())) as {
      reason: string
    }
    const events = await readAllEvents(ctx, sc, ids.native)
    console.log(
      `[seams-P4] pass: waited=${waited.reason} streamCallsDelta=${streamCalls() - beforePass} ` +
        `lastTurnEnd=${lastTurnEndKind(events)} ` +
        `newPreSteps=${JSON.stringify((state.preSteps as unknown[]).slice(preStepsBeforePass))}`,
    )
    expect(streamCalls() - beforePass).toBeGreaterThanOrEqual(1)
    const lastPreStep = (state.preSteps as { provider?: string; model?: string }[]).at(-1)
    expect(lastPreStep?.provider).toBe(PROBE_PROVIDER)
  }, 300_000)

  it('P5: default restoration and persisted config across restart', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const state = seams(ctx)
    const modelDefaults = defaults(ctx)
    expect(defaultBefore, 'P1 captured the pre-selection default').toBeDefined()

    // Reset the default to the pre-P1 value so the restore target is known.
    await modelDefaults.saveSelection({
      provider: defaultBefore!.provider,
      model: defaultBefore!.model,
      ...(defaultBefore!.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: defaultBefore!.reasoningEffort }),
    })
    await waitFor(() => sameSelection(modelDefaults.currentSelection(), defaultBefore), 15_000)
    console.log(`[seams-P5] default reset to ${JSON.stringify(defaultBefore)}`)

    state.restoreDefault = true
    let selected: unknown
    try {
      selected = await sc.selectModel({
        sessionId: ids.native,
        provider: PROBE_PROVIDER,
        model: 'm2',
      })
    } finally {
      state.restoreDefault = false
    }
    console.log(`[seams-P5] selectModel(m2) => ${JSON.stringify(selected)}`)

    await waitFor(() => sameSelection(modelDefaults.currentSelection(), defaultBefore), 20_000)
    const restored = { ...modelDefaults.currentSelection() }
    const restores = state.restores as { sessionId: string; previous: unknown }[]
    const restoreErrors = state.restoreErrors as string[]
    console.log(
      `[seams-P5] currentSelection after settle=${JSON.stringify(restored)} ` +
        `restores=${JSON.stringify(restores)} restoreErrors=${JSON.stringify(restoreErrors)}`,
    )
    expect(sameSelection(restored, defaultBefore)).toBe(true)
    expect(restoreErrors).toHaveLength(0)
    expect(restores.length).toBeGreaterThanOrEqual(1)
    expect(sameSelection(restores.at(-1)?.previous as typeof defaultBefore, defaultBefore)).toBe(true)

    // Restart the same $DSH_HOME: the persisted profile config must still
    // carry the restored default, proving saveSelection committed it.
    const first = hosts.shift()
    expect(first, 'host under test present').toBeDefined()
    await first!.shutdown.shutdown(0)
    await bootHost()
    const reloaded = { ...defaults(hosts.at(-1)!.ctx).currentSelection() }
    console.log(`[seams-P5] after restart currentSelection=${JSON.stringify(reloaded)}`)
    expect(sameSelection(reloaded, defaultBefore)).toBe(true)
  }, 420_000)
})
