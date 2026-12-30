/**
 * Unit tests for `DshIntegrationService`: startup wiring (inbox projection,
 * creation veto, eager lazy re-registration of active dsh bindings), the
 * create/resume/getBinding/closeSession delegates, per-binding failure
 * isolation, and ordered teardown.
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { brandId, RuntimeError } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  ExternalAgentRuntimeApi,
  RuntimeBinding,
  RuntimeSessionId,
} from '@dsh-ear/contracts'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  createFakeCordisContext,
  createFakeLifecycleEnv,
  createFakeSessionData,
  flush,
  inboxStateOfSession,
  textMessage,
  turnEndedEnvelope,
} from '../support/fakes.ts'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { harnessChildDshId } from '../../src/subagents/harness-children.ts'
import { DshIntegrationService } from '../../src/service.ts'

const appendState = vi.hoisted(() => ({
  original: undefined as unknown as typeof import('@deepseek-ai/dsh-session-store').appendPluginRecord,
}))

vi.mock('@deepseek-ai/dsh-session-store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@deepseek-ai/dsh-session-store')>()
  appendState.original = original.appendPluginRecord
  return { ...original, appendPluginRecord: vi.fn(original.appendPluginRecord) }
})

beforeEach(() => {
  appendMock.mockImplementation(appendState.original)
})

const appendMock = vi.mocked(appendPluginRecord)

/** Arm a one-shot failure for the next delegation access record write. */
function failNextAccessWrite(): void {
  appendMock.mockImplementation(((...args: unknown[]) => {
    const [type, data] = [args[1], args[2]] as [string, { kind?: string }]
    if (type === 'plugin:dsh-ear/delegation' && data?.kind === 'access') {
      throw new Error('log full')
    }
    return (appendState.original as (...inner: unknown[]) => unknown)(...args)
  }) as never)
}
import { inboxProjectionDefinition } from '../../src/agent/inbox.ts'
import { externalAgentRuntimeProjectionDefinition } from '../../src/projection/external-runtime.ts'
import type { OpenedBindingStore } from '../../src/persistence/binding-store.ts'

function binding(
  sessionId: string,
  options: { host?: string; status?: RuntimeBinding['status'] } = {},
): RuntimeBinding {
  return {
    sessionId: brandId<RuntimeSessionId>(sessionId),
    runtimeId: brandId('acp'),
    agentDefinitionId: brandId<AgentDefinitionId>('def-1'),
    cwd: '/work',
    resumeStrategy: 'resume',
    ...(options.host === undefined ? {} : { host: { kind: options.host, ref: sessionId } }),
    status: options.status ?? 'active',
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
  } as RuntimeBinding
}

function harness(options: { bindings?: RuntimeBinding[]; ownStore?: boolean } = {}) {
  const env = createFakeLifecycleEnv()
  const host = createFakeCordisContext()
  // The service resolves host services as context properties; provide them
  // so both the property read and the service registry see the same fakes.
  host.ctx.provide('sessions', env.sessions)
  host.ctx.provide('agents', env.agents)
  host.ctx.provide('sessionPersistence', env.persistence)
  host.ctx.provide('sessionData', env.sessionData)
  host.ctx.provide('sessionProjections', {
    registered: [] as unknown[],
    handles: [] as { dispose(): Promise<void> }[],
    async register(definition: unknown) {
      this.registered.push(definition)
      const handle = {
        stateOf: (session: unknown) => inboxStateOfSession(session),
        // The real 'inbox' projection state is exactly what the session's
        // appended `agent/inbox/spliced` events fold to.
        readerFor: (session: unknown) => () => inboxStateOfSession(session),
        async dispose() {},
      }
      this.handles.push(handle)
      return handle
    },
  })
  for (const record of options.bindings ?? []) {
    env.bindings.records.set(String(record.sessionId), record)
  }
  const opened: OpenedBindingStore = {
    store: env.bindings.store,
    close: () => env.bindings.close(),
  }
  let domainClosed = 0
  if (options.ownStore === true) {
    // No shared store: the service must open (and own) the domain itself.
    // The fake domain table reads the same record map the runtime fake
    // writes, mirroring the production single-store sharing.
    const records = env.bindings.records
    const domain = {
      name: 'fake-domain',
      table: () => ({
        get: (key: string) => records.get(key),
        entries: () => records.entries(),
        put: async (key: string, value: RuntimeBinding) => {
          records.set(key, value)
        },
      }),
      close: async () => {
        domainClosed += 1
      },
    }
    host.ctx.provide('storageDomain', { open: async () => domain })
  }
  const service = new DshIntegrationService(host.ctx, {
    runtime: env.runtime.api as unknown as ExternalAgentRuntimeApi,
    ...(options.ownStore === true ? {} : { bindings: opened }),
  })
  return { env, host, service, opened, domainClosed: () => domainClosed }
}

