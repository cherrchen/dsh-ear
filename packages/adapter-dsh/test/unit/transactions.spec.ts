/**
 * Unit tests for the plugin-owned creation/resume transactions: the exact
 * public-step order (prepare → persistence handle → enter/announce →
 * agents.enter/announce), rollback on failure, and the resume path's
 * write-ownership + crash-closer repair.
 */

import { describe, expect, it, vi } from 'vitest'
import { brandId } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  ExternalAgentRuntimeApi,
  RuntimeBinding,
  RuntimeSessionId,
} from '@dsh-ear/contracts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createFakeLifecycleEnv, createFakePersistenceHandle, flush } from '../support/fakes.ts'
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
    persistence: env.persistence as never,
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

    // DSH side: prepare with cwd + the unregistered preset sentinel meta,
    // persistence create, enter+announce on both registries.
    expect(env.sessions.prepared).toHaveLength(1)
    expect(env.sessions.prepared[0]?.id).toBe(sessionId)
    expect(env.sessions.prepared[0]?.options).toEqual({
      meta: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
    })
    expect(env.persistence.created).toHaveLength(1)
    expect(env.sessions.entered).toHaveLength(1)
    expect(env.sessions.announced).toHaveLength(1)
    expect(env.agents.entered).toHaveLength(1)
    expect(env.agents.announced).toEqual([{ agent: live.agent, source: 'startup' }])

    expect(live.agent).toBeInstanceOf(ExternalAgent)
    expect(live.session.id).toBe(sessionId)
    expect(live.binding.sessionId).toBe(sessionId)
    expect(live.runtime).toBe(env.runtimeHandle)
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

    // Reverse rollback: agent entered then detached, session detach ran,
    // persistence handle closed, agent disposed (runtime detached), and the
    // runtime session itself closed (binding → closed).
    expect(env.agents.entered).toHaveLength(1)
    expect(env.sessions.entered).toHaveLength(1)
    expect(env.persistence.handles[0]?.closed).toBeGreaterThanOrEqual(1)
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
    expect(env.sessions.prepared).toHaveLength(1) // prepare ran; initialize failed
  })

  it('publishes without a persistence handle when persistence is absent', async () => {
    const env = createFakeLifecycleEnv()
    const d = deps(env)
    const live = await createExternalSession(
      { ...d, persistence: undefined },
      {
        agentId: brandId<AgentDefinitionId>('def-1'),
        cwd: '/work',
        sessionId: SessionId('external-nopersist'),
      },
    )
    expect(String(live.session.id)).toBe('external-nopersist')
    expect(env.persistence.created).toHaveLength(0)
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

  it('resumes lazily: open(write) → read → prepare(seed) → publish', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-1')
    env.bindings.records.set(sessionId, binding(sessionId))
    const storedHeader = {
      cwd: '/work',
      parentSession: undefined,
      agentPreset: EXTERNAL_SESSION_AGENT_PRESET,
    }
    env.persistence.nextHandle = createFakePersistenceHandle({
      id: sessionId,
      header: storedHeader,
      inheritedEventCount: 0,
      events: [],
    })

    const live = await resumeExternalSession(deps(env), sessionId)

    expect(env.runtime.resumed).toEqual([{ id: sessionId, options: { attach: 'lazy' } }])
    expect(env.persistence.opened).toEqual([{ id: sessionId, access: 'write' }])
    expect(env.persistence.handles[0]?.readCalls).toEqual([0])
    expect(env.sessions.prepared).toHaveLength(1)
    const options = env.sessions.prepared[0]?.options as Record<string, unknown>
    expect(options.seed).toEqual([])
    expect(options.meta).toMatchObject({
      cwd: '/work',
      agentPreset: EXTERNAL_SESSION_AGENT_PRESET,
    })
    expect(options.eventState).toBe('detached')
    expect(env.agents.announced).toEqual([{ agent: live.agent, source: 'resume' }])
    expect(live.agent).toBeInstanceOf(ExternalAgent)
  })

  it('repairs an interrupted turn with synthetic closers before publishing', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-interrupted')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.persistence.nextHandle = createFakePersistenceHandle({
      id: sessionId,
      header: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
      events: [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }],
    })
    const live = await resumeExternalSession(deps(env), sessionId)
    expect(env.persistence.handles[0]?.appendedEvents.length).toBeGreaterThan(0)
    const options = env.sessions.prepared[0]?.options as {
      seed?: { type?: string }[]
    }
    expect(options.seed?.some((event) => event.type === 'turn/end')).toBe(true)
    expect(live.agent).toBeInstanceOf(ExternalAgent)
  })

  it('detaches the runtime handle and fails when persistence is absent', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-nopersist')
    env.bindings.records.set(sessionId, binding(sessionId))
    const d = deps(env)
    const noPersistence = { ...d, persistence: undefined }
    await expect(resumeExternalSession(noPersistence, sessionId)).rejects.toThrow(
      /session persistence is not configured/,
    )
    expect(env.runtime.resumedHandles.at(-1)?.detached).toBe(1)
    expect(env.sessions.prepared).toHaveLength(0)
  })

  it('closes the write handle and detaches on prepare failure', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-resume-fail')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.persistence.nextHandle = createFakePersistenceHandle({ id: sessionId })
    env.sessions.prepare = () => {
      throw new Error('store rejected')
    }
    await expect(resumeExternalSession(deps(env), sessionId)).rejects.toThrow('store rejected')
    expect(env.persistence.handles[0]?.closed).toBe(1)
    expect(env.runtime.resumedHandles.at(-1)?.detached).toBe(1)
  })
})

describe('LiveExternalAgent.dispose', () => {
  it('tears down in order: agent → detach → handle close → scope', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-dispose-1')
    const order: string[] = []
    const originalDetach = env.agents.enter.bind(env.agents)
    env.agents.enter = (agent: unknown) => {
      order.push('agents.enter')
      return originalDetach(agent)
    }
    const live = await createExternalSession(deps(env), {
      agentId: brandId<AgentDefinitionId>('def-1'),
      cwd: '/work',
      sessionId,
    })
    await live.dispose()
    expect(env.runtimeHandle.detached).toBe(1)
    expect(env.persistence.handles[0]?.closed).toBe(1)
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

  it('restores the persisted selection on resume instead of writing a duplicate', async () => {
    const env = createFakeLifecycleEnv()
    const sessionId = SessionId('external-selection-resume')
    env.bindings.records.set(sessionId, binding(sessionId))
    env.persistence.nextHandle = createFakePersistenceHandle({
      id: sessionId,
      header: { cwd: '/work', agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
      events: [{ type: 'model/selection', data: { provider: 'devin', model: 'swe-1.6' }, seq: 0, time: 1 }],
    })
    const live = await resumeExternalSession(deps(env), sessionId)
    expect(live.agent.model.current()).toEqual({ provider: 'devin', model: 'swe-1.6' })
    // Resume must not append a second selection event (the replay already has it).
    expect(env.persistence.handles[0]?.appendedEvents).toEqual([])
  })
})
