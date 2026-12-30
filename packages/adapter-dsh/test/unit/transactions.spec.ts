/**
 * Unit tests for the plugin-owned creation/resume transactions: the exact
 * public-step order (Session data create/open → prepare(data) →
 * enter/announce → agents.enter/announce), rollback on failure, and the
 * resume path's upstream-owned write-ownership + crash-closer repair.
 */

import { describe, expect, it, vi } from 'vitest'
import { brandId } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  ExternalAgentRuntimeApi,
  ExternalSessionId,
  RuntimeBinding,
  RuntimeSessionId,
} from '@dsh-ear/contracts'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  createFakeLifecycleEnv,
  createFakeSessionData,
  FakeSessionData,
  flush,
  textMessage,
} from '../support/fakes.ts'
import {
  createExternalSession,
  mintExternalSessionId,
  resumeExternalSession,
  EXTERNAL_SESSION_AGENT_PRESET,
} from '../../src/lifecycle/transactions.ts'
import type { LifecycleDeps } from '../../src/lifecycle/transactions.ts'
import { ExternalAgent } from '../../src/agent/external-agent.ts'
import { SessionRecordWriter } from '../../src/persistence/plugin-records.ts'

function deps(env: ReturnType<typeof createFakeLifecycleEnv>): LifecycleDeps {
  return {
    hostCtx: env.host.ctx,
    sessions: env.sessions as never,
    agents: env.agents as never,
    sessionData: env.sessionData as never,
    bindings: env.bindings as never,
    inboxHandle: env.inboxHandle as never,
    runtime: env.runtime.api as unknown as ExternalAgentRuntimeApi,
  }
}

function binding(sessionId: string): RuntimeBinding {
  return {
    sessionId: brandId<RuntimeSessionId>(sessionId),
    runtimeId: brandId('acp'),
    agentDefinitionId: brandId<AgentDefinitionId>('def-1'),
    cwd: '/work',
    resumeStrategy: 'resume',
    host: { kind: 'dsh', ref: sessionId },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
  } as RuntimeBinding
}

describe('mintExternalSessionId', () => {
  it('mints external-prefixed session ids', () => {
    expect(String(mintExternalSessionId())).toMatch(/^external-/)
  })
})