describe('DshIntegrationService startup', () => {
  it('drops only closed DSH reuse hints and restores the controller on disposal', async () => {
    const { host } = harness({
      bindings: [
        binding('closed', { host: 'dsh', status: 'closed' }),
        binding('other', { host: 'cli', status: 'closed' }),
        binding('live', { host: 'dsh' }),
      ],
    })
    await flush(8)
    const create = async (request: { sessionId?: string; workspaceId: string }) => request
    const controller = { create }
    host.ctx.provide('sessionController', controller)
    const child = host.plugins.find(
      ({ plugin }) => (plugin as { name?: string }).name === 'dsh-ear/blank-reuse',
    )
    const { apply } = child!.plugin as { apply(ctx: typeof host.ctx): void }
    apply(host.ctx)
    await flush(2)
    const base = { workspaceId: 'w', cwd: '/work', agentPreset: 'minimal' }
    const closed = Object.freeze({ ...base, sessionId: 'closed' })
    expect(await controller.create(closed)).toEqual(base)
    for (const request of [
      base,
      ...['other', 'live', 'native'].map((sessionId) => ({ ...base, sessionId })),
    ]) {
      expect(await controller.create(request)).toBe(request)
    }
    await host.effects.at(-1)?.()
    expect(controller.create).toBe(create)
  })

  it('registers the inbox projection, installs the veto and re-registers active dsh bindings', async () => {
    const { env, host, service } = harness({
      bindings: [
        binding('external-a', { host: 'dsh' }),
        binding('external-b', { host: 'dsh' }),
        binding('external-closed', { host: 'dsh', status: 'closed' }),
        binding('external-other', { host: 'cli' }),
      ],
    })
    await flush(8)

    const projections = (host.ctx as unknown as { sessionProjections: { registered: unknown[] } })
      .sessionProjections
    expect(projections.registered).toHaveLength(2)
    expect(projections.registered[0]).toBe(inboxProjectionDefinition)
    expect(projections.registered[1]).toBe(externalAgentRuntimeProjectionDefinition)
    expect(host.listeners.get('agent/created')).toHaveLength(1)
    const persistenceTeardown = host.plugins.find(
      ({ plugin }) => (plugin as { name?: string }).name === 'dsh-ear/session-persistence-teardown',
    )
    expect(persistenceTeardown).toBeDefined()
    expect((persistenceTeardown!.plugin as { inject?: string[] }).inject).toEqual(['sessionPersistence'])

    // Only the two active dsh-hosted bindings resume — lazily, through the
    // runtime resume path with attach:'lazy'.
    expect(env.runtime.resumed).toHaveLength(2)
    expect(env.runtime.resumed.map((call) => String(call.id)).sort()).toEqual(['external-a', 'external-b'])
    for (const call of env.runtime.resumed) {
      expect(call.options).toEqual({ attach: 'lazy' })
    }
    expect(env.agents.announced).toHaveLength(2)
    expect(env.agents.announced.every((entry) => entry.source === 'resume')).toBe(true)
    expect(service.liveAgents().size).toBe(2)
  })

  it('isolates a failing binding: others still register and the failure is logged', async () => {
    const { env, host, service } = harness({
      bindings: [binding('external-bad', { host: 'dsh' }), binding('external-good', { host: 'dsh' })],
    })
    const originalOpen = env.sessionData.open.bind(env.sessionData)
    env.sessionData.open = async (id: unknown, access: unknown) => {
      if (String(id) === 'external-bad') throw new Error('persistence gone')
      return originalOpen(id, access)
    }
    await flush(8)

    expect(service.liveAgents().size).toBe(1)
    expect(service.liveAgents().has(SessionId('external-good'))).toBe(true)
    const warnings = host.logger.calls.filter((call) => call.level === 'warn')
    expect(warnings.some((call) => call.message.includes('external-bad'))).toBe(true)
  })

  it('rejects service calls before the startup effect settles', async () => {
    const { service } = harness()
    // start() suspends on the projection registration; before it completes
    // the service is not started.
    await expect(
      service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/w' }),
    ).rejects.toThrow(/not started/)
    await flush(8)
  })

  it('opens and owns the binding store when the composition root provides none', async () => {
    const { env, host, service, domainClosed } = harness({ ownStore: true })
    await flush(8)
    await expect(service.listBindings()).resolves.toEqual([])
    // The service still drives sessions through the shared runtime api.
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
    })
    expect(env.runtime.created).toHaveLength(1)
    expect(service.liveAgents().has(live.session.id)).toBe(true)
    const cleanup = host.effects.at(-1)
    await cleanup?.()
    // Own store: teardown closes the domain it opened (unlike a provided one).
    expect(domainClosed()).toBe(1)
    expect(env.bindings.closed).toBe(0)
  })
})

