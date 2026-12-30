/**
 * Unit tests for `ExternalAgentNativeService`: runtime registry CRUD, virtual
 * model route registration/replacement, model discovery, and the native →
 * external session promotion decision (including fail-closed revert paths and
 * deployment-default restoration).
 *
 * The fakes mirror the real host contracts this service consumes — they do not
 * mock the service's own logic. Promotion is driven by invoking the registered
 * `session/event` listener exactly as cordis would.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createFakeCordisContext,
  createFakeRuntimeHandle,
  createFakeSession,
  textMessage,
  turnEndedEnvelope,
  flush,
} from '../support/fakes.ts'
import type { VirtualModelAdapter } from '../../src/native/virtual-models.ts'
import { ExternalAgent } from '../../src/agent/external-agent.ts'
import { SessionRecordWriter } from '../../src/persistence/plugin-records.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AgentDefinition } from '@dsh-ear/contracts'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { RuntimeConfigStore } from '../../src/native/runtime-config.ts'
import type { RuntimeConfigEntry } from '../../src/native/runtime-config.ts'
import type { KnownHarnessDefinition } from '../../src/native/harness-detection.ts'
import { ExternalAgentNativeService } from '../../src/native/service.ts'
import type { ConfiguredRuntime } from '../../src/native/service.ts'

// `appendPluginRecord` needs the real Session internals; the fake session
// folds appended tuples into `ownEvents`, so emulate the marker write with an
// `ignorable` event that `pluginRecordOf` still recognizes. `markerFaults`
// lets a test make the write throw.
const markerFaults = vi.hoisted(() => ({ fail: false }))
vi.mock('@deepseek-ai/dsh-session-store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@deepseek-ai/dsh-session-store')>()
  return {
    ...original,
    appendPluginRecord: (
      session: { append: (inputs: readonly (readonly [string, unknown, ...unknown[]])[]) => void },
      type: string,
      data: unknown,
    ) => {
      if (markerFaults.fail) throw new Error('marker write refused')
      session.append([[type, data, { ignorable: true }]])
    },
  }
})

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function fakeDomain() {
  const records = new Map<string, RuntimeConfigEntry>()
  const domain = {
    table: () => ({
      get: (key: string) => records.get(key),
      entries: () => records.entries(),
      put: async (key: string, value: RuntimeConfigEntry) => {
        records.set(key, value)
      },
      delete: async (key: string) => {
        records.delete(key)
      },
    }),
    close: async () => {},
  }
  return { domain: domain as unknown as Domain<never>, records }
}

interface FakeLlm {
  providers: Map<string, unknown>
  registerAdapter(
    list: string[],
    adapter: unknown,
  ): {
    (): void
    replace(next: string[]): void
  }
  listProviders(): { id: string; name: string }[]
}

function fakeLlm(): FakeLlm {
  const providers = new Map<string, unknown>()
  const llm: FakeLlm = {
    providers,
    registerAdapter(list, adapter) {
      if (list.length === 0) throw new Error('an adapter must register at least one provider')
      for (const provider of list) {
        if (providers.has(provider)) throw new Error(`duplicate provider ${provider}`)
      }
      let owned = [...list]
      for (const provider of owned) providers.set(provider, adapter)
      const handle = (() => {
        for (const provider of owned) providers.delete(provider)
        owned = []
      }) as { (): void; replace(next: string[]): void }
      handle.replace = (next) => {
        for (const provider of owned) providers.delete(provider)
        owned = [...next]
        for (const provider of next) providers.set(provider, adapter)
      }
      return handle
    },
    listProviders: () => [...providers.keys()].map((id) => ({ id, name: id })),
  }
  return llm
}

interface FakeSession {
  id: ReturnType<typeof SessionId>
  header: { cwd?: string }
  ownEvents(): { type: string; data: unknown; seq: number }[]
  append(inputs: readonly (readonly [string, unknown, ...unknown[]])[]): []
  /**
   * Land an event in the durable log the way the host does BEFORE the
   * `session/event` listeners run — without touching `appended`, which tracks
   * only the service's own writes.
   */
  inject(type: string, data: unknown): void
}

function fakeSession(
  id: string,
  options: { cwd?: string; events?: { type: string; data: unknown; ignorable?: boolean }[] } = {},
) {
  const events = (options.events ?? []).map((event, index) => ({ ...event, seq: index }))
  const appended: (readonly [string, unknown])[] = []
  const session: FakeSession = {
    id: SessionId(id),
    header: { ...(options.cwd === undefined ? {} : { cwd: options.cwd }) },
    ownEvents: () => events,
    inject(type, data) {
      events.push({ type, data, seq: events.length })
    },
    append(inputs) {
      for (const input of inputs) {
        appended.push(input)
        events.push({
          type: input[0],
          data: input[1],
          seq: events.length,
          ...(typeof input[2] === 'object' && input[2] !== null ? (input[2] as object) : {}),
        })
      }
      return []
    },
  }
  return { session, appended, events }
}

function fakeDefaults(initial = { provider: 'deepseek-official', model: 'deepseek-flash' }) {
  let value = { ...initial }
  const saves: unknown[] = []
  const service = {
    currentSelection: () => ({ ...value }),
    async saveSelection(next: { provider: string; model: string }) {
      saves.push(next)
      value = { ...next }
    },
  }
  return { service, saves, current: () => value }
}