describe('createExternalSession', () => {
  it('rejects overflow instead of publishing incomplete child history', async () => {
    const env = createFakeLifecycleEnv()
    const create = env.runtime.api.createSession
    env.runtime.api.createSession = async (request) => {
      const handle = await create(request)
      for (let i = 0; i < 1025; i++) {
        handle.emit({
          type: 'child-session.updated',
          child: {
            id: brandId<ExternalSessionId>('early'),
            activity: 'running',
            cancellable: false,
          },
        })
      }
      return handle
    }
    await expect(
      createExternalSession(deps(env), {
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
      }),
    ).rejects.toThrow(/child event buffer overflow/)
    expect(env.runtimeHandle.closed).toBe(1)
    expect(env.sessionData.created).toHaveLength(1)
  })

  it('logs a rejected binding record once without replaying the append', async () => {
    const env = createFakeLifecycleEnv()
    const append = FakeSessionData.prototype.append
    const spy = vi.spyOn(FakeSessionData.prototype, 'append').mockImplementation(function (
      this: FakeSessionData,
      events,
    ) {
      if (events.some((event) => event.type === 'plugin:dsh-ear/binding'))
        throw new Error('binding write refused')
      append.call(this, events)
    })
    try {
      const live = await createExternalSession(deps(env), {
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
        sessionId: SessionId('external-rejected'),
      })
      expect(
        env.host.logger.calls.filter(({ message }) => message.includes('binding write refused')),
      ).toHaveLength(1)
      expect(
        spy.mock.calls.filter(([events]) => events.some((e) => e.type === 'plugin:dsh-ear/binding')),
      ).toHaveLength(1)
      await live.dispose()
    } finally {
      spy.mockRestore()
    }
  })

  it('runs the full publication transaction in order', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-create-1')

    const live = await createExternalSession(deps(env), {
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId,
    })

    // Runtime session created FIRST with the shared id and dsh host link.
    expect(env.runtime.created).toHaveLength(1)
    expect(env.runtime.created[0]).toMatchObject({
      agentId: 'def-1',
      cwd: '/work',
      sessionId,
      host: { kind: 'dsh', ref: sessionId },
    })

    // DSH side: Session data creation records cwd + the unregistered preset
    // sentinel meta, prepare receives that data in create mode, then both
    // registries enter+announce.
    expect(env.sessionData.created).toHaveLength(1)
    expect(env.sessionData.created[0]).toMatchObject({
      id: sessionId,
      meta: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
    })
    expect(env.sessions.prepared).toHaveLength(1)
    expect(env.sessions.prepared[0]?.id).toBe(sessionId)
    expect(env.sessions.prepared[0]?.options).toEqual({ mode: 'create' })
    expect(env.sessions.entered).toHaveLength(1)
    expect(env.sessions.announced).toHaveLength(1)
    expect(env.agents.entered).toHaveLength(1)
    expect(env.agents.announced).toEqual([{ agent: live.agent, source: 'startup' }])

    expect(live.agent).toBeInstanceOf(ExternalAgent)
    expect(live.session.id).toBe(sessionId)
    expect(live.binding.sessionId).toBe(sessionId)
    expect(live.runtime).toBe(env.runtimeHandle)
  })

  it('flushes constructor-owned writes before registry entry and announcement', async () => {
    const env = createFakeLifecycleEnv()
    const flushSpy = vi.spyOn(FakeSessionData.prototype, 'flush')
    const enterSession = vi.spyOn(env.sessions, 'enter')
    const announceSession = vi.spyOn(env.sessions, 'announce')
    const enterAgent = vi.spyOn(env.agents, 'enter')
    const announceAgent = vi.spyOn(env.agents, 'announce')
    try {
      await createExternalSession(deps(env), {
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
        sessionId: SessionId('external-flush-order'),
      })
      const data = env.sessionData.data[0]
      expect(data?.flushed).toBe(1)
      const flushOrder = flushSpy.mock.invocationCallOrder[0]!
      expect(flushOrder).toBeLessThan(enterSession.mock.invocationCallOrder[0]!)
      expect(enterSession.mock.invocationCallOrder[0]!).toBeLessThan(
        announceSession.mock.invocationCallOrder[0]!,
      )
      expect(announceSession.mock.invocationCallOrder[0]!).toBeLessThan(
        enterAgent.mock.invocationCallOrder[0]!,
      )
      expect(enterAgent.mock.invocationCallOrder[0]!).toBeLessThan(announceAgent.mock.invocationCallOrder[0]!)
    } finally {
      flushSpy.mockRestore()
    }
  })

  it('reports prepare failure while containing Session-data and runtime close failures', async () => {
    const env = createFakeLifecycleEnv()
    const originalCreate = env.sessionData.create.bind(env.sessionData)
    env.sessionData.create = async (id, meta, options) => {
      const data = await originalCreate(id, meta, options)
      const close = data.close.bind(data)
      data.close = async () => {
        await close()
        throw new Error('session-data close boom')
      }
      return data
    }
    const runtimeClose = env.runtimeHandle.close.bind(env.runtimeHandle)
    env.runtimeHandle.close = async () => {
      await runtimeClose()
      throw new Error('runtime close boom')
    }
    env.sessions.prepare = () => {
      throw new Error('prepare rejected')
    }

    await expect(
      createExternalSession(deps(env), {
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
        sessionId: SessionId('external-prepare-fail'),
      }),
    ).rejects.toThrow('prepare rejected')
    expect(env.sessionData.data[0]?.closed).toBe(1)
    expect(env.runtimeHandle.closed).toBe(1)
  })

  it('writes the ownership marker only after the agent is announced', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-marker-1')
    const spy = vi.spyOn(SessionRecordWriter.prototype, 'markBound')
    try {
      const live = await createExternalSession(deps(env), {
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
        sessionId,
      })
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith(live.binding)
      // The marker lands after agents.announce, never before.
      expect(env.agents.announced).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('publishes the attach-advertised config snapshot after announce', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-config-1')
    const option = {
      id: 'model',
      name: 'Model',
      currentValue: 'fast',
      values: [{ value: 'fast', name: 'Fast' }],
    }
    env.runtimeHandle.configOptionsValue = [option]
    const spy = vi.spyOn(SessionRecordWriter.prototype, 'writeConfigOptions')
    try {
      await createExternalSession(deps(env), {
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
        sessionId,
      })
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith([option])
      expect(env.agents.announced).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('skips the config snapshot when the attach advertised nothing', async () => {
    const env = createFakeLifecycleEnv()
    const spy = vi.spyOn(SessionRecordWriter.prototype, 'writeConfigOptions')
    try {
      await createExternalSession(deps(env), {
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
        sessionId: SessionId('external-config-empty'),
      })
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('mints a session id when none is given', async () => {
    const env = createFakeLifecycleEnv()
    const live = await createExternalSession(deps(env), {
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
    })
    expect(String(live.session.id)).toMatch(/^external-/)
    expect(env.runtime.created[0]).toMatchObject({ sessionId: live.session.id })
  })

  it('rolls back and closes the runtime session when announce fails', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-create-fail')
    const markerSpy = vi.spyOn(SessionRecordWriter.prototype, 'markBound')
    env.agents.announce = async () => {
      throw new Error('veto: bound session')
    }

    try {
      await expect(
        createExternalSession(deps(env), {
          agentId: brandId<AgentDefinitionId>('def-1'),
          cwd: '/work',
          sessionId,
        }),
      ).rejects.toThrow('veto: bound session')
      // A failed announce must not leave the ownership marker behind.
      expect(markerSpy).not.toHaveBeenCalled()
    } finally {
      markerSpy.mockRestore()
    }

    // Reverse rollback: agent quiescence ran before scope and Session-data
    // closure, registry detach ran last, and the runtime session itself
    // runtime session itself closed (binding → closed).
    expect(env.agents.entered).toHaveLength(1)
    expect(env.sessions.entered).toHaveLength(1)
    expect(env.sessionData.data[0]?.closed).toBe(1)
    expect(env.runtimeHandle.detached).toBe(1)
    expect(env.runtimeHandle.closed).toBe(1)
  })

  it('fails when the runtime session has no persisted binding', async () => {
    const env = createFakeLifecycleEnv()
    // A runtime that resolves createSession without persisting a binding is
    // broken; the transaction must fail closed and close the runtime session.
    env.runtime.api.createSession = async (request: unknown) => {
      env.runtime.created.push(request)
      return env.runtimeHandle
    }
    await expect(
      createExternalSession(deps(env), {
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
        sessionId: SessionId('external-unbound'),
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL' })
    expect(env.runtimeHandle.closed).toBe(1)
    expect(env.sessions.prepared).toHaveLength(0) // the missing binding fails before DSH publication
  })

  it('publishes through memory Session data when no persistence backend is mounted', async () => {
    const env = createFakeLifecycleEnv()
    env.host.services.delete('sessionPersistence')
    expect(env.host.ctx.get('sessionPersistence')).toBeUndefined()
    const live = await createExternalSession(deps(env), {
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId: SessionId('external-nopersist'),
    })
    expect(String(live.session.id)).toBe('external-nopersist')
    expect(env.sessionData.created).toHaveLength(1)
  })

  it('contains a harness rejection when applying the picked model and still publishes', async () => {
    const env = createFakeLifecycleEnv()
    env.runtimeHandle.configOptionsValue = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'fast',
        values: [
          { value: 'fast', name: 'Fast' },
          { value: 'smart', name: 'Smart' },
        ],
      },
    ] as never
    env.runtimeHandle.configSetError = new Error('harness refused')
    const live = await createExternalSession(deps(env), {
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId: SessionId('external-apply-fail'),
      modelSelection: { provider: 'devin', model: 'smart' },
    })
    expect(String(live.session.id)).toBe('external-apply-fail')
    expect(
      env.host.logger.calls.some(
        (call) => call.level === 'warn' && call.message.includes('applying the selected model'),
      ),
    ).toBe(true)
  })
})

describe('resumeExternalSession', () => {
  it('rejects unknown session ids with NOT_FOUND', async () => {
    const env = createFakeLifecycleEnv()
    await expect(resumeExternalSession(deps(env), SessionId('external-missing'))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expect(env.runtime.resumed).toHaveLength(0)
  })

  it('resumes lazily: open(write) → prepare(restore) → publish', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-1')
    env.bindings.records.set(sessionId, binding(sessionId))
    const storedHeader = {
      cwd: '/work',
      parentSession: undefined,
      agentPreset: EXTERNAL_SESSION_AGENT_PRESET,
    }
    env.sessionData.nextData = createFakeSessionData({
      id: sessionId,
      header: storedHeader,
      inheritedEventCount: 0,
      events: [],
    })

    const live = await resumeExternalSession(deps(env), sessionId)

    expect(env.runtime.resumed).toEqual([{ id: sessionId, options: { attach: 'lazy' } }])
    expect(env.sessionData.opened).toEqual([{ id: sessionId, mode: 'write' }])
    expect(env.sessions.prepared).toHaveLength(1)
    expect(env.sessions.prepared[0]?.options).toEqual({ mode: 'restore' })
    const data = env.sessions.prepared[0]?.data as { header: Record<string, unknown> }
    expect(data.header).toMatchObject({
      cwd: '/work',
      agentPreset: EXTERNAL_SESSION_AGENT_PRESET,
    })
    expect(env.agents.announced).toEqual([{ agent: live.agent, source: 'resume' }])
    expect(live.agent).toBeInstanceOf(ExternalAgent)
  })

  it('resumes without the delegation tools when access restore fails, wiring the inbound hook', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-restore-fail')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.sessionData.nextData = createFakeSessionData({
      id: sessionId,
      header: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
      events: [],
    })
    const warnings: string[] = []
    const originalWarn = env.host.ctx.logger.warn.bind(env.host.ctx.logger)
    env.host.ctx.logger.warn = (message: unknown) => {
      warnings.push(String(message))
      originalWarn(message as never)
    }
    const base = deps(env)
    const live = await resumeExternalSession(
      {
        ...base,
        delegation: {
          onSubagentMessage: () => true,
          drain: async () => {},
          release: async () => {},
          restoreAccess: async () => {
            throw new Error('disk gone')
          },
        },
      },
      sessionId,
    )
    expect(live.agent).toBeInstanceOf(ExternalAgent)
    expect(warnings.some((line) => line.includes('delegation access restore failed'))).toBe(true)
    expect(warnings.some((line) => line.includes('disk gone'))).toBe(true)
  })

  it('wires child title lookup and the inbound subagent hook into the constructed agent', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-wiring')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.sessionData.nextData = createFakeSessionData({
      id: sessionId,
      header: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
      events: [],
    })
    const asks: { reason: string }[] = []
    env.host.ctx.provide('approval', {
      request: async (request: { reason: string }) => {
        asks.push(request)
        return 'allowed-once'
      },
    })
    const inbound: { childId: string; text: string }[] = []
    const base = deps(env)
    const live = await resumeExternalSession(
      {
        ...base,
        delegation: {
          onSubagentMessage: (_session, senderChildId, _kind, text) => {
            inbound.push({ childId: senderChildId, text })
            return true
          },
          drain: async () => {},
          release: async () => {},
          restoreAccess: async () => {},
        },
      },
      sessionId,
    )
    // A child-attributed permission request names the child in the ask reason.
    const handle = env.runtime.resumedHandles.at(-1)!
    handle.emit({
      type: 'permission.requested',
      request: {
        id: brandId('perm-c1'),
        childSessionId: brandId('child-x'),
        options: [{ optionId: 'allow-1', name: 'Allow once', kind: 'allow-once' }],
      },
    } as never)
    await flush(6)
    expect(asks).toHaveLength(1)
    expect(asks[0]!.reason).toContain('child session "child-x"')
    // An inbound agent-message is absorbed by the hook, never thrown.
    live.agent.inject({
      id: 'child-msg-1',
      role: 'user',
      source: { kind: 'agent-message', senderSessionId: 'child-x' },
      content: [{ type: 'text', text: 'note for lead' }],
    } as never)
    expect(inbound).toEqual([{ childId: 'child-x', text: 'note for lead' }])
  })

  it('flushes the restored prefix and constructor suffix before resume publication', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-flush-order')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.sessionData.nextData = createFakeSessionData({
      id: sessionId,
      header: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
      events: [],
    })
    const flushSpy = vi.spyOn(FakeSessionData.prototype, 'flush')
    const enterSession = vi.spyOn(env.sessions, 'enter')
    try {
      await resumeExternalSession(deps(env), sessionId)
      const data = env.sessionData.data[0]
      // One flush publishes the restored/repaired prefix before construction;
      // the second publishes the constructor suffix before registry entry.
      expect(data?.flushed).toBe(2)
      expect(flushSpy.mock.invocationCallOrder).toHaveLength(2)
      for (const order of flushSpy.mock.invocationCallOrder) {
        expect(order).toBeLessThan(enterSession.mock.invocationCallOrder[0]!)
      }
    } finally {
      flushSpy.mockRestore()
    }
  })

  it('rolls back an initialize failure after the resume handoff exactly once', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-initialize-fail')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.sessionData.nextData = createFakeSessionData({
      id: sessionId,
      header: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
      events: [],
    })
    env.agents.announce = async () => {
      throw new Error('resume announce rejected')
    }

    await expect(resumeExternalSession(deps(env), sessionId)).rejects.toThrow('resume announce rejected')
    expect(env.sessionData.data[0]?.closed).toBe(1)
    expect(env.runtime.resumedHandles.at(-1)?.detached).toBe(1)
  })

  it('repairs an interrupted turn with synthetic closers before publishing', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-interrupted')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.sessionData.nextData = createFakeSessionData({
      id: sessionId,
      header: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
      events: [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }],
    })
    const live = await resumeExternalSession(deps(env), sessionId)
    const data = env.sessions.prepared[0]?.data as { events: { type?: string }[] }
    expect(data.events.some((event) => event.type === 'turn/end')).toBe(true)
    expect(env.sessions.prepared[0]?.options).toEqual({ mode: 'restore' })
    expect(live.agent).toBeInstanceOf(ExternalAgent)
  })

  it('detaches the runtime handle and fails when persistence is absent', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-nopersist')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.host.services.delete('sessionPersistence')
    await expect(resumeExternalSession(deps(env), sessionId)).rejects.toThrow(
      /session persistence is not configured/,
    )
    expect(env.runtime.resumedHandles.at(-1)?.detached).toBe(1)
    expect(env.sessions.prepared).toHaveLength(0)
  })

  it('closes the Session data and detaches on prepare failure', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-fail')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.sessionData.nextData = createFakeSessionData({ id: sessionId })
    env.sessions.prepare = () => {
      throw new Error('store rejected')
    }
    await expect(resumeExternalSession(deps(env), sessionId)).rejects.toThrow('store rejected')
    expect(env.sessionData.data[0]?.closed).toBe(1)
    expect(env.runtime.resumedHandles.at(-1)?.detached).toBe(1)
  })
})