describe('DshIntegrationService delegates', () => {
  it('exposes the composed runtime api', async () => {
    const { env, service } = harness()
    await flush(8)
    expect(service.runtime).toBe(env.runtime.api)
  })

  it('createSession publishes the agent and tracks it live', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
    })
    expect(String(live.session.id)).toMatch(/^external-/)
    expect(env.runtime.created).toHaveLength(1)
    expect(service.liveAgents().has(live.session.id)).toBe(true)
    expect(service.liveAgents().get(live.session.id)).toBe(live)
  })

  it('resumeSession returns the live agent when already registered', async () => {
    const { env, service } = harness({ bindings: [binding('external-r', { host: 'dsh' })] })
    await flush(8)
    const resumed = await service.resumeSession(SessionId('external-r'))
    const again = await service.resumeSession(SessionId('external-r'))
    expect(again).toBe(resumed)
    // Only the startup pass resumed it — the explicit call hit the cache.
    expect(env.runtime.resumed).toHaveLength(1)
  })

  it('resumeSession resumes a binding the startup pass skipped', async () => {
    // A `cli`-hosted binding is not re-registered eagerly, so the first
    // explicit resume goes through the full lazy transaction.
    const { env, service } = harness({ bindings: [binding('external-cli', { host: 'cli' })] })
    await flush(8)
    expect(env.runtime.resumed).toHaveLength(0)
    const [live, concurrent] = await Promise.all([
      service.resumeSession(SessionId('external-cli')),
      service.resumeSession(SessionId('external-cli')),
    ])
    expect(concurrent).toBe(live)
    expect(String(live.session.id)).toBe('external-cli')
    expect(service.liveAgents().get(SessionId('external-cli'))).toBe(live)
    expect(env.runtime.resumed).toEqual([{ id: 'external-cli', options: { attach: 'lazy' } }])
  })

  it('getBinding and listBindings read the shared store', async () => {
    const { service } = harness({ bindings: [binding('external-q', { host: 'dsh' })] })
    await flush(8)
    const one = await service.getBinding(SessionId('external-q'))
    expect(one?.sessionId).toBe('external-q')
    expect(await service.getBinding(SessionId('external-none'))).toBeUndefined()
    expect(await service.listBindings()).toHaveLength(1)
  })

  it('closeSession closes the runtime handle and disposes the live agent', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
    })
    await service.closeSession(live.session.id)
    expect(env.runtimeHandle.closed).toBe(1)
    expect(env.runtimeHandle.detached).toBe(1)
    expect(service.liveAgents().has(live.session.id)).toBe(false)
  })

  it('closeSession on a cold active binding resumes lazily and closes the handle', async () => {
    // No `host` link: the startup pass does not re-register it, so the agent
    // stays cold and the runtime holds no session for it either.
    const { env, service } = harness({ bindings: [binding('external-cold')] })
    await flush(8)
    await service.closeSession(SessionId('external-cold'))
    // Lazy resume: no connection is opened (the fake handle never attaches);
    // the handle close persists binding → closed, mirroring core.
    expect(env.runtime.resumed).toEqual([{ id: 'external-cold', options: { attach: 'lazy' } }])
    expect(env.runtime.resumedHandles.at(-1)?.closed).toBe(1)
    expect(env.bindings.records.get('external-cold')?.status).toBe('closed')
  })

  it('closeSession on a runtime-held session without a live agent closes the handle', async () => {
    const { env, service } = harness()
    await flush(8)
    env.runtime.api.getSession = () => env.runtimeHandle
    await service.closeSession(SessionId('external-orphan'))
    expect(env.runtimeHandle.closed).toBe(1)
    expect(env.runtime.resumed).toHaveLength(0)
  })

  it('closeSession rejects unknown ids with NOT_FOUND', async () => {
    const { service } = harness()
    await flush(8)
    await expect(service.closeSession(SessionId('external-none'))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('closeSession on an already-closed binding is a no-op', async () => {
    const { env, service } = harness({ bindings: [binding('external-done', { status: 'closed' })] })
    await flush(8)
    await service.closeSession(SessionId('external-done'))
    expect(env.runtime.resumed).toHaveLength(0)
    expect(env.runtimeHandle.closed).toBe(0)
  })

  it('closeSession marks an unrecoverable binding closed without resuming', async () => {
    const { env, service } = harness({
      bindings: [binding('external-dead', { status: 'unrecoverable' })],
    })
    await flush(8)
    await service.closeSession(SessionId('external-dead'))
    // resumeSession would throw RESUME_UNAVAILABLE; the direct store write
    // still lands the explicit close.
    expect(env.runtime.resumed).toHaveLength(0)
    expect(env.bindings.records.get('external-dead')?.status).toBe('closed')
  })

  it('closeSession falls back to a direct binding close when lazy resume is impossible', async () => {
    const { env, service } = harness({ bindings: [binding('external-nodef')] })
    await flush(8)
    env.runtime.api.resumeSession = async () => {
      throw new RuntimeError('NOT_FOUND', 'agent definition no longer exists')
    }
    await service.closeSession(SessionId('external-nodef'))
    expect(env.bindings.records.get('external-nodef')?.status).toBe('closed')
  })

  it('closeSession rethrows resume failures that are not recoverable-close codes', async () => {
    const { env, service } = harness({ bindings: [binding('external-boom')] })
    await flush(8)
    env.runtime.api.resumeSession = async () => {
      throw new RuntimeError('CONFLICT', 'binding store wedged')
    }
    await expect(service.closeSession(SessionId('external-boom'))).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    // The binding stays active — the failure was not a missing-resource case.
    expect(env.bindings.records.get('external-boom')?.status).toBe('active')
  })
})

describe('DshIntegrationService workspace attach', () => {
  function workspaceRegistry(
    host: ReturnType<typeof createFakeCordisContext>,
    resolve: (path: string) => Promise<{ attachSession(id: unknown): Promise<void> } | undefined>,
  ) {
    const resolved: string[] = []
    host.ctx.provide('workspaceRegistry', {
      resolveByPath: async (path: string) => {
        resolved.push(path)
        return resolve(path)
      },
    })
    return { resolved }
  }

  it('attaches a created session to the workspace owning its cwd', async () => {
    const { host, service } = harness()
    await flush(8)
    const attached: string[] = []
    const { resolved } = workspaceRegistry(host, async (path) =>
      path === '/work'
        ? {
            attachSession: async (id: unknown) => {
              attached.push(String(id))
            },
          }
        : undefined,
    )
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
    })
    expect(resolved).toEqual(['/work'])
    expect(attached).toEqual([String(live.session.id)])
    expect(service.liveAgents().has(live.session.id)).toBe(true)
  })

  it('leaves a resumed session ungrouped when no workspace owns the cwd', async () => {
    const { env, host, service } = harness({ bindings: [binding('external-nowhere', { host: 'dsh' })] })
    const { resolved } = workspaceRegistry(host, async () => undefined)
    env.sessionData.nextData = createFakeSessionData({
      id: 'external-nowhere',
      header: { cwd: '/nowhere' },
    })
    await flush(8)
    expect(resolved).toEqual(['/nowhere'])
    expect(service.liveAgents().has(SessionId('external-nowhere'))).toBe(true)
  })

  it('skips resolution entirely when no workspace registry is mounted', async () => {
    const { service } = harness()
    await flush(8)
    // Every other delegate test runs without the service; creation must not care.
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
    })
    expect(service.liveAgents().has(live.session.id)).toBe(true)
  })

  it('warns and still publishes when the workspace attach fails', async () => {
    const { env, host, service } = harness({ bindings: [binding('external-attach-fail', { host: 'dsh' })] })
    workspaceRegistry(host, async () => ({
      attachSession: async () => {
        throw new Error('attach boom')
      },
    }))
    env.sessionData.nextData = createFakeSessionData({
      id: 'external-attach-fail',
      header: { cwd: '/work' },
    })
    await flush(8)
    expect(service.liveAgents().has(SessionId('external-attach-fail'))).toBe(true)
    const warnings = host.logger.calls.filter((call) => call.level === 'warn')
    expect(warnings.some((call) => call.message.includes('workspace attach failed'))).toBe(true)
  })

  it('re-runs the attach on resume so pre-existing sessions heal', async () => {
    const { env, host, service } = harness({ bindings: [binding('external-ws', { host: 'dsh' })] })
    const attached: string[] = []
    workspaceRegistry(host, async () => ({
      attachSession: async (id: unknown) => {
        attached.push(String(id))
      },
    }))
    // The persisted header carries the cwd the session was created with.
    env.sessionData.nextData = createFakeSessionData({
      id: 'external-ws',
      header: { cwd: '/work' },
    })
    await flush(8)
    expect(attached).toEqual(['external-ws'])
    expect(service.liveAgents().has(SessionId('external-ws'))).toBe(true)
  })

  it('attaches on resume even while the persisted session is still blank', async () => {
    const { env, host, service } = harness({ bindings: [binding('external-blank-ws', { host: 'dsh' })] })
    const attached: string[] = []
    const { resolved } = workspaceRegistry(host, async () => ({
      attachSession: async (id: unknown) => {
        attached.push(String(id))
      },
    }))
    env.sessionData.nextData = createFakeSessionData({
      id: 'external-blank-ws',
      header: { cwd: '/work' },
    })
    await flush(8)
    expect(resolved).toEqual(['/work'])
    expect(attached).toEqual(['external-blank-ws'])
    expect(service.liveAgents().has(SessionId('external-blank-ws'))).toBe(true)
  })
})

