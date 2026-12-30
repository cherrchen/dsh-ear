/**
 * Native-session integration acceptance lane (Phase B, real DSH host).
 *
 * Boots the REAL pinned DSH `web` profile with this plugin installed and a
 * fixture ACP agent whose cordis config DECLARES virtual models. It then
 * drives the native surfaces only — no EAR-specific creation entry:
 *
 * 1. the virtual provider appears in the native `modelCatalog`;
 * 2. selecting it on a blank native Session promotes that Session to a real
 *    ExternalAgent session (binding created, projection carries the new id,
 *    deployment default restored);
 * 3. the native prompt/cancel path drives the external harness;
 * 4. the selected model AND reasoning level are applied to the harness, a
 *    same-runtime switch maps both onto the harness config options, a picker
 *    selection outside the harness hands off to another Session, and a
 *    non-blank native switch still fails closed;
 * 5. a host restart resumes the SAME external session and keeps prompting;
 * 6. the legacy `createExternalSession` Remote entry still works.
 *
 * Lane: `pnpm test:host` (opt-in). Requires `pnpm build` first.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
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
import { installScriptedLlm } from './support/scripted-llm.ts'
import { ofType, readAllEvents } from './support/events.ts'

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')
const RUNTIME_ID = 'fixture-native'
const RUNTIME2_ID = 'fixture-native2'

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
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
function nativeService(ctx: unknown): any {
  return service(ctx, 'externalAgentNative')
}
function defaults(ctx: unknown): any {
  return service(ctx, 'agentDefaultModel')
}
function modelController(ctx: unknown): any {
  return service(ctx, 'modelController')
}
function workspaceController(ctx: unknown): any {
  return service(ctx, 'workspaceController')
}
function agents(ctx: unknown): any {
  return service(ctx, 'agents')
}

async function waitFor(
  what: string,
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${what}`)
    await delay(100)
  }
}

/** One `agents[]` entry with declared virtual models. */
function agentYaml(id: string, tag: string): string {
  return [
    `      - id: ${JSON.stringify(id)}`,
    `        displayName: ${JSON.stringify(`Fixture ${id}`)}`,
    `        command: ${JSON.stringify(process.execPath)}`,
    '        args:',
    `          - ${JSON.stringify(fixtureAgent)}`,
    '        env:',
    '          FIXTURE_SCENARIO: "stream,resume,config-categories,long-context,cancel-honor,slow"',
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, `${tag}.sessions.json`))}`,
    `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, `${tag}.pid`))}`,
    '        models:',
    '          - fast',
    '          - "deepseek-flash[1m]"',
    '        reasoning:',
    '          efforts:',
    '            - id: low',
    '              name: Low',
    '            - id: medium',
    '              name: Medium',
    '            - id: high',
    '              name: High',
    '          defaultEffort: medium',
    '',
  ].join('\n')
}

function buildOverlay(): string {
  return [
    '- id: dsh-ear-service',
    '  config:',
    '    agents:',
    agentYaml(RUNTIME_ID, 'native'),
    agentYaml(RUNTIME2_ID, 'native2'),
  ].join('\n')
}

async function bootHost(): Promise<BootedHost> {
  const host = await bootWebHost({ home, overlayPath, workdir })
  hosts.push(host)
  return host
}

async function projections(ctx: unknown, sessionId: string): Promise<Record<string, unknown>> {
  const value = (await sessionController(ctx).projections({ sessionId }, sig())) as {
    values?: Record<string, unknown>
  } | null
  return value?.values ?? {}
}

async function promptAndWait(
  ctx: unknown,
  sessionId: string,
  text: string,
  requestId: string,
): Promise<{ reason: string; events: { type: string; data: unknown }[] }> {
  const sc = sessionController(ctx)
  await sc.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, sig())
  const waited = (await sc.wait({ sessionId, timeoutMs: 120_000 }, sig())) as { reason: string }
  const events = (await readAllEvents(ctx, sc, sessionId)) as { type: string; data: unknown }[]
  return { reason: waited.reason, events }
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`native-model-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  expect(existsSync(fixtureAgent)).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(home, 'ear-native-model.overlay.yml', buildOverlay())
  expect(await lib.installPluginProfile('web', home), 'main plugin install').toBe(0)
  // Model a Desktop reload where the EAR bundle imports another ESM instance
  // of the exact same Session Store. Never change the host or the installed files.
  let split = false
  let serviceUrl: string | undefined
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'ear-test:reloaded-store') {
        const result = next('@deepseek-ai/dsh-session-store', context)
        split = true
        return { ...result, url: result.url + '?ear-profile-reload' }
      }
      const result = next(specifier, context)
      if (specifier === 'dsh-ear/service') serviceUrl = result.url
      return result
    },
    load(url, context, next) {
      const result = next(url, context)
      if (url !== serviceUrl || !result.source) return result
      const source =
        typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source)
      return {
        ...result,
        source: source.replace(
          /from (['"])@deepseek-ai\/dsh-session-store\1/g,
          'from "ear-test:reloaded-store"',
        ),
      }
    },
  })
  try {
    await bootHost()
    expect(split, 'EAR and DSH imported distinct Session Store instances').toBe(true)
  } finally {
    hooks.deregister()
  }
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('native model routing on a real DSH host', () => {
  const state: {
    workspaceId?: string
    nativeSessionId?: string
    externalSessionId?: string
    defaultBefore?: { provider: string; model: string }
  } = {}

  it('lists the virtual provider in the native model catalog', async () => {
    const ctx = hosts[0]!.ctx
    const catalog = (await modelController(ctx).catalog()) as {
      default: { provider: string; model: string }
      groups: {
        id: string
        models: { id: string; reasoning?: { efforts: { id: string; name: string }[] } }[]
      }[]
    }
    state.defaultBefore = catalog.default
    const group = catalog.groups.find((entry) => entry.id === RUNTIME_ID)
    console.log(
      `[native-model] catalog default=${JSON.stringify(catalog.default)} group=${JSON.stringify(group)}`,
    )
    expect(group, 'virtual provider group').toBeDefined()
    expect(group?.models.map((model) => model.id)).toEqual(['fast', 'deepseek-flash[1m]'])
    // Declared reasoning levels reach the native Effort row through the LLM
    // adapter, so the picker can offer them for the virtual model.
    expect(group?.models[0]?.reasoning?.efforts.map((effort) => effort.id)).toEqual(['low', 'medium', 'high'])
    expect(catalog.groups.find((entry) => entry.id === RUNTIME2_ID)).toBeDefined()

    const workspace = (await workspaceController(ctx).create({ path: workdir })) as {
      workspace: { workspaceId: string }
    }
    state.workspaceId = workspace.workspace.workspaceId
  }, 300_000)

  it('promotes a blank native session when the virtual model is selected', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)
    const native = (await sc.create({ workspaceId: state.workspaceId })) as { sessionId: string }
    state.nativeSessionId = native.sessionId
    expect(agents(ctx).get(native.sessionId), 'native agent exists before promotion').toBeDefined()

    await sc.selectModel({
      sessionId: native.sessionId,
      provider: RUNTIME_ID,
      model: 'deepseek-flash[1m]',
      reasoningEffort: 'high',
    })

    // Neither native submission mode may consume the first turn while
    // session/new is outstanding or before the browser acknowledges navigation.
    const early = (mode: 'queue' | 'steer') =>
      sc.prompt(
        {
          sessionId: native.sessionId,
          requestId: 'early-' + mode,
          mode,
          content: [{ type: 'text', text: 'must remain a draft' }],
        },
        sig(),
      )
    await expect(early('queue')).rejects.toThrow(/Switching to an external session/)

    await waitFor('promotion binding', async () => {
      const bindings = (await remote.listBindings({}, sig())) as { agentDefinitionId: string }[]
      return bindings.some((binding) => binding.agentDefinitionId === RUNTIME_ID)
    })
    const bindings = (await externalRemote(ctx).listBindings({}, sig())) as {
      sessionId: string
      agentDefinitionId: string
      status: string
    }[]
    const binding = bindings.find((entry) => entry.agentDefinitionId === RUNTIME_ID)
    expect(binding?.status).toBe('active')
    expect(binding?.sessionId).toBeDefined()
    state.externalSessionId = binding!.sessionId

    await waitFor('promotion projection', async () => {
      const values = await projections(ctx, native.sessionId)
      const projection = values.externalAgentRuntime as { promotedSessionId?: string } | undefined
      return projection?.promotedSessionId === state.externalSessionId
    })
    await expect(early('steer')).rejects.toThrow(/Switching to an external session/)
    expect((await readAllEvents(ctx, sc, native.sessionId)).some((e) => e.type === 'turn/start')).toBe(false)
    await remote.acknowledgePromotion({ sessionId: native.sessionId, target: state.externalSessionId }, sig())
    const values = await projections(ctx, state.externalSessionId!)
    const external = values.externalAgentRuntime as
      { isExternal?: boolean; agentDefinitionId?: string } | undefined
    const modelSelection = values.modelSelection as
      { next?: { provider: string; model: string; reasoningEffort?: string } } | undefined
    console.log(
      `[native-model] promoted E=${state.externalSessionId} projection=${JSON.stringify(external)} ` +
        `selection=${JSON.stringify(modelSelection)}`,
    )
    expect(external?.isExternal).toBe(true)
    expect(external?.agentDefinitionId).toBe(RUNTIME_ID)
    expect(modelSelection?.next).toMatchObject({
      provider: RUNTIME_ID,
      model: 'deepseek-flash[1m]',
      reasoningEffort: 'high',
    })

    // The promotion wrote the pick to the harness: the fixture starts on
    // `fast`/`medium`, so both options must now report the selected values.
    await waitFor('harness selection applied at creation', async () => {
      const latest = await projections(ctx, state.externalSessionId!)
      const projection = latest.externalAgentRuntime as
        { configOptions?: { id: string; category?: string; currentValue: string }[] } | undefined
      // The fixture announces its reasoning option as id "effort"; match by
      // the ACP category so the assertion does not depend on the harness's id.
      const valueOf = (id: string, category?: string) =>
        projection?.configOptions?.find(
          (option) => option.id === id || (category !== undefined && option.category === category),
        )?.currentValue
      return valueOf('model') === 'deepseek-flash[1m]' && valueOf('effort', 'thought_level') === 'high'
    })

    // The deployment default must not be overwritten by the virtual model.
    await waitFor('default restored', () => {
      const current = defaults(ctx).currentSelection() as { provider: string }
      return current.provider === state.defaultBefore?.provider
    })
    expect(defaults(ctx).currentSelection()).toMatchObject(state.defaultBefore!)
    expect(agents(ctx).get(native.sessionId), 'native agent was replaced, not reused').toBeDefined()
  }, 300_000)

  it('drives the external harness through the native prompt path', async () => {
    const ctx = hosts[0]!.ctx
    const result = await promptAndWait(ctx, state.externalSessionId!, 'hello native composer', 'req-native-1')
    const turnEnds = ofType(result.events as never, 'turn/end')
    console.log(
      `[native-model] prompt reason=${result.reason} turnEnds=${JSON.stringify(turnEnds.map((event) => (event.data as { reason?: unknown }).reason))}`,
    )
    expect(result.reason).toBe('idle')
    expect(turnEnds).toHaveLength(1)
    const firstEnd = turnEnds[0]?.data as { reason: { kind: string } } | undefined
    expect(firstEnd?.reason.kind).toBe('completed')
    const store = JSON.parse(readFileSync(join(home, 'native.sessions.json'), 'utf8')) as {
      sessions: Record<string, unknown>
    }
    expect(Object.keys(store.sessions)).toHaveLength(1)
  }, 300_000)

  it('maps a same-runtime model and effort switch onto the harness config options', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    await sc.selectModel({
      sessionId: state.externalSessionId!,
      provider: RUNTIME_ID,
      model: 'fast',
      reasoningEffort: 'low',
    })
    await waitFor('selection projection updated', async () => {
      const values = await projections(ctx, state.externalSessionId!)
      return (values.modelSelection as { next?: { model?: string } } | undefined)?.next?.model === 'fast'
    })
    await waitFor('harness config applied', async () => {
      const values = await projections(ctx, state.externalSessionId!)
      const projection = values.externalAgentRuntime as
        { configOptions?: { id: string; category?: string; currentValue: string }[] } | undefined
      const valueOf = (id: string, category?: string) =>
        projection?.configOptions?.find(
          (option) => option.id === id || (category !== undefined && option.category === category),
        )?.currentValue
      return valueOf('model') === 'fast' && valueOf('effort', 'thought_level') === 'low'
    })
    const values = await projections(ctx, state.externalSessionId!)
    console.log(
      `[native-model] switched configOptions=${JSON.stringify(
        (values.externalAgentRuntime as { configOptions?: unknown }).configOptions,
      )}`,
    )
  }, 300_000)

  it('hands off cross-runtime switches and still refuses non-blank native switches', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const bindingsBefore = ((await externalRemote(ctx).listBindings({}, sig())) as unknown[]).length
    const picked = await sc.selectModel({
      sessionId: state.externalSessionId!,
      provider: RUNTIME2_ID,
      model: 'fast',
    })
    expect(picked.selected).toMatchObject({ provider: RUNTIME2_ID, model: 'fast' })

    // The selection opens a session for the other harness and records the
    // marker the browser navigates on; the current session keeps its harness.
    await waitFor('handoff marker written', async () => {
      const events = (await readAllEvents(ctx, sc, state.externalSessionId!)) as {
        type: string
        data: unknown
      }[]
      return events.some((event) => {
        if (event.type !== 'plugin:dsh-ear/handoff') return false
        const data = event.data as { sessionId?: string }
        return typeof data.sessionId === 'string' && data.sessionId.length > 0
      })
    })
    await waitFor('handoff binding created', async () => {
      const bindings = (await externalRemote(ctx).listBindings({}, sig())) as {
        agentDefinitionId: string
      }[]
      return bindings.length === bindingsBefore + 1
    })

    // Let the deployment default settle back to a real provider before the
    // native session is created, so its prompt path is deterministic.
    await waitFor('default settled', () => {
      const current = defaults(ctx).currentSelection() as { provider: string }
      return current.provider === state.defaultBefore?.provider
    })

    // A native session that already ran a turn must not be hijacked.
    const second = (await sc.create({ workspaceId: state.workspaceId })) as { sessionId: string }
    await sc.prompt(
      {
        requestId: 'req-native-second',
        sessionId: second.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'native turn' }],
      },
      sig(),
    )
    await sc.wait({ sessionId: second.sessionId, timeoutMs: 120_000 }, sig())
    const list = (await sc.list({}, sig())) as {
      items: { sessionId: string; blank: boolean }[]
    }
    expect(list.items.find((item) => item.sessionId === second.sessionId)?.blank, 'native turn started').toBe(
      false,
    )

    const before = ((await externalRemote(ctx).listBindings({}, sig())) as unknown[]).length
    await sc.selectModel({ sessionId: second.sessionId, provider: RUNTIME_ID, model: 'fast' })
    await waitFor('virtual selection reverted', async () => {
      const values = await projections(ctx, second.sessionId)
      const next = (values.modelSelection as { next?: { provider?: string } } | undefined)?.next
      return next?.provider !== RUNTIME_ID
    })
    const after = ((await externalRemote(ctx).listBindings({}, sig())) as unknown[]).length
    const values = await projections(ctx, second.sessionId)
    const selection = values.modelSelection as { next?: { provider?: string } } | undefined
    console.log(
      `[native-model] non-blank native switch: bindings ${before}->${after} selection=${JSON.stringify(selection)}`,
    )
    expect(after).toBe(before)
    expect(selection?.next?.provider).not.toBe(RUNTIME_ID)
  }, 300_000)

  it('stops an external turn through the native cancel path', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const prompt = sc.prompt(
      {
        requestId: 'req-native-cancel',
        sessionId: state.externalSessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'slow streaming request' }],
      },
      sig(),
    )
    await waitFor('turn running', async () => {
      const values = await projections(ctx, state.externalSessionId!)
      return (
        (values.externalAgentRuntime as { runtimeState?: string } | undefined)?.runtimeState === 'running'
      )
    })
    await sc.cancel({ sessionId: state.externalSessionId }, sig())
    await prompt.catch(() => {})
    await sc.wait({ sessionId: state.externalSessionId, timeoutMs: 120_000 }, sig())
    const events = (await readAllEvents(ctx, sc, state.externalSessionId!)) as {
      type: string
      data: { reason?: { kind: string } }
    }[]
    const lastEnd = ofType(events as never, 'turn/end').at(-1)
    console.log(`[native-model] cancel lastTurnEnd=${JSON.stringify(lastEnd?.data)}`)
    expect((lastEnd?.data as { reason?: { kind: string } } | undefined)?.reason?.kind).toBe('aborted')
  }, 300_000)

  it('resumes the SAME external session across a host restart', async () => {
    const first = hosts.shift()!
    await first.shutdown.shutdown(0)
    const host = await bootHost()
    const ctx = host.ctx
    await waitFor('eager re-registration', () => {
      const replay = (agents(ctx).get(state.externalSessionId!) as unknown) !== undefined
      return replay
    })
    const result = await promptAndWait(ctx, state.externalSessionId!, 'after restart', 'req-native-restart')
    const turnEnds = ofType(result.events as never, 'turn/end')
    const store = JSON.parse(readFileSync(join(home, 'native.sessions.json'), 'utf8')) as {
      sessions: Record<string, unknown>
    }
    const lastEnd = turnEnds.at(-1)
    console.log(
      `[native-model] restart lastTurnEnd=${JSON.stringify(lastEnd?.data)} sessions=${Object.keys(store.sessions).length}`,
    )
    expect(lastEnd, 'the restarted prompt ended a turn').toBeDefined()
    expect((lastEnd?.data as { reason: { kind: string } } | undefined)?.reason.kind).toBe('completed')
    // A restart must resume the existing harness session, not mint another.
    expect(Object.keys(store.sessions)).toHaveLength(1)
  }, 420_000)

  it('accepts native input when a second promotion loses to a real pick', async () => {
    const ctx = hosts[0]!.ctx
    installScriptedLlm(ctx, async () => ({ text: 'local native response' }))
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)
    const { sessionId } = (await sc.create({ workspaceId: state.workspaceId })) as { sessionId: string }
    await sc.selectModel({ sessionId, provider: RUNTIME_ID, model: 'fast' })
    let target: string | undefined
    await waitFor('first promotion', async () => {
      const values = await projections(ctx, sessionId)
      target = (values.externalAgentRuntime as { promotedSessionId?: string })?.promotedSessionId
      return target !== undefined
    })
    await remote.acknowledgePromotion({ sessionId, target }, sig())
    const bindings = async () =>
      (await remote.listBindings({}, sig())) as { sessionId: string; status: string }[]
    const previous = new Set((await bindings()).map((b) => b.sessionId))
    await sc.selectModel({ sessionId, provider: RUNTIME2_ID, model: 'fast' })
    await sc.selectModel({ sessionId, provider: 'scripted', model: 'plain' })
    await waitFor('superseded target closed', async () =>
      (await bindings()).some((b) => !previous.has(b.sessionId) && b.status === 'closed'),
    )
    const result = await promptAndWait(ctx, sessionId, 'native after rollback', 'req-native-rollback')
    expect(result.reason).toBe('idle')
    expect(JSON.stringify(result.events)).toContain('local native response')
  })

  it('keeps the legacy Remote creation path working', async () => {
    const ctx = hosts.at(-1)!.ctx
    const remote = externalRemote(ctx)
    const created = (await remote.createExternalSession({ agentId: RUNTIME_ID, cwd: workdir }, sig())) as {
      sessionId: string
    }
    const result = await promptAndWait(ctx, created.sessionId, 'legacy path', 'req-native-legacy')
    const turnEnds = ofType(result.events as never, 'turn/end')
    console.log(`[native-model] legacy create turnEnds=${JSON.stringify(turnEnds.length)}`)
    expect(turnEnds).toHaveLength(1)
    expect(nativeService(ctx), 'native service live').toBeDefined()
  }, 300_000)
})