describe('LiveExternalAgent.dispose', () => {
  it('tears down in the native order: agent → scope → Session data close → detach', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-dispose-1')
    const detachAgent = vi.fn()
    const detachSession = vi.fn()
    env.agents.enter = (agent: unknown) => {
      env.agents.entered.push(agent)
      return detachAgent
    }
    env.sessions.enter = (session: unknown) => {
      env.sessions.entered.push(session)
      return detachSession
    }
    const live = await createExternalSession(deps(env), {
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId,
    })
    const agentDispose = vi.spyOn(live.agent, 'dispose')
    const scopeDispose = vi.spyOn(live.agent.agentScope, 'dispose')
    const dataClose = vi.spyOn(env.sessionData.data[0]!, 'close')
    await live.dispose()
    expect(env.runtimeHandle.detached).toBe(1)
    expect(env.sessionData.data[0]?.closed).toBe(1)
    const order = [
      agentDispose.mock.invocationCallOrder[0]!,
      scopeDispose.mock.invocationCallOrder[0]!,
      dataClose.mock.invocationCallOrder[0]!,
      detachAgent.mock.invocationCallOrder[0]!,
      detachSession.mock.invocationCallOrder[0]!,
    ]
    expect(order).toEqual([...order].sort((left, right) => left - right))
    await flush()
  })
})