function fakeExternalDsh() {
  const created: { agentId: unknown; cwd: string; modelSelection?: unknown }[] = []
  const closed: string[] = []
  let counter = 0
  const bindings: { sessionId: string; agentDefinitionId: string; status: string }[] = []
  const runtime = {
    probeAgent: vi.fn(async (id: unknown) => ({
      definitionId: String(id),
      reachable: true,
      auth: 'unknown',
      problems: [],
    })),
  }
  const service = {
    runtime,
    created,
    bindings,
    async createSession(request: { agentId: unknown; cwd: string; modelSelection?: unknown }) {
      created.push(request)
      counter += 1
      const sessionId = `external-${counter}`
      bindings.push({ sessionId, agentDefinitionId: String(request.agentId), status: 'active' })
      return { session: { id: SessionId(sessionId) } }
    },
    async closeSession(sessionId: unknown) {
      closed.push(String(sessionId))
    },
    async listBindings() {
      return bindings
    },
    closed,
  }
  return service
}

const CONFIG_DEFINITION: AgentDefinition = {
  id: 'devin' as AgentDefinition['id'],
  displayName: 'Devin',
  runtimeId: 'acp' as AgentDefinition['runtimeId'],
  launch: { command: 'devin', args: ['acp'], env: { TOKEN: 'secret' } },
}

interface Harness {
  native: ExternalAgentNativeService
  host: ReturnType<typeof createFakeCordisContext>
  store: RuntimeConfigStore
  records: Map<string, RuntimeConfigEntry>
  llm: FakeLlm
  defaults: ReturnType<typeof fakeDefaults>
  external: ReturnType<typeof fakeExternalDsh>
  sessions: Map<string, FakeSession>
  agents: Map<string, unknown>
  turnCounts: Map<string, number>
  definitions: { calls: AgentDefinition[][] }
  dispose(): Promise<void>
}

async function harness(
  options: {
    configured?: ConfiguredRuntime[]
    entries?: () => Promise<RuntimeConfigEntry[]>
    discoverModels?: (definition: AgentDefinition) => Promise<{
      models: readonly string[]
      reasoning?: {
        efforts: readonly { id: string; name: string; description?: string }[]
        defaultEffort?: string
      }
      notes: readonly string[]
    }>
    knownHarnesses?: readonly KnownHarnessDefinition[]
  } = {},
): Promise<Harness> {
  const { domain, records } = fakeDomain()
  const store = new RuntimeConfigStore(domain)
  for (const entry of (await options.entries?.()) ?? []) {
    await store.upsert(
      {
        id: entry.id,
        displayName: entry.displayName,
        command: entry.command,
        args: entry.args,
        env: entry.env,
        envPolicy: entry.envPolicy,
        passEnv: entry.passEnv,
        ...(entry.flavor === undefined ? {} : { flavor: entry.flavor }),
        enabled: entry.enabled,
        models: entry.models,
      },
      undefined,
    )
  }
  const llm = fakeLlm()
  const defaults = fakeDefaults()
  const external = fakeExternalDsh()
  const sessions = new Map<string, FakeSession>()
  const agents = new Map<string, unknown>()
  const turnCounts = new Map<string, number>()
  const definitions = { calls: [] as AgentDefinition[][] }

  const host = createFakeCordisContext()
  host.ctx.provide('llm', llm)
  host.ctx.provide('agentDefaultModel', defaults.service)
  host.ctx.provide('externalAgentDsh', external)
  host.ctx.provide('sessions', { get: (id: unknown) => sessions.get(String(id)) })
  host.ctx.provide('agents', {
    get: (id: unknown) => agents.get(String(id)),
    turnBoundaryOf: (session: unknown) => ({
      lastTurn: turnCounts.get(String((session as FakeSession).id)) ?? 0,
      openTurnStartSeq: null,
    }),
  })

  const native = new ExternalAgentNativeService(host.ctx, {
    store,
    configured: options.configured ?? [
      { definition: CONFIG_DEFINITION, models: ['swe-2'], enabled: true },
      {
        definition: { ...CONFIG_DEFINITION, id: 'agy' as AgentDefinition['id'], displayName: 'Agy' },
        models: ['m1'],
        enabled: false,
      },
    ],
    ...(options.discoverModels === undefined
      ? {}
      : {
          discoverModels: async (definition: AgentDefinition) => options.discoverModels!(definition),
        }),
    ...(options.knownHarnesses === undefined ? {} : { knownHarnesses: options.knownHarnesses }),
    onDefinitionsChanged: (next) => definitions.calls.push([...next]),
  })
  // Initial route registration may load the optional LLM module.
  await vi.waitFor(() => expect(host.effects.length).toBeGreaterThan(0), { interval: 5 })
  return {
    native,
    host,
    store,
    records,
    llm,
    defaults,
    external,
    sessions,
    agents,
    turnCounts,
    definitions,
    async dispose() {
      for (const effect of host.effects) await effect()
    },
  }
}

/**
 * Invoke the registered `session/event` listener the way cordis would. The
 * host lands the event durable BEFORE the listeners run, so the emulation
 * injects it first — the service's settlement and idempotence scans read the
 * durable log, not the emission.
 */
function emitSessionEvent(
  harness: Harness,
  session: FakeSession,
  event: { type: string; data: unknown },
): void {
  session.inject(event.type, event.data)
  const listeners = harness.host.listeners.get('session/event') ?? []
  for (const listener of listeners) listener(session, event)
}