describe('DshIntegrationService teardown', () => {
  it('the persistence-dependent child joins the same idempotent live-agent shutdown', async () => {
    const { env, host, service } = harness()
    await flush(8)
    await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
    })
    expect(service.liveAgents().size).toBe(1)
    const mainCleanup = host.effects.at(-1)
    const persistenceTeardown = host.plugins.find(
      ({ plugin }) => (plugin as { name?: string }).name === 'dsh-ear/session-persistence-teardown',
    )
    expect(persistenceTeardown).toBeDefined()

    // The fake context records nested plugins rather than mounting them;
    // applying this one is exactly what cordis does when sessionPersistence exists.
    const apply = (persistenceTeardown!.plugin as { apply(pluginCtx: typeof host.ctx): void }).apply
    apply(host.ctx)
    await flush(2)
    const persistenceCleanup = host.effects.at(-1)
    expect(persistenceCleanup).toBeDefined()
    expect(persistenceCleanup).not.toBe(mainCleanup)

    await persistenceCleanup?.()
    expect(service.liveAgents().size).toBe(0)
    expect(env.runtimeHandle.detached).toBe(1)

    // The service teardown entered later joins the same shutdown instead of
    // disposing the agent a second time.
    await mainCleanup?.()
    expect(env.runtimeHandle.detached).toBe(1)
  })

  it('disposes live agents, the veto, the projection and leaves a provided store open', async () => {
    const { env, host, service } = harness({ bindings: [binding('external-t', { host: 'dsh' })] })
    await flush(8)
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
    })
    expect(service.liveAgents().size).toBe(2) // resumed + created

    const cleanup = host.effects.at(-1)
    expect(cleanup).toBeDefined()
    await cleanup?.()

    const detached =
      env.runtimeHandle.detached +
      env.runtime.resumedHandles.reduce((total, handle) => total + handle.detached, 0)
    expect(detached).toBe(2)
    expect(host.listeners.get('agent/created') ?? []).toHaveLength(0)
    // The store was provided by the composition root: the service must not
    // close what it does not own.
    expect(env.bindings.closed).toBe(0)
    void live
  })

  it('logs and continues teardown when a live agent fails to dispose', async () => {
    const { host, service } = harness()
    await flush(8)
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
    })
    const entry = service.liveAgents().get(live.session.id)
    expect(entry).toBeDefined()
    entry!.dispose = async () => {
      throw new Error('dispose boom')
    }
    const cleanup = host.effects.at(-1)
    await cleanup?.()
    const warnings = host.logger.calls.filter((call) => call.level === 'warn')
    expect(warnings.some((call) => call.message.includes('dispose failed'))).toBe(true)
    // Teardown still ran to completion: projections disposed, veto removed.
    expect(host.listeners.get('agent/created') ?? []).toHaveLength(0)
  })
})