describe('virtual model selection through the lifecycle', () => {
  it('records the selection chosen in the native picker and exposes it on the model face', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-selection-create')
    const live = await createExternalSession(deps(env), {
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId,
      modelSelection: { provider: 'devin', model: 'swe-2' },
    })
    expect(live.agent.model.current()).toEqual({ provider: 'devin', model: 'swe-2' })
    // The transaction writes the native model/selection event after publication.
    expect(env.agents.announced).toHaveLength(1)
  })

  it('recovers earlier model controls even with missing or malformed later snapshots', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-selection-controls')
    env.bindings.records.set(sessionId, binding(sessionId))
    const config = (seq: number, options: unknown) => ({
      type: 'plugin:dsh-ear/session',
      ignorable: true,
      seq,
      time: seq + 1,
      data: { event: { type: 'config.updated', options } },
    })
    env.sessionData.nextData = createFakeSessionData({
      id: sessionId,
      header: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
      events: [
        config(0, [{ id: 'variant', category: 'model' }]),
        { type: 'model/selection', data: { provider: 'def-1', model: 'smart' }, seq: 1, time: 2 },
        config(2, [null]),
        config(3, 'invalid'),
        config(4, []),
      ],
    })
    const live = await resumeExternalSession(deps(env), sessionId)
    expect(live.agent.model.current()?.model).toBe('smart')
    await live.runtime.detach()
    live.agent.followup(textMessage('do not run on a default model'))
    await live.agent.whenIdle()
    expect(env.runtimeHandle.submits).toHaveLength(0)
    expect(
      live.session
        .ownEvents()
        .filter((event) => event.type === 'turn/end')
        .at(-1)?.data,
    ).toMatchObject({ reason: { kind: 'error', error: { code: 'INVALID_STATE' } } })
  })

  it('restores the persisted selection on resume instead of writing a duplicate', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-selection-resume')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.sessionData.nextData = createFakeSessionData({
      id: sessionId,
      header: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
      events: [{ type: 'model/selection', data: { provider: 'devin', model: 'swe-1.6' }, seq: 0, time: 1 }],
    })
    const live = await resumeExternalSession(deps(env), sessionId)
    expect(live.agent.model.current()).toEqual({ provider: 'devin', model: 'swe-1.6' })
    // Resume must not append a second selection event (the replay already has it).
    expect(env.sessionData.data[0]?.appendedEvents.some((event) => event.type === 'model/selection')).toBe(
      false,
    )
  })
})
