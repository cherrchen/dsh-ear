/**
 * Unit tests for `ExternalAgentRuntimeRemoteService`: the
 * `externalAgentRuntime` Remote namespace. Covers endpoint registration,
 * delegation to `ctx.externalAgentDsh`, and the RuntimeError → RemoteError
 * mapping.
 */

import { describe, expect, it } from 'vitest'
import { brandId, RuntimeError } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  ConfigOption,
  PermissionOutcome,
  RuntimeBinding,
  RuntimeSessionHandle,
  RuntimeSessionId,
} from '@dsh-ear/contracts'
import { remoteErrorOf, remoteMethods, RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
import { createFakeCordisContext } from '../support/fakes.ts'
import { ExternalAgentRuntimeRemoteService } from '../../src/remote.ts'

const SIGNAL = new AbortController().signal

function binding(sessionId: string): RuntimeBinding {
  return {
    sessionId: brandId<RuntimeSessionId>(sessionId),
    runtimeId: brandId('acp'),
    agentDefinitionId: brandId<AgentDefinitionId>('def-1'),
    cwd: '/work',
    resumeStrategy: 'resume',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
  } as RuntimeBinding
}

function harness(
  options: {
    bindings?: RuntimeBinding[]
    sessions?: Map<string, RuntimeSessionHandle>
    runtimeError?: Error
    createError?: Error
    closeError?: Error
    nativeSubagentsError?: Error
  } = {},
) {
  const fake = createFakeCordisContext()
  const calls = {
    created: [] as { agentId: string; cwd: string }[],
    probed: [] as string[],
    closed: [] as string[],
    nativeSubagents: [] as { sessionId: string; enabled: boolean }[],
    configGet: [] as string[],
    configSet: [] as { sessionId: string; optionId: string; value: string }[],
    permission: [] as { sessionId: string; requestId: string; outcome: PermissionOutcome }[],
    cancelledChildren: [] as string[],
  }
  const agents = [
    {
      id: 'def-1',
      displayName: 'Agent One',
      runtimeId: 'acp',
      flavor: 'fixture',
      launch: { command: 'demo', args: ['private'], env: { TOKEN: 'private' } },
      runtimeOptions: { private: true },
    },
  ]
  const dsh = {
    liveAgents: () => new Map(),
    runtime: {
      listAgents: () => agents,
      probeAgent: async (id: AgentDefinitionId) => {
        calls.probed.push(String(id))
        if (options.runtimeError !== undefined) throw options.runtimeError
        return { ok: true }
      },
      getSession: (id: RuntimeSessionId) => options.sessions?.get(String(id)),
    },
    createSession: async (request: { agentId: AgentDefinitionId; cwd: string }) => {
      calls.created.push({ agentId: String(request.agentId), cwd: request.cwd })
      if (options.createError !== undefined) throw options.createError
      return { session: { id: `dsh-${calls.created.length}` }, agent: {}, runtime: {} }
    },
    closeSession: async (id: unknown) => {
      calls.closed.push(String(id))
      if (options.closeError !== undefined) throw options.closeError
    },
    getBinding: async (id: unknown) =>
      (options.bindings ?? []).find((entry) => String(entry.sessionId) === String(id)),
    listBindings: async () => options.bindings ?? [],
    cancelChildSession: async (id: unknown) => {
      calls.cancelledChildren.push(String(id))
      if (options.nativeSubagentsError !== undefined) throw options.nativeSubagentsError
    },
    setNativeSubagents: async (id: unknown, enabled: boolean) => {
      calls.nativeSubagents.push({ sessionId: String(id), enabled })
      if (options.nativeSubagentsError !== undefined) throw options.nativeSubagentsError
      return { enabled, exposure: enabled ? 'pending' : 'detached' }
    },
  }
  ;(fake.ctx as unknown as Record<string, unknown>).externalAgentDsh = dsh
  const service = new ExternalAgentRuntimeRemoteService(fake.ctx as unknown as Context)
  return { fake, service, calls, dsh }
}

async function expectRemoteError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
    expect.unreachable(`expected RemoteError ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(RemoteError)
    expect(remoteErrorOf(error)?.code).toBe(code)
  }
}

describe('ExternalAgentRuntimeRemoteService registration', () => {
  it('exposes every endpoint through the externalAgentRuntime namespace', () => {
    const { service } = harness()
    const methods = remoteMethods(service)
    expect(methods.map((marker) => marker.exportName ?? marker.method).sort()).toEqual([
      'acknowledgePromotion',
      'cancelChildSession',
      'closeSession',
      'configOptions',
      'createExternalSession',
      'createRuntime',
      'deleteRuntime',
      'detectKnownHarnesses',
      'discoverDraftModels',
      'discoverRuntimeModels',
      'getBinding',
      'listAgents',
      'listBindings',
      'listRuntimes',
      'probeAgent',
      'probeRuntime',
      'promoteSession',
      'respondToPermission',
      'setConfigOption',
      'setNativeSubagents',
      'setRuntimeEnabled',
      'updateRuntime',
    ])
    expect(service.typertRemote.namespace).toBe('externalAgentRuntime')
    expect(service.typertRemote.serviceKey).toBe('externalAgentRuntimeRemote')
  })
})

describe('ExternalAgentRuntimeRemoteService delegation', () => {
  it('listAgents returns only public picker metadata', () => {
    const { service } = harness()
    expect(service.listAgents({}, SIGNAL)).toEqual([
      { id: 'def-1', displayName: 'Agent One', runtimeId: 'acp', flavor: 'fixture' },
    ])
  })

  it('probeAgent brands the id and maps runtime failures', async () => {
    const { service, calls } = harness()
    await service.probeAgent({ agentId: 'def-1' }, SIGNAL)
    expect(calls.probed).toEqual(['def-1'])

    const failing = harness({ runtimeError: new RuntimeError('UNSUPPORTED', 'nope') })
    await expectRemoteError(
      failing.service.probeAgent({ agentId: 'x' }, SIGNAL),
      'external-agent/unsupported',
    )
    const invalid = harness({ runtimeError: new RuntimeError('INVALID_INPUT', 'bad id') })
    await expectRemoteError(invalid.service.probeAgent({ agentId: 'x' }, SIGNAL), 'gateway/bad-request')
    const missing = harness({ runtimeError: new RuntimeError('NOT_FOUND', 'gone') })
    await expectRemoteError(missing.service.probeAgent({ agentId: 'x' }, SIGNAL), 'external-agent/not-found')
    const weird = harness({ runtimeError: new Error('boom') })
    await expectRemoteError(weird.service.probeAgent({ agentId: 'x' }, SIGNAL), 'gateway/internal')
  })

  it('createExternalSession delegates and returns the shared session id', async () => {
    const { service, calls } = harness()
    const value = await service.createExternalSession({ agentId: 'def-1', cwd: '/work' }, SIGNAL)
    expect(value).toEqual({ sessionId: 'dsh-1' })
    expect(calls.created).toEqual([{ agentId: 'def-1', cwd: '/work' }])
  })

  it('createExternalSession maps runtime failures onto RemoteError', async () => {
    const failing = harness({ createError: new RuntimeError('UNSUPPORTED', 'agent disabled') })
    await expectRemoteError(
      failing.service.createExternalSession({ agentId: 'def-1', cwd: '/w' }, SIGNAL),
      'external-agent/unsupported',
    )
    const weird = harness({ createError: new RuntimeError('RUNTIME_FAILED', 'spawn died') })
    await expectRemoteError(
      weird.service.createExternalSession({ agentId: 'def-1', cwd: '/w' }, SIGNAL),
      'gateway/internal',
    )
  })

  it('getBinding returns the binding or a typed not-found', async () => {
    const { service } = harness({ bindings: [binding('s-1')] })
    await expect(service.getBinding({ sessionId: 's-1' }, SIGNAL)).resolves.toMatchObject({
      sessionId: 's-1',
    })
    await expectRemoteError(service.getBinding({ sessionId: 's-x' }, SIGNAL), 'external-agent/not-found')
  })

  it('listBindings returns every persisted binding', async () => {
    const { service } = harness({ bindings: [binding('s-1'), binding('s-2')] })
    await expect(service.listBindings({}, SIGNAL)).resolves.toHaveLength(2)
  })

  it('configOptions requires a live runtime session', async () => {
    const { service } = harness()
    expect(() => service.configOptions({ sessionId: 'cold' }, SIGNAL)).toThrowError(RemoteError)

    const options: ConfigOption[] = [{ id: 'model', label: 'Model', kind: 'select', options: [] } as never]
    const calls_set: { id: string; value: string }[] = []
    const liveHandle = {
      configOptions: () => options,
      setConfigOption: async (id: string, value: string) => {
        calls_set.push({ id, value })
        return options
      },
      respondToPermission: () => {},
    }
    const withSession = harness({ sessions: new Map([['live-1', liveHandle as never]]) })
    expect(withSession.service.configOptions({ sessionId: 'live-1' }, SIGNAL)).toBe(options)
    await expect(
      withSession.service.setConfigOption({ sessionId: 'live-1', optionId: 'model', value: 'x' }, SIGNAL),
    ).resolves.toBe(options)
    expect(calls_set).toEqual([{ id: 'model', value: 'x' }])
    withSession.service.respondToPermission(
      { sessionId: 'live-1', requestId: 'req-1', outcome: { kind: 'selected', optionId: 'allow' } as never },
      SIGNAL,
    )
  })

  it('setConfigOption and respondToPermission map handle failures', async () => {
    const failing = {
      configOptions: () => [],
      setConfigOption: async () => {
        throw new RuntimeError('INVALID_STATE', 'config locked')
      },
      respondToPermission: () => {
        throw new RuntimeError('NOT_FOUND', 'request gone')
      },
    }
    const { service } = harness({ sessions: new Map([['live-1', failing as never]]) })
    // INVALID_STATE is outside the dedicated mapping: it collapses to internal.
    await expectRemoteError(
      service.setConfigOption({ sessionId: 'live-1', optionId: 'model', value: 'x' }, SIGNAL),
      'gateway/internal',
    )
    try {
      service.respondToPermission(
        { sessionId: 'live-1', requestId: 'req-1', outcome: { kind: 'cancelled' } },
        SIGNAL,
      )
      expect.unreachable('expected RemoteError')
    } catch (error) {
      expect(error).toBeInstanceOf(RemoteError)
      expect(remoteErrorOf(error)?.code).toBe('external-agent/not-found')
    }
  })

  it('closeSession delegates and maps failures', async () => {
    const { service, calls } = harness()
    await service.closeSession({ sessionId: 's-1' }, SIGNAL)
    expect(calls.closed).toEqual(['s-1'])

    const missing = harness({ closeError: new RuntimeError('NOT_FOUND', 'gone') })
    await expectRemoteError(
      missing.service.closeSession({ sessionId: 'x' }, SIGNAL),
      'external-agent/not-found',
    )
    const weird = harness({ closeError: new RuntimeError('TIMEOUT', 'hung') })
    await expectRemoteError(weird.service.closeSession({ sessionId: 'x' }, SIGNAL), 'gateway/internal')
  })
})

describe('ExternalAgentRuntimeRemoteService native runtime configuration', () => {
  interface NativeCalls {
    list: number
    detections: number
    create: unknown[]
    update: unknown[]
    deleted: unknown[]
    enabled: unknown[]
    probes: string[]
    discoveries: string[]
    drafts: unknown[]
    promoted: string[]
  }

  function nativeHarness(options: { error?: Error } = {}) {
    const calls: NativeCalls = {
      list: 0,
      detections: 0,
      create: [],
      update: [],
      deleted: [],
      enabled: [],
      probes: [],
      discoveries: [],
      drafts: [],
      promoted: [],
    }
    const view = {
      id: 'devin',
      displayName: 'Devin',
      command: 'devin',
      args: ['acp'],
      envKeys: ['TOKEN'],
      enabled: true,
      models: ['swe-2'],
      source: 'registry' as const,
      editable: true,
      revision: 1,
    }
    const guard = (): void => {
      if (options.error !== undefined) throw options.error
    }
    const native = {
      async listRuntimes() {
        calls.list += 1
        guard()
        return [view]
      },
      async detectKnownHarnesses() {
        calls.detections += 1
        guard()
        return [
          {
            id: 'devin',
            displayName: 'Devin',
            command: 'devin',
            args: ['acp'],
            path: '/usr/bin/devin',
            registered: false,
          },
        ]
      },
      async createRuntime(input: unknown) {
        calls.create.push(input)
        guard()
        return view
      },
      async updateRuntime(input: unknown, revision: number) {
        calls.update.push({ input, revision })
        guard()
        return view
      },
      async deleteRuntime(id: string, revision?: number) {
        calls.deleted.push({ id, revision })
        guard()
      },
      async setRuntimeEnabled(id: string, enabled: boolean) {
        calls.enabled.push({ id, enabled })
        guard()
        return { ...view, enabled }
      },
      async probeRuntime(id: string) {
        calls.probes.push(id)
        guard()
        return { definitionId: id, reachable: true, auth: 'unknown', problems: [] }
      },
      async discoverRuntimeModels(id: string) {
        calls.discoveries.push(id)
        guard()
        return { models: ['swe-2'], notes: [] }
      },
      async discoverDraftModels(input: unknown) {
        calls.drafts.push(input)
        guard()
        return { models: ['swe-2'], reasoning: { efforts: [{ id: 'high', name: 'High' }] }, notes: [] }
      },
      acknowledgePromotion(id: string, target: string) {
        expect([id, target]).toEqual(['native-1', 'external-1'])
      },
      async promoteSession(id: string) {
        calls.promoted.push(id)
        guard()
        return 'external-1'
      },
    }
    const fake = createFakeCordisContext()
    const dsh = {
      runtime: {},
      createSession: async () => ({}),
      closeSession: async () => {},
      getBinding: async () => undefined,
      listBindings: async () => [],
    }
    ;(fake.ctx as unknown as Record<string, unknown>).externalAgentDsh = dsh
    fake.ctx.provide('externalAgentNative', native)
    const service = new ExternalAgentRuntimeRemoteService(fake.ctx as unknown as Context)
    return { service, calls }
  }

  it('lists runtimes through the native service', async () => {
    const { service, calls } = nativeHarness()
    const views = await service.listRuntimes({}, SIGNAL)
    expect(calls.list).toBe(1)
    expect(views).toHaveLength(1)
    expect(views[0]?.envKeys).toEqual(['TOKEN'])
    expect(views[0]?.args).toEqual(['acp'])
  })

  it('delegates create/update/delete/enable/probe/discover/promote', async () => {
    const { service, calls } = nativeHarness()
    const detected = await service.detectKnownHarnesses({}, SIGNAL)
    await service.createRuntime({ id: 'devin', displayName: 'Devin', command: 'devin' }, SIGNAL)
    await service.updateRuntime({ id: 'devin', displayName: 'Devin 2', expectedRevision: 3 }, SIGNAL)
    await service.deleteRuntime({ id: 'devin', expectedRevision: 3 }, SIGNAL)
    await service.setRuntimeEnabled({ id: 'devin', enabled: false }, SIGNAL)
    await service.probeRuntime({ id: 'devin' }, SIGNAL)
    await service.discoverRuntimeModels({ id: 'devin' }, SIGNAL)
    const draft = await service.discoverDraftModels({ command: 'devin', args: ['acp'] }, SIGNAL)
    const promoted = await service.promoteSession({ sessionId: 'native-1' }, SIGNAL)

    await service.acknowledgePromotion({ sessionId: 'native-1', target: promoted.sessionId }, SIGNAL)
    expect(calls.detections).toBe(1)
    expect(detected).toEqual([
      {
        id: 'devin',
        displayName: 'Devin',
        command: 'devin',
        args: ['acp'],
        path: '/usr/bin/devin',
        registered: false,
      },
    ])
    expect(calls.create).toEqual([{ id: 'devin', displayName: 'Devin', command: 'devin' }])
    expect(calls.update).toEqual([{ input: { id: 'devin', displayName: 'Devin 2' }, revision: 3 }])
    expect(calls.deleted).toEqual([{ id: 'devin', revision: 3 }])
    expect(calls.enabled).toEqual([{ id: 'devin', enabled: false }])
    expect(calls.probes).toEqual(['devin'])
    expect(calls.discoveries).toEqual(['devin'])
    expect(calls.drafts).toEqual([{ command: 'devin', args: ['acp'] }])
    expect(draft.reasoning?.efforts).toEqual([{ id: 'high', name: 'High' }])
    expect(calls.promoted).toEqual(['native-1'])
    expect(promoted).toEqual({ sessionId: 'external-1' })
  })

  it('maps native-service failures onto RemoteError gateway/internal', async () => {
    const failing = nativeHarness({ error: new RuntimeError('CONFLICT', 'busy') })
    await expectRemoteError(failing.service.listRuntimes({}, SIGNAL), 'gateway/internal')
    await expectRemoteError(
      failing.service.createRuntime({ id: 'x', displayName: 'X', command: 'x' }, SIGNAL),
      'gateway/internal',
    )
    await expectRemoteError(failing.service.promoteSession({ sessionId: 's-1' }, SIGNAL), 'gateway/internal')
    await expectRemoteError(
      failing.service.discoverDraftModels({ command: 'devin' }, SIGNAL),
      'gateway/internal',
    )
  })

  it('refuses cleanly when the native service is not mounted', async () => {
    const fake = createFakeCordisContext()
    const dsh = {
      runtime: {},
      createSession: async () => ({}),
      closeSession: async () => {},
      getBinding: async () => undefined,
      listBindings: async () => [],
    }
    ;(fake.ctx as unknown as Record<string, unknown>).externalAgentDsh = dsh
    const service = new ExternalAgentRuntimeRemoteService(fake.ctx as unknown as Context)
    await expectRemoteError(service.listRuntimes({}, SIGNAL), 'gateway/internal')
  })
})

describe('setNativeSubagents (ADR-0015)', () => {
  it('delegates to the integration service with the branded session id', async () => {
    const { service, calls } = harness()
    const value = await service.setNativeSubagents({ sessionId: 's-1', enabled: true }, SIGNAL)
    expect(value).toEqual({ enabled: true, exposure: 'pending' })
    expect(calls.nativeSubagents).toEqual([{ sessionId: 's-1', enabled: true }])
    const off = await service.setNativeSubagents({ sessionId: 's-1', enabled: false }, SIGNAL)
    expect(off).toEqual({ enabled: false, exposure: 'detached' })
  })

  it('maps refusals onto RemoteError', async () => {
    const busy = harness({ nativeSubagentsError: new RuntimeError('INVALID_STATE', 'session is busy') })
    await expectRemoteError(
      busy.service.setNativeSubagents({ sessionId: 's-1', enabled: true }, SIGNAL),
      'gateway/internal',
    )
    const unsupported = harness({ nativeSubagentsError: new RuntimeError('UNSUPPORTED', 'cannot resume') })
    await expectRemoteError(
      unsupported.service.setNativeSubagents({ sessionId: 's-1', enabled: true }, SIGNAL),
      'external-agent/unsupported',
    )
    const missing = harness({ nativeSubagentsError: new RuntimeError('NOT_FOUND', 'no live session') })
    await expectRemoteError(
      missing.service.setNativeSubagents({ sessionId: 's-1', enabled: true }, SIGNAL),
      'external-agent/not-found',
    )
  })
})

describe('cancelChildSession (ADR-0016)', () => {
  it('delegates to the integration service with the branded child session id', async () => {
    const { service, calls } = harness()
    await service.cancelChildSession({ sessionId: 'harness-child-abc' }, SIGNAL)
    expect(calls.cancelledChildren).toEqual(['harness-child-abc'])
  })

  it('maps refusals onto RemoteError', async () => {
    const missing = harness({ nativeSubagentsError: new RuntimeError('NOT_FOUND', 'no live child') })
    await expectRemoteError(
      missing.service.cancelChildSession({ sessionId: 'harness-child-x' }, SIGNAL),
      'external-agent/not-found',
    )
    const unsupported = harness({
      nativeSubagentsError: new RuntimeError('UNSUPPORTED', 'child is not cancellable'),
    })
    await expectRemoteError(
      unsupported.service.cancelChildSession({ sessionId: 'harness-child-x' }, SIGNAL),
      'external-agent/unsupported',
    )
  })
})