function deferred<T = void>(): {
  promise: Promise<T>
  resolve(value: T | PromiseLike<T>): void
  reject(error: unknown): void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('DshIntegrationService concurrency', () => {
  it('dispose during an in-flight create disposes the agent instead of leaking it', async () => {
    const { env, host, service } = harness()
    await flush(8)
    const entered = deferred()
    const gate = deferred()
    const originalCreate = env.runtime.api.createSession as (request: unknown) => Promise<unknown>
    env.runtime.api.createSession = async (request: unknown) => {
      entered.resolve()
      await gate.promise
      return originalCreate(request)
    }
    const createPromise = service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId: SessionId('external-dc'),
    })
    await entered.promise
    const cleanup = host.effects.at(-1)
    expect(cleanup).toBeDefined()
    const teardownPromise = Promise.resolve(cleanup?.())
    gate.resolve()
    await expect(createPromise).rejects.toThrow(/not started/)
    await teardownPromise
    expect(service.liveAgents().size).toBe(0)
    // The agent was disposed: runtime detached (not closed — the binding
    // stays active for a later resume), Session data released.
    expect(env.runtimeHandle.detached).toBe(1)
    expect(env.runtimeHandle.closed).toBe(0)
    expect(env.sessionData.data.every((handle) => handle.closed >= 1)).toBe(true)
    expect(env.bindings.records.get('external-dc')?.status).toBe('active')
  })

  it('dispose during an in-flight resume rejects the call and disposes the agent', async () => {
    const { env, host, service } = harness({ bindings: [binding('external-dr')] })
    await flush(8)
    const entered = deferred()
    const gate = deferred()
    const originalResume = env.runtime.api.resumeSession as (
      id: unknown,
      options: unknown,
    ) => Promise<unknown>
    env.runtime.api.resumeSession = async (id: unknown, options: unknown) => {
      entered.resolve()
      await gate.promise
      return originalResume(id, options)
    }
    const resumePromise = service.resumeSession(SessionId('external-dr'))
    await entered.promise
    const cleanup = host.effects.at(-1)
    expect(cleanup).toBeDefined()
    const teardownPromise = Promise.resolve(cleanup?.())
    gate.resolve()
    await expect(resumePromise).rejects.toThrow(/not started/)
    await teardownPromise
    expect(service.liveAgents().size).toBe(0)
    const handle = env.runtime.resumedHandles[0]
    expect(handle?.detached).toBe(1)
    expect(handle?.closed).toBe(0)
    expect(env.sessionData.data.every((entry) => entry.closed >= 1)).toBe(true)
    expect(env.bindings.records.get('external-dr')?.status).toBe('active')
  })

  it('closeSession waits for an in-flight create, then closes it', async () => {
    const { env, service } = harness()
    await flush(8)
    const entered = deferred()
    const gate = deferred()
    const originalCreate = env.runtime.api.createSession as (request: unknown) => Promise<unknown>
    env.runtime.api.createSession = async (request: unknown) => {
      entered.resolve()
      await gate.promise
      return originalCreate(request)
    }
    const createPromise = service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId: SessionId('external-cc'),
    })
    await entered.promise
    const closePromise = service.closeSession(SessionId('external-cc'))
    gate.resolve()
    const live = await createPromise
    await closePromise
    expect(service.liveAgents().has(live.session.id)).toBe(false)
    expect(env.runtimeHandle.closed).toBe(1)
    expect(env.runtimeHandle.detached).toBe(1)
    expect(env.bindings.records.get('external-cc')?.status).toBe('closed')
  })

  it('closeSession during an in-flight resume waits, then closes it', async () => {
    const { env, service } = harness({ bindings: [binding('external-cr')] })
    await flush(8)
    const entered = deferred()
    const gate = deferred()
    const originalResume = env.runtime.api.resumeSession as (
      id: unknown,
      options: unknown,
    ) => Promise<unknown>
    env.runtime.api.resumeSession = async (id: unknown, options: unknown) => {
      entered.resolve()
      await gate.promise
      return originalResume(id, options)
    }
    const resumePromise = service.resumeSession(SessionId('external-cr'))
    await entered.promise
    const closePromise = service.closeSession(SessionId('external-cr'))
    gate.resolve()
    const live = await resumePromise
    await closePromise
    expect(service.liveAgents().has(live.session.id)).toBe(false)
    const handle = env.runtime.resumedHandles[0]
    expect(handle?.closed).toBe(1)
    expect(handle?.detached).toBe(1)
    expect(env.bindings.records.get('external-cr')?.status).toBe('closed')
  })

  it('concurrent closeSession calls dispose the agent exactly once', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId: SessionId('external-cx'),
    })
    await Promise.all([service.closeSession(live.session.id), service.closeSession(live.session.id)])
    expect(service.liveAgents().has(live.session.id)).toBe(false)
    // The fake counts close() invocations; the real runtime close is
    // idempotent. Agent dispose is memoized, so detach runs exactly once.
    expect(env.runtimeHandle.closed).toBeGreaterThanOrEqual(1)
    expect(env.runtimeHandle.detached).toBe(1)
    expect(env.bindings.records.get('external-cx')?.status).toBe('closed')
  })

  it('resumeSession after closeSession fails closed', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId: SessionId('external-rcx'),
    })
    await service.closeSession(live.session.id)
    await expect(service.resumeSession(live.session.id)).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    // The fake mirrors core: a closed binding rejects before any handle or
    // resume call exists.
    expect(env.runtime.resumed).toHaveLength(0)
    expect(service.liveAgents().size).toBe(0)
  })

  it('a failed create rolls back the agent, Session data, runtime session and binding', async () => {
    const { env, service } = harness()
    await flush(8)
    const originalAnnounce = env.agents.announce
    env.agents.announce = async () => {
      throw new Error('announce boom')
    }
    await expect(
      service.createSession({
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
        sessionId: SessionId('external-rb'),
      }),
    ).rejects.toThrow('announce boom')
    expect(service.liveAgents().size).toBe(0)
    expect(env.agents.announced).toHaveLength(0)
    // createExternalSession's catch closes the runtime session; the fake
    // handle persists the binding closed through onClose like core does.
    expect(env.runtimeHandle.closed).toBe(1)
    expect(env.runtimeHandle.detached).toBe(1)
    expect(env.sessionData.data.every((handle) => handle.closed >= 1)).toBe(true)
    expect(env.bindings.records.get('external-rb')?.status).toBe('closed')
    // The service is not wedged: a later create succeeds once announce works.
    env.agents.announce = originalAnnounce
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId: SessionId('external-after'),
    })
    expect(service.liveAgents().has(live.session.id)).toBe(true)
  })
})
describe('DshIntegrationService handoff', () => {
  function workdir(): string {
    return mkdtempSync(join(tmpdir(), 'ear-handoff-'))
  }

  it('hands off through the live external agent after a picker selection', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: workdir(),
    })
    live.agent.model.select({ provider: 'deepseek-official', model: 'deepseek-flash' })
    await flush(8)
    expect(env.agents.created).toHaveLength(1)
    expect(env.agents.created[0]).toMatchObject({
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
  })

  it('never writes the deployment default during a handoff', async () => {
    // The default-model guard lives on the native integration service, so the
    // handoff itself must not touch the default at all — no restore timers,
    // no writes, whatever the current default is.
    const { host, service } = harness()
    await flush(8)
    const state = {
      current: { provider: 'fixture-native2', model: 'fast' },
      saves: [] as unknown[],
    }
    host.ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ ...state.current }),
      async saveSelection(next: { provider: string; model: string }) {
        state.saves.push(next)
      },
    })
    host.ctx.provide('externalAgentNative', {
      isRoutedProvider: () => true,
    } as never)
    vi.useFakeTimers()
    try {
      await service.handoff({ provider: 'fixture-native2', model: 'fast' }, workdir())
      await vi.advanceTimersByTimeAsync(1_000)
      expect(state.saves).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens a native session for a provider the runtime does not route', async () => {
    const { env, host, service } = harness()
    await flush(8)
    const cwd = workdir()
    const target = await service.handoff({ provider: 'deepseek-official', model: 'deepseek-flash' }, cwd)
    expect(target).toBe('session-handoff')
    expect(env.agents.created).toHaveLength(1)
    expect(env.agents.created[0]).toMatchObject({
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      meta: { cwd },
    })
    expect(env.agents.appended.at(-1)?.[0]).toEqual([
      'model/selection',
      { provider: 'deepseek-official', model: 'deepseek-flash' },
    ])
    expect(host.logger.calls.filter((call) => call.level === 'warn')).toHaveLength(0)
  })

  it('carries the reasoning effort into the opened native session', async () => {
    const { env, service } = harness()
    await flush(8)
    await service.handoff(
      { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' as never },
      workdir(),
    )
    expect(env.agents.created[0]).toMatchObject({
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
    })
  })

  it('refuses a handoff without a working directory and before startup', async () => {
    const { service } = harness()
    await expect(
      service.handoff({ provider: 'deepseek-official', model: 'deepseek-flash' }, undefined),
    ).rejects.toThrow(/not started/)
    await flush(8)
    await expect(
      service.handoff({ provider: 'deepseek-official', model: 'deepseek-flash' }, undefined),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      service.handoff({ provider: 'deepseek-official', model: 'deepseek-flash' }, ''),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('opens another harness session for a routed provider', async () => {
    const { env, host, service } = harness()
    await flush(8)
    host.ctx.provide('externalAgentNative', {
      isRoutedProvider: (id: string) => id === 'fixture-native2',
    } as never)
    const target = await service.handoff({ provider: 'fixture-native2', model: 'fast' }, workdir())
    expect(target).toMatch(/^external-/)
    expect(env.runtime.created).toHaveLength(1)
  })

  it('propagates another-harness creation failures', async () => {
    const { env, host, service } = harness()
    await flush(8)
    host.ctx.provide('externalAgentNative', {
      isRoutedProvider: () => true,
    } as never)
    env.runtime.api.createSession = async () => {
      throw new Error('spawn refused')
    }
    await expect(service.handoff({ provider: 'fixture-native2', model: 'fast' }, workdir())).rejects.toThrow(
      'spawn refused',
    )
  })
})

describe('DshIntegrationService.setNativeSubagents (ADR-0015 decision 3)', () => {
  /** Append a minimal completed-turn marker to the live session log. */
  function completeOneTurn(session: {
    append(inputs: readonly (readonly [string, unknown, ...unknown[]])[]): unknown
  }) {
    session.append([['turn/end', { turn: 1, reason: { kind: 'completed' } }]])
  }

  it('enable attaches+grants the tools, writes the access record and detaches the runtime', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    completeOneTurn(live.session)
    const result = await service.setNativeSubagents(live.session.id, true)
    expect(result.enabled).toBe(true)
    const tools = (env.runtime.api as { tools: { state: { attaches: unknown[]; grants: unknown[] } } }).tools
      .state
    expect(tools.attaches).toHaveLength(3)
    expect(tools.grants).toHaveLength(3)
    expect(env.runtimeHandle.detached).toBe(1)
    // The access record is durable in the session's own log.
    const records = live.session
      .ownEvents()
      .map((event) => event as { type: string; data?: { kind?: string; enabled?: boolean } })
      .filter((event) => event.type === 'plugin:dsh-ear/delegation')
    expect(records.map((event) => event.data?.kind)).toEqual(['access'])
    expect(records[0]?.data?.enabled).toBe(true)
  })

  it('retains delegation across detach but releases the ledger and grants on final close', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    completeOneTurn(live.session)
    await service.setNativeSubagents(live.session.id, true)
    expect(service.subagentDelegation?.peekLedger(live.session.id)?.enabled).toBe(true)
    await service.closeSession(live.session.id)
    expect(service.subagentDelegation?.peekLedger(live.session.id)).toBeUndefined()
    expect(env.runtime.api.tools.state.revoked).toHaveLength(3)
  })

  it('releases provisional delegation grants if creation fails after tool preparation', async () => {
    const { env, host, service } = harness()
    await flush(8)
    host.ctx.provide('externalAgentNative', { nativeSubagentsEnabled: async () => true })
    const create = env.runtime.api.createSession
    env.runtime.api.createSession = async (request) => {
      await create(request)
      throw new Error('attachment failed')
    }
    await expect(
      service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' }),
    ).rejects.toThrow('attachment failed')
    expect(env.runtime.api.tools.state.revoked).toHaveLength(3)
  })

  it('stays idle and only prepares tools when the first prompt arrives', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    const refresh = vi.fn(async () => {
      expect(env.runtime.api.tools.state.grants).toHaveLength(3)
      expect(env.runtimeHandle.submits).toHaveLength(0)
    })
    env.runtimeHandle.refreshBlankSession = refresh
    expect(await service.setNativeSubagents(live.session.id, true)).toEqual({
      enabled: true,
      exposure: 'pending',
    })
    expect(env.runtime.api.tools.state.attaches).toHaveLength(0)
    expect(refresh).not.toHaveBeenCalled()
    expect(env.runtimeHandle.submits).toHaveLength(0)
    expect(live.agent.status).toBe('idle')
    live.agent.followup(textMessage('first'))
    await flush(6)
    expect(refresh).toHaveBeenCalledOnce()
    expect(env.runtimeHandle.submits).toHaveLength(1)
    turnEndedEnvelope(env.runtimeHandle, 'rt-turn-1')
    await flush()
    live.agent.followup(textMessage('second'))
    await flush()
    expect(refresh).toHaveBeenCalledOnce()
    expect(env.runtimeHandle.submits).toHaveLength(2)
    turnEndedEnvelope(env.runtimeHandle, 'rt-turn-2')
  })

  it.each([{ toggles: [false, false] }, { toggles: [false, true, false] }])(
    'refreshes an opted-in blank session once after $toggles',
    async ({ toggles }) => {
      const { env, host, service } = harness()
      await flush(8)
      host.ctx.provide('externalAgentNative', { nativeSubagentsEnabled: async () => true })
      const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
      const refresh = vi.spyOn(env.runtimeHandle, 'refreshBlankSession')
      for (const enabled of toggles) await service.setNativeSubagents(live.session.id, enabled)
      expect(refresh).not.toHaveBeenCalled()
      live.agent.followup(textMessage('first'))
      await flush()
      expect(refresh).toHaveBeenCalledExactlyOnceWith({ allowEmpty: true, signal: expect.any(AbortSignal) })
      turnEndedEnvelope(env.runtimeHandle, 'rt-turn-1')
    },
  )

  it('cancels pending setup when disabled before the first prompt', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    const refresh = vi.fn(async () => {})
    env.runtimeHandle.refreshBlankSession = refresh
    await service.setNativeSubagents(live.session.id, true)
    await service.setNativeSubagents(live.session.id, false)
    live.agent.followup(textMessage('first'))
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    expect(env.runtime.api.tools.state.grants).toHaveLength(0)
    expect(env.runtimeHandle.submits).toHaveLength(1)
    turnEndedEnvelope(env.runtimeHandle, 'rt-turn-1')
  })

  it('revokes without replacing a non-resumable parent that already has children', async () => {
    const { env, host, service } = harness()
    await flush(8)
    host.ctx.provide('externalAgentNative', { nativeSubagentsEnabled: async () => true })
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    const snapshot = live.runtime.snapshot()
    vi.spyOn(live.runtime, 'snapshot').mockImplementation(() => ({
      ...snapshot,
      state: env.runtimeHandle.state,
      canRefreshBlankSession: false,
      binding: { ...snapshot.binding, resumeStrategy: 'none' },
    }))
    const refresh = vi.spyOn(live.runtime, 'refreshBlankSession')
    await service.setNativeSubagents(live.session.id, false)
    expect(env.runtime.api.tools.state.revoked).toHaveLength(3)
    await expect(service.setNativeSubagents(live.session.id, true)).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
    live.agent.followup(textMessage('first'))
    await flush()
    expect(refresh).not.toHaveBeenCalled()
    expect(env.runtimeHandle.detached).toBe(0)
    expect(env.runtimeHandle.submits).toHaveLength(1)
    turnEndedEnvelope(env.runtimeHandle, 'rt-turn-1')
  })

  it('a turn that ended aborted does not count as completed', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    live.session.append([['turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }]])
    await expect(service.setNativeSubagents(live.session.id, true)).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    expect(env.runtimeHandle.detached).toBe(0)
  })

  it('revokes grants when preparing the blank session fails', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    env.runtimeHandle.refreshBlankSession = async () => {
      throw new Error('launch failed')
    }
    await service.setNativeSubagents(live.session.id, true)
    live.agent.followup(textMessage('first'))
    await live.agent.whenIdle()
    expect(env.runtimeHandle.submits).toHaveLength(0)
    expect(live.session.ownEvents().filter((event) => event.type === 'turn/end')).toHaveLength(1)
    expect(env.runtime.api.tools.state.revoked).toHaveLength(3)
    expect(env.runtimeHandle.detached).toBe(0)
  })

  it('never submits the first prompt if both refresh and rollback fail', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    vi.spyOn(env.runtimeHandle, 'refreshBlankSession').mockRejectedValueOnce(new Error('launch failed'))
    const rollback = vi
      .spyOn(service.subagentDelegation!, 'revokeAndDetach')
      .mockRejectedValueOnce(new Error('detach failed'))
    await service.setNativeSubagents(live.session.id, true)
    live.agent.followup(textMessage('first'))
    await live.agent.whenIdle()
    expect(rollback).toHaveBeenCalledOnce()
    expect(env.runtimeHandle.submits).toHaveLength(0)
    expect(live.session.ownEvents().filter((event) => event.type === 'turn/end')).toHaveLength(1)
  })

  it('enable while the session is busy is refused INVALID_STATE', async () => {
    const { service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    completeOneTurn(live.session)
    live.agent.followup(textMessage('keep it busy'))
    await flush(2)
    expect(live.agent.status).not.toBe('idle')
    await expect(service.setNativeSubagents(live.session.id, true)).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    expect(
      await service
        .setNativeSubagents(live.session.id, true)
        .catch((error: unknown) => (error as Error).message),
    ).toMatch(/busy/)
  })

  it('enable on a session whose harness cannot resume is UNSUPPORTED', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    completeOneTurn(live.session)
    const snapshot = live.runtime.snapshot()
    vi.spyOn(live.runtime, 'snapshot').mockReturnValue({
      ...snapshot,
      binding: { ...snapshot.binding, resumeStrategy: 'none' },
    })
    const failure = await service.setNativeSubagents(live.session.id, true).catch((error: unknown) => error)
    expect((failure as { code?: string }).code).toBe('UNSUPPORTED')
    expect((failure as Error).message).toMatch(/enable native subagents on the harness/)
    expect(env.runtimeHandle.detached).toBe(0)
  })

  it('disable revokes grants and detaches tools immediately, even without a turn', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    completeOneTurn(live.session)
    await service.setNativeSubagents(live.session.id, true)
    const result = await service.setNativeSubagents(live.session.id, false)
    expect(result.enabled).toBe(false)
    const tools = (
      env.runtime.api as {
        tools: { state: { revoked: unknown[]; detaches: unknown[] } }
      }
    ).tools.state
    expect(tools.revoked).toHaveLength(3)
    expect(tools.detaches).toHaveLength(3)
    const kinds = live.session
      .ownEvents()
      .map((event) => event as { type: string; data?: { kind?: string; enabled?: boolean } })
      .filter((event) => event.type === 'plugin:dsh-ear/delegation')
    expect(kinds.map((event) => [event.data?.kind, event.data?.enabled])).toEqual([
      ['access', true],
      ['access', false],
    ])
  })

  it('a failed access write during disable rejects loudly instead of passing silently', async () => {
    const { service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    completeOneTurn(live.session)
    await service.setNativeSubagents(live.session.id, true)
    failNextAccessWrite()
    await expect(service.setNativeSubagents(live.session.id, false)).rejects.toThrow('log full')
  })

  it('an unknown session is NOT_FOUND', async () => {
    const { service } = harness()
    await flush(8)
    await expect(service.setNativeSubagents(SessionId('external-ghost'), true)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('a failed access write during enable rolls the grant back', async () => {
    const { env, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    completeOneTurn(live.session)
    failNextAccessWrite()
    await expect(service.setNativeSubagents(live.session.id, true)).rejects.toThrow()
    const tools = (env.runtime.api as { tools: { state: { revoked: unknown[]; grants: unknown[] } } }).tools
      .state
    expect(tools.grants.length).toBeGreaterThan(0)
    expect(tools.revoked.length).toBe(tools.grants.length)
  })

  it('closes the binding and revokes tools when the creation access record fails', async () => {
    const { env, host, service } = harness()
    await flush(8)
    host.ctx.provide('externalAgentNative', {
      nativeSubagentsEnabled: async () => true,
    })
    const sessionId = SessionId('external-failed-access')
    failNextAccessWrite()
    await expect(
      service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work', sessionId }),
    ).rejects.toThrow('log full')
    expect(service.liveAgents().has(sessionId)).toBe(false)
    expect(env.runtimeHandle.closed).toBe(1)
    const persisted = await service.getBinding(sessionId)
    expect(persisted?.status).toBe('closed')
    expect(service.subagentDelegation?.peekLedger(sessionId)).toBeUndefined()
    const tools = env.runtime.api.tools.state
    expect(tools.revoked).toEqual(tools.grants.map((grant) => grant.grantId))
    const restarted = harness({ bindings: [persisted!] })
    await flush(8)
    expect(restarted.env.runtime.resumed).toHaveLength(0)
  })

  it('keeps the original access failure and disposes the agent if rollback encounters errors', async () => {
    const { env, host, service } = harness()
    await flush(8)
    host.ctx.provide('externalAgentNative', { nativeSubagentsEnabled: async () => true })
    failNextAccessWrite()
    const revoke = vi
      .spyOn(service.subagentDelegation!, 'revokeAndDetach')
      .mockRejectedValueOnce(new Error('transient detach failure'))
    vi.spyOn(env.runtimeHandle, 'close').mockRejectedValueOnce(new Error('close refused'))
    await expect(
      service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' }),
    ).rejects.toThrow('log full')
    expect(
      host.logger.calls.some(
        (call) => call.message.includes('rollback close failed') && call.message.includes('close refused'),
      ),
    ).toBe(true)
    expect(revoke).toHaveBeenCalledTimes(2)
    expect(env.runtime.api.tools.state.revoked).toHaveLength(3)
    expect(env.sessionData.data[0]?.closed).toBe(1)
    expect(service.liveAgents().size).toBe(0)
  })

  it('a session created on a delegation-opted-in runtime starts with the tools attached', async () => {
    const { env, host, service } = harness()
    await flush(8)
    host.ctx.provide('externalAgentNative', {
      nativeSubagentsEnabled: async () => true,
    })
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    const tools = (env.runtime.api as { tools: { state: { attaches: { sessionId: string }[] } } }).tools.state
    expect(tools.attaches).toHaveLength(3)
    const kinds = live.session
      .ownEvents()
      .map((event) => event as { type: string; data?: { kind?: string } })
      .filter((event) => event.type === 'plugin:dsh-ear/delegation')
    expect(kinds.map((event) => event.data?.kind)).toEqual(['access'])
  })

  it('routes a pre-publication child to its owner without buffering parent configuration traffic', async () => {
    const { env, service } = harness()
    await flush(8)
    const create = env.runtime.api.createSession
    const cancel = vi.fn(async () => {})
    env.runtime.api.createSession = async (request) => {
      const handle = await create(request)
      handle.cancelChildSession = cancel
      for (let i = 0; i < 1025; i++) handle.emit({ type: 'config.updated', options: [] })
      handle.emit({
        type: 'child-session.updated',
        child: { id: brandId('early'), activity: 'running', cancellable: true },
      })
      return handle
    }
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    await service.cancelChildSession(harnessChildDshId(live.session.id, 'early'))
    expect(cancel).toHaveBeenCalledExactlyOnceWith('early')
    await service.closeSession(live.session.id)
  })

  it('exposes the delegation owner once started and rejects unknown child cancellation', async () => {
    const { service } = harness()
    await flush(8)
    expect(service.subagentDelegation).toBeDefined()
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    expect(live.agent).toBeDefined()
    // No live session projects this child id: the lookup exhausts and throws.
    await expect(service.cancelChildSession(SessionId('harness-child-unknown'))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('a failing descendant drain on close is contained as a warning', async () => {
    const { host, service } = harness()
    await flush(8)
    host.ctx.provide('subagents', {
      startActivation: async () => {
        throw new Error('unused')
      },
      drainDescendants: async () => {
        throw new Error('drain exploded')
      },
    })
    const warnings: string[] = []
    const originalWarn = host.ctx.logger.warn.bind(host.ctx.logger)
    host.ctx.logger.warn = (message: unknown) => {
      warnings.push(String(message))
      originalWarn(message as never)
    }
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    await service.closeSession(live.session.id)
    expect(warnings.some((line) => line.includes('draining subagents failed'))).toBe(true)
    expect(warnings.some((line) => line.includes('drain exploded'))).toBe(true)
  })

  it('inbound agent-messages route through the service-level delegation hook', async () => {
    const { service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    // The sender is no registered child: the hook refuses and inject fails closed.
    expect(() =>
      live.agent.inject({
        id: 'm-1',
        role: 'user',
        source: { kind: 'agent-message', senderSessionId: 'stranger' },
        content: [{ type: 'text', text: 'hi' }],
      } as never),
    ).toThrow()
  })

  it('the installed veto refuses an unregistered native child of a live external session', async () => {
    const { host, service } = harness()
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    const listener = host.listeners.get('agent/created')?.[0]
    expect(listener).toBeDefined()
    // The fake agents registry has no live lookup; wire the real live agent in.
    ;(host.ctx as unknown as Record<string, unknown>).agents = {
      ...(host.ctx as unknown as Record<string, unknown>).agents,
      get: (id: unknown) => (String(id) === String(live.session.id) ? live.agent : undefined),
    }
    const nativeChild = {
      id: SessionId('native-child-1'),
      session: {
        id: SessionId('native-child-1'),
        header: {
          parentSession: live.session.id,
          origin: 'subagent',
          isSeeded: false,
        },
        ownEvents: () => [],
        inheritedEventCount: 0,
      },
    }
    await expect(listener?.({ agent: nativeChild })).rejects.toThrow(/not a registered delegation child/)
  })

  it('the preset guard declines composition switches for external agents', async () => {
    const { host, service } = harness()
    const presets = {
      select: async () => 'native-preset',
    }
    host.ctx.provide('agentPresets', presets)
    await flush(8)
    const live = await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    await expect(presets.select(live.agent as never, 'any-preset')).rejects.toMatchObject({
      code: 'agent-preset/locked',
    })
    // Non-external agents pass through to the original implementation.
    await expect(presets.select({ id: 'native-other' } as never, 'any-preset')).resolves.toBe('native-preset')
  })

  it('a runtime without the opt-in creates sessions without the tools', async () => {
    const { env, service } = harness()
    await flush(8)
    await service.createSession({ agentId: brandId<AgentDefinitionId>('def-1'), cwd: '/work' })
    const tools = (env.runtime.api as { tools: { state: { attaches: unknown[] } } }).tools.state
    expect(tools.attaches).toHaveLength(0)
  })
})