afterEach(() => {
  markerFaults.fail = false
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ExternalAgentNativeService routes', () => {
  it('detects known harnesses on the Host PATH and marks declared ids', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-ear-native-detect-'))
    const executable = join(directory, 'dev-in-a-box')
    writeFileSync(executable, '#!/bin/sh\n')
    chmodSync(executable, 0o755)
    try {
      const known: readonly KnownHarnessDefinition[] = [
        { id: 'box', displayName: 'Box', command: executable, args: ['acp'] },
        { id: 'missing', displayName: 'Missing', command: join(directory, 'missing'), args: [] },
      ]
      const h = await harness({ knownHarnesses: known })
      const found = await h.native.detectKnownHarnesses()
      expect(found.map((entry) => entry.id)).toEqual(['box'])
      expect(found[0]).toMatchObject({ path: executable, registered: false })
      await h.dispose()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('registers enabled configured runtimes with models and merges the registry view', async () => {
    const h = await harness()
    expect([...h.llm.providers.keys()]).toEqual(['devin'])
    const views = await h.native.listRuntimes()
    expect(views.map((view) => view.id)).toEqual(['agy', 'devin'])
    const devin = views.find((view) => view.id === 'devin')!
    expect(devin).toMatchObject({
      source: 'config',
      editable: false,
      models: ['swe-2'],
      envKeys: ['TOKEN'],
      envPolicy: 'minimal',
      passEnv: [],
      enabled: true,
    })
    expect(devin.args).toEqual(['acp'])
    const agy = views.find((view) => view.id === 'agy')!
    expect(agy.enabled).toBe(false)
    expect(h.definitions.calls.at(-1)?.map((definition) => String(definition.id))).toEqual(['devin', 'agy'])
    await h.dispose()
  })

  it('adds registry runtimes to the routes and removes them on delete/disable', async () => {
    const h = await harness({
      configured: [{ definition: CONFIG_DEFINITION, models: [], enabled: true }],
    })
    expect([...h.llm.providers.keys()]).toEqual([])
    const created = await h.native.createRuntime({
      id: 'local',
      displayName: 'Local',
      command: 'local',
      models: ['m1'],
    })
    expect(created.source).toBe('registry')
    expect(created.revision).toBe(0)
    expect([...h.llm.providers.keys()]).toEqual(['local'])

    await h.native.setRuntimeEnabled('local', false)
    expect([...h.llm.providers.keys()]).toEqual([])
    await h.native.setRuntimeEnabled('local', true)
    expect([...h.llm.providers.keys()]).toEqual(['local'])

    await h.native.deleteRuntime('local')
    expect([...h.llm.providers.keys()]).toEqual([])
    expect(await h.store.get('local')).toBeUndefined()
    await h.dispose()
  })

  it('rejects id collisions with config entries and real LLM providers', async () => {
    const h = await harness()
    await expect(
      h.native.createRuntime({ id: 'devin', displayName: 'X', command: 'x' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    // A real host provider is not ours to shadow.
    ;(h.llm.providers as Map<string, unknown>).set('deepseek-official', {})
    await expect(
      h.native.createRuntime({ id: 'deepseek-official', displayName: 'X', command: 'x' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await h.dispose()
  })

  it('updates partially, preserving Host-only env values, and enforces revisions', async () => {
    const h = await harness({ configured: [] })
    await h.native.createRuntime({
      id: 'local',
      displayName: 'Local',
      command: 'local',
      env: { TOKEN: 'secret' },
      envPolicy: 'inherit',
      passEnv: ['HTTP_PROXY'],
      models: ['m1'],
    })
    const updated = await h.native.updateRuntime({ id: 'local', displayName: 'Local 2' }, 0)
    expect(updated).toMatchObject({ displayName: 'Local 2', revision: 1 })
    expect(updated.envKeys).toEqual(['TOKEN'])
    expect(updated.envPolicy).toBe('inherit')
    expect(updated.passEnv).toEqual(['HTTP_PROXY'])
    const entry = await h.store.get('local')
    expect(entry?.env).toEqual({ TOKEN: 'secret' })
    expect(entry?.envPolicy).toBe('inherit')
    expect(entry?.passEnv).toEqual(['HTTP_PROXY'])

    // Environment additions merge per key: a value the browser never received
    // must survive a partial write that only names the new key.
    const merged = await h.native.updateRuntime({ id: 'local', env: { EXTRA: 'x' } }, 1)
    expect([...merged.envKeys].sort()).toEqual(['EXTRA', 'TOKEN'])
    expect((await h.store.get('local'))?.env).toEqual({ TOKEN: 'secret', EXTRA: 'x' })

    await expect(h.native.updateRuntime({ id: 'local', displayName: 'x' }, 0)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    await expect(h.native.updateRuntime({ id: 'missing', displayName: 'x' }, 0)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await h.dispose()
  })

  it('deletes a runtime even while external sessions still use it', async () => {
    const h = await harness({ configured: [] })
    await h.native.createRuntime({
      id: 'local',
      displayName: 'Local',
      command: 'local',
      models: ['fast'],
    })
    h.external.bindings.push({ sessionId: 'external-1', agentDefinitionId: 'local', status: 'active' })
    await h.native.deleteRuntime('local')
    // The provider is unregistered; existing sessions keep their history and
    // durable bindings instead of blocking the deletion.
    expect(await h.store.get('local')).toBeUndefined()
    expect(h.llm.providers.has('local')).toBe(false)
    expect(h.external.bindings).toHaveLength(1)
    await h.dispose()
  })

  it('probes and discovers models through the injected hook', async () => {
    const h = await harness({
      configured: [{ definition: CONFIG_DEFINITION, models: [], enabled: true }],
      discoverModels: async () => ({ models: ['fast', 'smart'], notes: ['from harness'] }),
    })
    await h.native.createRuntime({ id: 'local', displayName: 'Local', command: 'local' })
    const probe = await h.native.probeRuntime('local')
    expect(probe.reachable).toBe(true)

    const discovered = await h.native.discoverRuntimeModels('local')
    expect(discovered.models).toEqual(['fast', 'smart'])
    expect((await h.store.get('local'))?.models).toEqual([])
    expect([...h.llm.providers.keys()]).toEqual([])

    // Config-managed runtimes report discovery but cannot persist it.
    const configuredDiscovery = await h.native.discoverRuntimeModels('devin')
    expect(configuredDiscovery.notes.join(' ')).toContain('cordis config')
    expect(configuredDiscovery.models).toEqual(['fast', 'smart'])
    expect(await h.store.get('devin')).toBeUndefined()
    await h.dispose()
  })

  it('reports discovered reasoning levels and probes a draft launch spec', async () => {
    const seen: AgentDefinition[] = []
    const h = await harness({
      configured: [],
      discoverModels: async (definition) => {
        seen.push(definition)
        return {
          models: ['fast'],
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High', description: 'More thinking' },
            ],
            defaultEffort: 'high',
          },
          notes: ['from harness'],
        }
      },
    })
    await h.native.createRuntime({ id: 'local', displayName: 'Local', command: 'local' })
    const discovered = await h.native.discoverRuntimeModels('local')
    expect(discovered.reasoning?.defaultEffort).toBe('high')
    expect(discovered.reasoning?.efforts).toHaveLength(2)
    // Reporting is not persisting: the registration form saves the draft.
    expect((await h.store.get('local'))?.models).toEqual([])
    expect((await h.store.get('local'))?.reasoning).toBeUndefined()

    const draft = await h.native.discoverDraftModels({
      command: 'devin',
      args: ['acp'],
      env: { TOKEN: 'secret' },
      envPolicy: 'inherit',
      passEnv: ['HTTP_PROXY'],
      flavor: 'devin',
    })
    expect(draft.models).toEqual(['fast'])
    expect(seen.at(-1)).toMatchObject({
      id: 'draft',
      displayName: 'Draft harness',
      runtimeId: 'acp',
      flavor: 'devin',
      launch: {
        command: 'devin',
        args: ['acp'],
        envPolicy: 'inherit',
        passEnv: ['HTTP_PROXY'],
        env: { TOKEN: 'secret' },
      },
    })
    await h.dispose()
  })

  it('rejects a draft discovery without a command or without the discovery hook', async () => {
    const h = await harness()
    await expect(h.native.discoverDraftModels({ command: '   ' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
    await expect(h.native.discoverDraftModels({ command: 'devin' })).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
    await h.dispose()
  })

  it('exposes declared reasoning for config-managed runtimes', async () => {
    const h = await harness({
      configured: [
        {
          definition: CONFIG_DEFINITION,
          models: ['fast'],
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'high',
          },
          enabled: true,
        },
      ],
    })
    const view = (await h.native.listRuntimes()).find((entry) => entry.id === 'devin')
    expect(view?.reasoning?.defaultEffort).toBe('high')
    const adapter = h.llm.providers.get('devin') as {
      resolveModel(provider: string, model: string): Promise<{ reasoning?: { efforts: { id: string }[] } }>
    }
    const resolved = await adapter.resolveModel('devin', 'fast')
    expect(resolved.reasoning?.efforts.map((effort) => effort.id)).toEqual(['low', 'high'])
    await h.dispose()
  })

  it('drops a virtual selection saved as deployment default and delegates real ones', async () => {
    const h = await harness({ configured: [] })
    await h.native.createRuntime({ id: 'local', displayName: 'Local', command: 'local', models: ['m1'] })
    // The guard wraps the live service: a virtual route never reaches the
    // persisted default, while a real provider save passes through untouched.
    await h.defaults.service.saveSelection({ provider: 'local', model: 'm1' })
    expect(h.defaults.saves).toEqual([])
    expect(h.defaults.current().provider).toBe('deepseek-official')
    await h.defaults.service.saveSelection({ provider: 'deepseek-official', model: 'deepseek-pro' })
    expect(h.defaults.saves).toEqual([{ provider: 'deepseek-official', model: 'deepseek-pro' }])
    expect(h.defaults.current().model).toBe('deepseek-pro')
    await h.dispose()
  })

  it('restores the original saveSelection on dispose', async () => {
    const h = await harness()
    const guarded = h.defaults.service.saveSelection
    await h.dispose()
    expect(h.defaults.service.saveSelection).not.toBe(guarded)
    await h.defaults.service.saveSelection({ provider: 'devin', model: 'swe-2' })
    expect(h.defaults.saves).toEqual([{ provider: 'devin', model: 'swe-2' }])
  })

  it('reports missing discovery and unknown runtimes', async () => {
    const h = await harness()
    await expect(h.native.discoverRuntimeModels('devin')).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    await expect(h.native.probeRuntime('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await h.dispose()
  })
})

describe('ExternalAgentNativeService promotion', () => {
  function seedNative(
    h: Harness,
    options: {
      cwd?: string
      turns?: number
      events?: { type: string; data: unknown; ignorable?: boolean }[]
    },
  ) {
    const created = fakeSession('native-1', {
      ...(options.cwd === undefined ? { cwd: '/work' } : { cwd: options.cwd }),
      ...(options.events === undefined ? {} : { events: options.events }),
    })
    h.sessions.set('native-1', created.session)
    h.agents.set('native-1', { id: SessionId('native-1'), session: created.session })
    h.turnCounts.set('native-1', options.turns ?? 0)
    return created
  }

  it('creates an external session for a blank native session that selected a virtual model', async () => {
    const h = await harness()
    const { session, appended } = seedNative(h, {})
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)

    expect(h.external.created).toHaveLength(1)
    expect(h.external.created[0]).toMatchObject({ cwd: '/work' })
    expect(h.external.created[0]?.modelSelection).toEqual({ provider: 'devin', model: 'swe-2' })
    // The source keeps the user's pick until the client acknowledges it left:
    // no selection append happens at commit time.
    expect(appended.filter((input) => input[0] === 'model/selection')).toEqual([])
    expect(h.defaults.current().provider).toBe('deepseek-official')

    // Idempotent before settlement: a repeated selection event does not
    // create a second session.
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    expect(h.external.created).toHaveLength(1)

    // The acknowledgement settles the source: the previous real selection is
    // appended exactly once and further acknowledgements are no-ops.
    h.native.acknowledgePromotion(session.id, 'external-1')
    expect(appended.filter((input) => input[0] === 'model/selection')).toEqual([
      ['model/selection', h.defaults.current()],
    ])
    h.native.acknowledgePromotion(session.id, 'external-1')
    expect(appended.filter((input) => input[0] === 'model/selection')).toHaveLength(1)

    // After settlement a new virtual pick on the still-blank source promotes
    // again, writing a second target.
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    expect(h.external.created).toHaveLength(2)
    await h.dispose()
  })

  it('settles the source through the latest marker only and ignores stale targets', async () => {
    const h = await harness()
    const { session, appended } = seedNative(h, {})
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    expect(h.external.created).toHaveLength(1)

    // A wrong or stale target never settles and never releases anything.
    h.native.acknowledgePromotion(session.id, 'external-999')
    expect(appended.filter((input) => input[0] === 'model/selection')).toEqual([])

    h.native.acknowledgePromotion(session.id, 'external-1')
    expect(appended.filter((input) => input[0] === 'model/selection')).toHaveLength(1)

    // Re-promote after settlement, then the first target is stale: only the
    // LATEST marker's target acknowledges.
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    expect(h.external.created).toHaveLength(2)
    const selections = () => appended.filter((input) => input[0] === 'model/selection')
    h.native.acknowledgePromotion(session.id, 'external-1')
    expect(selections()).toHaveLength(1)
    h.native.acknowledgePromotion(session.id, 'external-2')
    expect(selections()).toHaveLength(2)
    await h.dispose()
  })

  it('acknowledges against the durable marker even without an in-memory guard', async () => {
    const h = await harness()
    // A session reopened after a host restart: the marker and the virtual
    // pick are durable, but no admission guard was ever armed this lifetime.
    const { session, appended } = seedNative(h, {
      events: [
        { type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-flash' } },
        { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } },
        {
          type: 'plugin:dsh-ear/promotion',
          ignorable: true,
          data: { sessionId: 'external-cold', agentDefinitionId: 'devin', model: 'swe-2' },
        },
      ],
    })
    h.native.acknowledgePromotion(session.id, 'external-cold')
    expect(appended).toContainEqual([
      'model/selection',
      { provider: 'deepseek-official', model: 'deepseek-flash' },
    ])
    // An unknown or disposed session acknowledges to nothing.
    expect(() => h.native.acknowledgePromotion('native-missing', 'external-cold')).not.toThrow()
    await h.dispose()
  })

  it('settles a promoted source when its native agent is published without a client', async () => {
    const h = await harness()
    const { session, appended } = seedNative(h, {})
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    expect(h.external.created).toHaveLength(1)
    expect(appended.filter((input) => input[0] === 'model/selection')).toEqual([])

    // No client ever acknowledges; a republication of the native agent (as a
    // host restart would) settles the source in a microtask instead.
    const created = h.host.listeners.get('agent/created') ?? []
    const agent = h.agents.get(session.id)
    for (const listener of created) listener({ agent })
    await flush(4)
    expect(appended.filter((input) => input[0] === 'model/selection')).toEqual([
      ['model/selection', h.defaults.current()],
    ])
    await h.dispose()
  })

  it('guards only waking input until the matching target opens, then restores the original method', async () => {
    const h = await harness()
    const { session } = seedNative(h, {})
    const send = vi.fn()
    const agent = { id: session.id, send }
    h.agents.set(session.id, agent)
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    const wake = () => agent.send({}, 'next-turn', true)
    expect(wake).toThrow(/Switching/)
    agent.send({}, 'next-step', false)
    expect(send).toHaveBeenCalledTimes(1)
    h.native.acknowledgePromotion(session.id, 'external-1')
    expect(wake).toThrow(/Switching/)
    await flush(12)
    h.native.acknowledgePromotion(session.id, 'stale')
    expect(wake).toThrow(/Switching/)
    h.native.acknowledgePromotion(session.id, 'external-1')
    expect(agent.send).toBe(send)
    wake()
    expect(send).toHaveBeenCalledTimes(2)
    await h.dispose()
  })

  it('re-arms admission if a native pick is superseded again before create settles', async () => {
    const h = await harness()
    const { session } = seedNative(h, {})
    const send = vi.fn()
    const agent = { id: session.id, send }
    h.agents.set(session.id, agent)
    const virtual = { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } }
    emitSessionEvent(h, session, virtual)
    emitSessionEvent(h, session, { type: 'model/selection', data: h.defaults.current() })
    expect(agent.send).toBe(send)
    emitSessionEvent(h, session, virtual)
    expect(() => agent.send({}, 'next-turn', true)).toThrow(/Switching/)
    await flush(12)
    h.native.acknowledgePromotion(session.id, 'external-1')
    expect(agent.send).toBe(send)
    await h.dispose()
  })

  it('unlocks waking input when a real pick supersedes a second promotion', async () => {
    const h = await harness()
    const { session } = seedNative(h, {})
    const send = vi.fn()
    const agent = { id: session.id, send }
    h.agents.set(session.id, agent)
    const virtual = { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } }
    emitSessionEvent(h, session, virtual)
    await flush(12)
    h.native.acknowledgePromotion(session.id, 'external-1')
    emitSessionEvent(h, session, virtual)
    expect(() => agent.send({}, 'next-turn', true)).toThrow(/Switching/)
    emitSessionEvent(h, session, { type: 'model/selection', data: h.defaults.current() })
    await flush(12)
    expect(h.external.closed).toEqual(['external-2'])
    expect(agent.send).toBe(send)
    agent.send({}, 'next-turn', true)
    expect(send).toHaveBeenCalledOnce()
    await h.dispose()
  })

  it('a late ack for the settled target neither unlocks nor rolls back a re-promotion', async () => {
    const h = await harness()
    const { session, appended } = seedNative(h, {})
    const send = vi.fn()
    const agent = { id: session.id, send }
    h.agents.set(session.id, agent)
    const virtual = { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } }
    // Promotion A commits; the client acknowledges it — the source settles.
    emitSessionEvent(h, session, virtual)
    await flush(12)
    expect(h.external.created).toHaveLength(1)
    h.native.acknowledgePromotion(session.id, 'external-1')
    expect(agent.send).toBe(send)
    const settledSelections = appended.filter((input) => input[0] === 'model/selection').length
    // The user picks the virtual model again: promotion B rearms the guard.
    emitSessionEvent(h, session, virtual)
    expect(() => agent.send({}, 'next-turn', true)).toThrow(/Switching/)
    // A late duplicate ack for A arrives while B is in flight: it must not
    // unlock the source nor append a second rollback underneath B.
    h.native.acknowledgePromotion(session.id, 'external-1')
    expect(() => agent.send({}, 'next-turn', true)).toThrow(/Switching/)
    expect(appended.filter((input) => input[0] === 'model/selection')).toHaveLength(settledSelections)
    await flush(12)
    await h.dispose()
  })

  it('removes the instance guard on unload when the original method was inherited', async () => {
    const h = await harness()
    const { session } = seedNative(h, {})
    const agent = Object.assign(Object.create({ send: vi.fn() }), { id: session.id })
    h.agents.set(session.id, agent)
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    expect(Object.hasOwn(agent, 'send')).toBe(true)
    await h.dispose()
    expect(Object.hasOwn(agent, 'send')).toBe(false)
  })

  it('shares automatic promotion with explicit callers and never commits over a newer native pick', async () => {
    const h = await harness()
    const event = { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } }
    const { session, appended } = seedNative(h, { events: [event] })
    emitSessionEvent(h, session, event)
    const explicit = h.native.promoteSession('native-1')
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'real', model: 'newer' } })
    await expect(explicit).rejects.toMatchObject({ code: 'INVALID_STATE' })
    expect(h.external.created.length).toBeLessThanOrEqual(1)
    expect(appended).toEqual([])
    await h.dispose()
  })

  it('closes the created target when a newer pick supersedes the in-flight promotion', async () => {
    const h = await harness()
    const { session, appended } = seedNative(h, {})
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    // A real pick lands while the external session is still being created.
    emitSessionEvent(h, session, {
      type: 'model/selection',
      data: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    await flush(12)

    expect(h.external.created).toHaveLength(1)
    // The superseded target is closed, never marked promoted.
    expect(h.external.closed).toEqual(['external-1'])
    // The newer native pick owns the session: no revert, no promotion marker.
    expect(appended).toEqual([])
    await h.dispose()
  })

  it('closes the created target when the promotion marker cannot be written', async () => {
    markerFaults.fail = true
    const h = await harness()
    const { session, appended } = seedNative(h, {})
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)

    expect(h.external.created).toHaveLength(1)
    expect(h.host.logger.calls.some(({ message }) => message.includes('marker write refused'))).toBe(true)
    expect(Object.hasOwn(h.agents.get(session.id) as object, 'send')).toBe(false)
    // A session that cannot be marked is never promoted; the target is closed.
    expect(h.external.closed).toEqual(['external-1'])
    // The marker never landed and the virtual pick was reverted.
    expect(appended.every((input) => input[0] !== 'plugin:dsh-ear/promotion')).toBe(true)
    await h.dispose()
  })

  it('re-drives a second virtual pick that arrived during an in-flight promotion', async () => {
    const h = await harness({
      configured: [
        { definition: CONFIG_DEFINITION, models: ['swe-2'], enabled: true },
        {
          definition: { ...CONFIG_DEFINITION, id: 'agy' as AgentDefinition['id'], displayName: 'Agy' },
          models: ['m1'],
          enabled: true,
        },
      ],
    })
    const { session } = seedNative(h, {})
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    // A second virtual pick lands while the first promotion is in flight.
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'agy', model: 'm1' } })
    await flush(12)

    // The first promotion was superseded (target closed); the latest pick is
    // then re-driven and commits its own target.
    expect(h.external.created.map((request) => request.agentId)).toEqual(['devin', 'agy'])
    expect(h.external.closed).toEqual(['external-1'])
    await h.dispose()
  })

  it('does not promote a busy native agent or replay a superseded virtual selection', async () => {
    const h = await harness()
    const event = { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } }
    const { session } = seedNative(h, { events: [event] })
    h.agents.set('native-1', { status: 'running' })
    emitSessionEvent(h, session, event)
    await flush(10)
    expect(h.external.created).toHaveLength(0)
    h.agents.set('native-1', { status: 'idle' })
    await expect(h.native.promoteSession('native-1')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await h.dispose()
  })

  it('ignores real providers and unknown virtual models', async () => {
    const h = await harness()
    const { session } = seedNative(h, {})
    emitSessionEvent(h, session, {
      type: 'model/selection',
      data: { provider: 'deepseek-official', model: 'x' },
    })
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'nope' } })
    await flush(8)
    expect(h.external.created).toHaveLength(0)
    await h.dispose()
  })

  it('does not promote a session without a working directory', async () => {
    const h = await harness()
    const created = fakeSession('native-1', {})
    h.sessions.set('native-1', created.session)
    h.agents.set('native-1', {})
    h.turnCounts.set('native-1', 0)
    const { session, appended } = created
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    expect(h.external.created).toHaveLength(0)
    expect(appended.some(([type]) => type === 'model/selection')).toBe(true)
    await h.dispose()
  })

  it('reverts instead of promoting once a native session has started a turn', async () => {
    const h = await harness()
    const real = { provider: 'deepseek-official', model: 'deepseek-flash' }
    const { session, appended } = seedNative(h, {
      turns: 1,
      events: [{ type: 'model/selection', data: real }],
    })
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    expect(h.external.created).toHaveLength(0)
    expect(appended).toContainEqual(['model/selection', real])
    // The refusal is durable and visible: the rollback lands first, then the
    // failure record — so the record's own ordering never clears it.
    const rollback = appended.findIndex((input) => input[0] === 'model/selection')
    const record = appended.findIndex((input) => input[0] === 'plugin:dsh-ear/promotion')
    expect(record).toBeGreaterThan(rollback)
    expect(appended.at(record)?.[1]).toMatchObject({
      agentDefinitionId: 'devin',
      model: 'swe-2',
    })
    const recordData = appended.at(record)?.[1] as { error?: string } | undefined
    expect(typeof recordData?.error).toBe('string')
    await h.dispose()
  })

  it('rolls a failed promotion back exactly once and records the failure', async () => {
    const h = await harness()
    h.external.createSession = async () => {
      throw new Error('spawn refused')
    }
    const real = { provider: 'deepseek-official', model: 'deepseek-flash' }
    const { session, appended } = seedNative(h, {
      events: [{ type: 'model/selection', data: real }],
    })
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    const selections = appended.filter((input) => input[0] === 'model/selection')
    expect(selections).toEqual([['model/selection', real]])
    const record = appended.find((input) => input[0] === 'plugin:dsh-ear/promotion')
    expect(record?.[1]).toMatchObject({ agentDefinitionId: 'devin', model: 'swe-2' })
    const recordData = record?.[1] as { error?: string; sessionId?: string } | undefined
    expect(recordData?.error).toContain('spawn refused')
    expect(recordData?.sessionId).toBeUndefined()

    // A failed promotion never blocks the next pick: the rollback selection
    // already settled the seat, so a re-pick promotes again.
    let counter = 0
    h.external.createSession = async () => {
      counter += 1
      return { session: { id: SessionId(`external-r${counter}`) } }
    }
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    await flush(12)
    expect(counter).toBe(1)
    await h.dispose()
  })

  it('writes no failure record when a newer pick supersedes the promotion', async () => {
    const h = await harness()
    const { session, appended } = seedNative(h, {})
    emitSessionEvent(h, session, { type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } })
    emitSessionEvent(h, session, {
      type: 'model/selection',
      data: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    await flush(12)
    expect(h.external.closed).toEqual(['external-1'])
    expect(appended.filter((input) => input[0] === 'model/selection')).toEqual([])
    expect(appended.every((input) => input[0] !== 'plugin:dsh-ear/promotion')).toBe(true)
    await h.dispose()
  })

  it('explicit promoteSession returns the created id and rejects invalid states', async () => {
    const h = await harness()
    // Unknown session.
    await expect(h.native.promoteSession('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Live session without a virtual selection.
    const empty = seedNative(h, {})
    h.sessions.set('native-2', empty.session)
    h.agents.set('native-2', {})
    h.turnCounts.set('native-2', 0)
    await expect(h.native.promoteSession('native-1')).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    // Virtual selection on a non-blank session.
    const nonBlank = fakeSession('native-3', {
      cwd: '/work',
      events: [{ type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } }],
    })
    h.sessions.set('native-3', nonBlank.session)
    h.agents.set('native-3', {})
    h.turnCounts.set('native-3', 2)
    await expect(h.native.promoteSession('native-3')).rejects.toMatchObject({ code: 'INVALID_STATE' })

    const promoted = fakeSession('native-4', {
      cwd: '/work',
      events: [{ type: 'model/selection', data: { provider: 'devin', model: 'swe-2' } }],
    })
    h.sessions.set('native-4', promoted.session)
    h.agents.set('native-4', {})
    h.turnCounts.set('native-4', 0)
    const id = await h.native.promoteSession('native-4')
    expect(id).toBe('external-1')
    expect(h.external.created).toHaveLength(1)
    await h.dispose()
  })

  it('keeps the deployment default real when a virtual label is picked on an external session', async () => {
    const h = await harness()
    const externalSession = fakeSession('external-1', { cwd: '/work' })
    h.sessions.set('external-1', externalSession.session)
    // A real ExternalAgent instance: the service branches on instanceof.
    const fakeRuntime = createFakeRuntimeHandle()
    const { session: agentSession, inboxState } = createFakeSession('external-1')
    const agent = new ExternalAgent({
      hostCtx: h.host.ctx,
      session: agentSession,
      runtime: fakeRuntime,
      agentDefinitionId: 'devin',
      lastTurn: 0,
      readInbox: () => inboxState,
      records: new SessionRecordWriter(agentSession),
    })
    h.agents.set('external-1', agent)
    h.turnCounts.set('external-1', 0)
    emitSessionEvent(h, externalSession.session, {
      type: 'model/selection',
      data: { provider: 'devin', model: 'swe-2' },
    })
    // The controller's background save lands through the guard, which drops
    // it: the default never turns virtual, so nothing needs restoring.
    await h.defaults.service.saveSelection({ provider: 'devin', model: 'swe-2' })
    await flush(4)
    expect(h.defaults.saves).toEqual([])
    expect(h.defaults.current().provider).toBe('deepseek-official')
    expect(h.external.created).toHaveLength(0)
    await h.dispose()
  })
})

describe('nativeSubagentsEnabled (ADR-0015)', () => {
  it('reads the config entry flag for cordis-configured runtimes', async () => {
    const h = await harness({
      configured: [
        { definition: CONFIG_DEFINITION, models: ['swe-2'], enabled: true, nativeSubagents: true },
      ],
    })
    expect(await h.native.nativeSubagentsEnabled('devin')).toBe(true)
    await h.dispose()
  })

  it('reads the registry entry flag and defaults to false', async () => {
    const h = await harness()
    await h.native.createRuntime({ id: 'plain', displayName: 'Plain', command: 'x' })
    expect(await h.native.nativeSubagentsEnabled('plain')).toBe(false)
    await h.native.createRuntime({ id: 'delegating', displayName: 'D', command: 'x', nativeSubagents: true })
    expect(await h.native.nativeSubagentsEnabled('delegating')).toBe(true)
    await h.dispose()
  })

  it('unknown runtimes answer false', async () => {
    const h = await harness()
    expect(await h.native.nativeSubagentsEnabled('ghost')).toBe(false)
    await h.dispose()
  })

  it('the runtime view carries the flag for both sources', async () => {
    const h = await harness({
      configured: [
        { definition: CONFIG_DEFINITION, models: ['swe-2'], enabled: true, nativeSubagents: true },
      ],
    })
    const views = await h.native.listRuntimes()
    expect(views.find((view) => view.id === 'devin')?.nativeSubagents).toBe(true)
    const created = await h.native.createRuntime({
      id: 'reg',
      displayName: 'R',
      command: 'x',
      nativeSubagents: true,
    })
    expect(created.nativeSubagents).toBe(true)
    await h.dispose()
  })

  it('an update patch can flip the flag without touching the rest', async () => {
    const h = await harness()
    const created = await h.native.createRuntime({ id: 'flip', displayName: 'F', command: 'x' })
    expect(created.nativeSubagents).toBe(false)
    const updated = await h.native.updateRuntime({ id: 'flip', nativeSubagents: true }, created.revision ?? 0)
    expect(updated.nativeSubagents).toBe(true)
    expect(await h.native.nativeSubagentsEnabled('flip')).toBe(true)
    // setEnabled preserves the flag (it rewrites the entry wholesale).
    await h.native.setRuntimeEnabled('flip', false)
    expect(await h.native.nativeSubagentsEnabled('flip')).toBe(true)
    await h.dispose()
  })
})

it('routes only a live, unseeded DSH child with a descriptor and releases its runtime on disposal', async () => {
  const h = await harness()
  const adapter = h.llm.providers.get('devin') as VirtualModelAdapter
  const handle = createFakeRuntimeHandle()
  const createSession = vi.fn(async () => handle)
  Object.assign(h.external.runtime, { createSession })
  const { session } = fakeSession('child', { cwd: '/work' })
  const earlier = textMessage('previous unsuccessful task')
  const current = textMessage('new task')
  const request = () =>
    Array.fromAsync(
      adapter.stream({
        sessionId: session.id,
        provider: 'devin',
        model: 'swe-2',
        messages: [earlier, current],
      }),
    )
  h.sessions.set(session.id, session)
  h.agents.set(session.id, { session })
  await expect(request()).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  Object.assign(session.header, { origin: 'subagent', parentSession: SessionId('parent') })
  await expect(request()).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  session.inject('subagent/descriptor', {})
  session.inject('step/start', { turn: 1, step: 1 })
  session.inject('user/message', earlier)
  session.inject('step/end', { turn: 1, step: 1 })
  session.inject('step/start', { turn: 2, step: 1 })
  session.inject('user/message', current)
  Object.assign(session.header, { isSeeded: true })
  await expect(request()).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  expect(createSession).not.toHaveBeenCalled()
  Object.assign(session.header, { isSeeded: false })
  await expect(request()).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  expect(createSession).not.toHaveBeenCalled()
  const ensure = vi.fn(async () => '/work/child')
  h.host.ctx.provide('workingDirectory', { ensure })
  const agent = h.agents.get(session.id)
  ensure.mockImplementationOnce(async () => {
    h.agents.delete(session.id)
    return '/work/child'
  })
  await expect(request()).rejects.toMatchObject({ code: 'INVALID_STATE' })
  expect(createSession).not.toHaveBeenCalled()
  h.agents.set(session.id, agent)
  const result = request()
  await flush()
  expect(createSession).toHaveBeenCalledWith({ agentId: 'devin', cwd: '/work/child' })
  expect(handle.submits[0]?.content).toEqual([{ type: 'text', text: 'new task' }])
  turnEndedEnvelope(handle, 'rt-turn-1')
  expect((await result).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  for (const listener of h.host.listeners.get('session/disposed') ?? []) listener(session)
  await flush()
  expect(handle.closed).toBe(1)
  await h.dispose()
})
