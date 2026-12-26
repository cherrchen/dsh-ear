/**
 * Unit tests for the `externalAgentRuntime` session-projection fold
 * (`src/projection/external-runtime.ts`): every plugin record kind, the
 * native approval audit pair, referential-stability guarantees (untouched
 * events return the same state object — a token stream must cost zero
 * projection work), and the wire view contract.
 */

import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {
  AgentCapabilities,
  AvailableCommand,
  ConfigOption,
  ExternalAgentRuntimeProjection,
  PermissionRequest,
  ReportedUsage,
  RuntimeEvent,
} from '@dsh-ear/contracts'
import { brandId } from '@dsh-ear/contracts'
import type { ObservedToolCallId, PermissionRequestId, TurnId } from '@dsh-ear/contracts'
import {
  externalAgentRuntimeProjectionDefinition,
  externalAgentRuntimeProjectionSchema,
} from '../../src/projection/external-runtime.ts'

const PREFIX = 'plugin:dsh-ear/'

/** A plugin record event: ignorable, prefixed, carrying `data`. */
function record(kind: string, data: unknown, seq = 1): SessionEvent {
  return {
    type: `${PREFIX}${kind}`,
    seq,
    time: seq * 1000,
    data,
    ignorable: true,
  } as unknown as SessionEvent
}

/** A native (non-ignorable) session event such as the approval audit pair. */
function native(type: string, data: unknown, seq = 1): SessionEvent {
  return { type, seq, time: seq * 1000, data } as unknown as SessionEvent
}

const def = externalAgentRuntimeProjectionDefinition
const apply = (state: ExternalAgentRuntimeProjection, event: SessionEvent) => def.apply(state, event)

const runtimeEvent = (event: RuntimeEvent) => record('output', { event })

describe('event filtering', () => {
  it('returns the same state for non-ignorable and foreign events', () => {
    const state = def.init()
    expect(apply(state, native('turn/start', {}))).toBe(state)
    expect(apply(state, native('approval/asked', {}))).toBe(state) // no id → unchanged
    expect(apply(state, record('unknown-kind', { event: { type: 'session.state', state: 'running' } }))).toBe(
      state,
    )
    expect(
      apply(state, {
        type: 'plugin:other-plugin/x',
        seq: 1,
        time: 1,
        data: {},
        ignorable: true,
      } as unknown as SessionEvent),
    ).toBe(state)
  })

  it('returns the same state for output records — the chat timeline owns them', () => {
    const state = def.init()
    const delta = runtimeEvent({
      type: 'message.delta',
      role: 'assistant',
      content: { type: 'text', text: 'hi' },
    })
    expect(apply(state, delta)).toBe(state)
  })

  it('ignores records without the ignorable marker even under our prefix', () => {
    const state = def.init()
    const event = {
      type: `${PREFIX}binding`,
      seq: 1,
      time: 1,
      data: { binding: { agentDefinitionId: 'a' } },
    } as unknown as SessionEvent
    expect(apply(state, event)).toBe(state)
  })
})

describe('binding + capabilities records', () => {
  it('marks the session external with agent id and binding status', () => {
    let state = def.init()
    state = apply(state, record('binding', { binding: { agentDefinitionId: 'def-1', status: 'active' } }))
    expect(state.isExternal).toBe(true)
    expect(state.agentDefinitionId).toBe('def-1')
    expect(state.bindingStatus).toBe('active')
    // Identical repeat is referentially stable.
    expect(
      apply(state, record('binding', { binding: { agentDefinitionId: 'def-1', status: 'active' } })),
    ).toBe(state)
    // A status change produces a new state.
    const moved = apply(
      state,
      record('binding', { binding: { agentDefinitionId: 'def-1', status: 'closed' } }),
    )
    expect(moved).not.toBe(state)
    expect(moved.bindingStatus).toBe('closed')
  })

  it('handles binding records with missing fields honestly', () => {
    let state = def.init()
    state = apply(state, record('binding', { binding: {} }))
    expect(state.isExternal).toBe(true)
    expect(state.agentDefinitionId).toBeUndefined()
    expect(state.bindingStatus).toBeUndefined()
    expect(apply(state, record('binding', { binding: {} }))).toBe(state)
    expect(apply(state, record('binding', { other: 1 }))).toBe(state)
  })

  it('folds capabilities once and stays stable on the same reference', () => {
    let state = def.init()
    const capabilities = { promptCapabilities: { image: true } } as unknown as AgentCapabilities
    state = apply(state, record('capabilities', { capabilities }))
    expect(state.capabilities).toBe(capabilities)
    expect(apply(state, record('capabilities', { capabilities }))).toBe(state)
    expect(apply(state, record('capabilities', {}))).toBe(state)
  })
})

describe('status records', () => {
  const stateEvent = (event: RuntimeEvent) => record('status', { event })

  it('folds session.state into runtimeState and runtimeFailure', () => {
    let state = def.init()
    state = apply(state, stateEvent({ type: 'session.state', state: 'running' }))
    expect(state.runtimeState).toBe('running')
    expect(state.runtimeFailure).toBeUndefined()
    const failed = apply(
      state,
      stateEvent({
        type: 'session.state',
        state: 'failed',
        failure: { code: 'RUNTIME_FAILED', message: 'harness died' },
      }),
    )
    expect(failed.runtimeState).toBe('failed')
    expect(failed.runtimeFailure?.code).toBe('RUNTIME_FAILED')
    // A healthy report clears the recorded failure.
    const recovered = apply(failed, stateEvent({ type: 'session.state', state: 'running' }))
    expect(recovered.runtimeState).toBe('running')
    expect(recovered.runtimeFailure).toBeUndefined()
  })

  it('is referentially stable on repeats and ignores non-state events', () => {
    let state = def.init()
    state = apply(state, stateEvent({ type: 'session.state', state: 'idle' }))
    expect(apply(state, stateEvent({ type: 'session.state', state: 'idle' }))).toBe(state)
    expect(
      apply(state, stateEvent({ type: 'turn.started', turnId: brandId<TurnId>('t1'), inputIds: [] })),
    ).toBe(state)
    expect(apply(state, record('status', {}))).toBe(state)
  })
})

describe('session records', () => {
  const sessionEvent = (event: RuntimeEvent) => record('session', { event })

  it('folds config, commands, title, and usage', () => {
    let state = def.init()
    const options = [
      { id: 'model', name: 'Model', currentValue: 'm1', values: [] },
    ] as unknown as ConfigOption[]
    state = apply(state, sessionEvent({ type: 'config.updated', options }))
    expect(state.configOptions).toBe(options)
    expect(apply(state, sessionEvent({ type: 'config.updated', options }))).toBe(state)

    const commands = [{ name: 'review', description: 'Review' }] as unknown as AvailableCommand[]
    state = apply(state, sessionEvent({ type: 'commands.updated', commands }))
    expect(state.commands).toBe(commands)

    state = apply(state, sessionEvent({ type: 'session.info', title: 'My session' }))
    expect(state.title).toBe('My session')
    expect(apply(state, sessionEvent({ type: 'session.info', title: 'My session' }))).toBe(state)
    expect(apply(state, sessionEvent({ type: 'session.info' }))).toBe(state)

    const usage = { contextUsed: 10, contextSize: 100 } as unknown as ReportedUsage
    state = apply(state, sessionEvent({ type: 'usage.reported', usage }))
    expect(state.usage).toBe(usage)
    expect(apply(state, sessionEvent({ type: 'usage.reported', usage }))).toBe(state)
  })

  it('ignores unrelated runtime events inside session records', () => {
    const state = def.init()
    expect(
      apply(state, sessionEvent({ type: 'turn.started', turnId: brandId<TurnId>('t'), inputIds: [] })),
    ).toBe(state)
  })
})

describe('turn records', () => {
  it('keeps the latest turn outcome', () => {
    let state = def.init()
    state = apply(
      state,
      record('turn', {
        event: { type: 'turn.ended', turnId: brandId<TurnId>('t1'), outcome: { kind: 'cancelled' } },
      }),
    )
    expect(state.lastTurnOutcome).toEqual({ kind: 'cancelled' })
    // The fold compares the outcome by reference, so a re-delivered equal
    // outcome still produces a fresh state — the value, not identity, is the
    // contract here.
    const repeated = apply(
      state,
      record('turn', {
        event: { type: 'turn.ended', turnId: brandId<TurnId>('t1'), outcome: { kind: 'cancelled' } },
      }),
    )
    expect(repeated.lastTurnOutcome).toEqual({ kind: 'cancelled' })
    state = apply(
      state,
      record('turn', {
        event: { type: 'turn.ended', turnId: brandId<TurnId>('t2'), outcome: { kind: 'completed' } },
      }),
    )
    expect(state.lastTurnOutcome).toEqual({ kind: 'completed' })
    // Non-ended runtime events inside turn records fold to nothing.
    expect(
      apply(
        state,
        record('turn', { event: { type: 'turn.started', turnId: brandId<TurnId>('t3'), inputIds: [] } }),
      ),
    ).toBe(state)
  })
})

describe('permission records', () => {
  const request = (id: string, turnId?: string, toolTitle?: string): PermissionRequest => ({
    id: brandId<PermissionRequestId>(id),
    ...(turnId === undefined ? {} : { turnId: brandId<TurnId>(turnId) }),
    ...(toolTitle === undefined
      ? {}
      : {
          toolCall: {
            id: brandId<ObservedToolCallId>('c1'),
            title: toolTitle,
            kind: 'execute',
            status: 'pending',
            origin: 'harness-native',
            content: [],
            locations: [],
          },
        }),
    options: [],
  })
  const permRecord = (event: RuntimeEvent) => record('permission', { event })

  it('tracks requested → resolved pending permissions', () => {
    let state = def.init()
    state = apply(
      state,
      permRecord({ type: 'permission.requested', request: request('p1', 't1', 'Run tests') }),
    )
    expect(state.pendingPermissions).toEqual([{ id: 'p1', turnId: 't1', toolName: 'Run tests' }])
    // Duplicate request id does not double-list.
    expect(apply(state, permRecord({ type: 'permission.requested', request: request('p1') }))).toBe(state)

    state = apply(state, permRecord({ type: 'permission.requested', request: request('p2') }))
    expect(state.pendingPermissions.map((entry) => entry.id)).toEqual(['p1', 'p2'])

    state = apply(
      state,
      permRecord({
        type: 'permission.resolved',
        requestId: brandId<PermissionRequestId>('p1'),
        outcome: { kind: 'cancelled' },
      }),
    )
    expect(state.pendingPermissions.map((entry) => entry.id)).toEqual(['p2'])
    // Resolving an unknown id is a no-op.
    expect(
      apply(
        state,
        permRecord({
          type: 'permission.resolved',
          requestId: brandId<PermissionRequestId>('nope'),
          outcome: { kind: 'cancelled' },
        }),
      ),
    ).toBe(state)
  })

  it('omits absent optional fields from pending entries', () => {
    const state = def.init()
    const next = apply(state, permRecord({ type: 'permission.requested', request: request('p3') }))
    expect(next.pendingPermissions).toEqual([{ id: 'p3' }])
  })
})

describe('approval audit records', () => {
  it('tracks asked → decided approval ids', () => {
    let state = def.init()
    state = apply(state, native('approval/asked', { id: 'ap-1' }))
    expect(state.pendingApprovals).toEqual(['ap-1'])
    expect(apply(state, native('approval/asked', { id: 'ap-1' }))).toBe(state)
    state = apply(state, native('approval/asked', { id: 'ap-2' }))
    expect(state.pendingApprovals).toEqual(['ap-1', 'ap-2'])
    state = apply(state, native('approval/decided', { id: 'ap-1' }))
    expect(state.pendingApprovals).toEqual(['ap-2'])
    // Non-string or missing ids are ignored.
    expect(apply(state, native('approval/asked', { id: 7 }))).toBe(state)
    expect(apply(state, native('approval/decided', {}))).toBe(state)
    expect(apply(state, native('approval/decided', { id: 'ap-2' }))).toEqual(
      expect.objectContaining({ pendingApprovals: [] }),
    )
  })
})

describe('wire contract', () => {
  it('exposes identity, version, and a pass-through view', () => {
    expect(def.key).toBe('externalAgentRuntime')
    expect(def.stateVersion).toBe(2)
    const state = def.init()
    expect(def.wire.view(state)).toBe(state)
    expect(state).toEqual({
      isExternal: false,
      configOptions: [],
      commands: [],
      pendingPermissions: [],
      pendingApprovals: [],
    })
  })

  it('validates empty and populated states against the wire schema', () => {
    expect(() => externalAgentRuntimeProjectionSchema.parse(def.init())).not.toThrow()
    let state = def.init()
    state = apply(state, record('binding', { binding: { agentDefinitionId: 'def-1', status: 'active' } }))
    state = apply(state, record('status', { event: { type: 'session.state', state: 'running' } }))
    state = apply(state, native('approval/asked', { id: 'ap-1' }))
    expect(() => externalAgentRuntimeProjectionSchema.parse(state)).not.toThrow()
    // An out-of-vocabulary runtime state must fail validation.
    const bogus = JSON.parse(JSON.stringify({ ...state, runtimeState: 'bogus' }))
    expect(() => externalAgentRuntimeProjectionSchema.parse(bogus)).toThrow()
  })
})

describe('promotion marker (native → external session)', () => {
  it('exposes the promoted external session id on the native session', () => {
    const state = apply(
      def.init(),
      record('promotion', { sessionId: 'external-1', agentDefinitionId: 'devin', model: 'swe-2' }),
    )
    expect(state.isExternal).toBe(false)
    expect(state.promotedSessionId).toBe('external-1')
    expect(externalAgentRuntimeProjectionSchema.parse(state)).toBeDefined()
  })

  it('is referentially stable and ignores malformed markers', () => {
    const promoted = apply(def.init(), record('promotion', { sessionId: 'external-1' }))
    expect(apply(promoted, record('promotion', { sessionId: 'external-1' }, 2))).toBe(promoted)
    expect(apply(promoted, record('promotion', {}, 3))).toBe(promoted)
    expect(apply(promoted, record('promotion', { sessionId: '' }, 4))).toBe(promoted)
  })
})

describe('promotion failure record', () => {
  it('exposes the failure message without a target', () => {
    const state = apply(
      def.init(),
      record('promotion', { error: 'harness refused', agentDefinitionId: 'devin', model: 'swe-2' }),
    )
    expect(state.promotionError).toBe('harness refused')
    expect(state.promotedSessionId).toBeUndefined()
    expect(externalAgentRuntimeProjectionSchema.parse(state)).toBeDefined()
    expect(apply(state, record('promotion', { error: 'harness refused' }, 2))).toBe(state)
  })

  it('is cleared by a later successful promotion', () => {
    const failed = apply(def.init(), record('promotion', { error: 'boom' }))
    const recovered = apply(failed, record('promotion', { sessionId: 'external-9' }, 2))
    expect(recovered.promotionError).toBeUndefined()
    expect(recovered.promotedSessionId).toBe('external-9')
  })

  it('is cleared by a later model/selection event, together with a handoff failure', () => {
    let state = apply(def.init(), record('promotion', { error: 'boom' }))
    state = apply(state, record('handoff', { error: 'nope' }, 2))
    expect(state.promotionError).toBe('boom')
    expect(state.handoffError).toBe('nope')
    const cleared = apply(state, native('model/selection', { provider: 'p', model: 'm' }, 3))
    expect(cleared.promotionError).toBeUndefined()
    expect(cleared.handoffError).toBeUndefined()
    expect(apply(cleared, native('model/selection', { provider: 'p', model: 'm' }, 4))).toBe(cleared)
  })
})

describe('handoff marker (external → native session)', () => {
  it('exposes the session the external session handed off to', () => {
    const state = apply(
      def.init(),
      record('handoff', { sessionId: 'session-2', provider: 'deepseek-official', model: 'deepseek-flash' }),
    )
    expect(state.handoffSessionId).toBe('session-2')
    expect(state.handoffError).toBeUndefined()
    expect(externalAgentRuntimeProjectionSchema.parse(state)).toBeDefined()
  })

  it('records a failure message instead of a target', () => {
    const state = apply(
      def.init(),
      record('handoff', { error: 'harness refused', provider: 'p', model: 'm' }),
    )
    expect(state.handoffError).toBe('harness refused')
    expect(state.handoffSessionId).toBeUndefined()
    expect(apply(state, record('handoff', { error: 'harness refused' }, 2))).toBe(state)
  })

  it('is referentially stable and ignores malformed markers', () => {
    const handed = apply(def.init(), record('handoff', { sessionId: 'session-2' }))
    expect(apply(handed, record('handoff', { sessionId: 'session-2' }, 2))).toBe(handed)
    expect(apply(handed, record('handoff', {}, 3))).toBe(handed)
    expect(apply(handed, record('handoff', { sessionId: '' }, 4))).toBe(handed)
    expect(apply(handed, record('handoff', { error: '' }, 5))).toBe(handed)
  })
})

describe('defensive folds', () => {
  it('ignores incomplete records instead of inventing state', () => {
    const state = def.init()
    expect(apply(state, record('session', {}))).toBe(state)
    expect(apply(state, record('binding', {}))).toBe(state)
    expect(apply(state, record('capabilities', {}))).toBe(state)
    expect(apply(state, record('turn', { event: { type: 'session.state', state: 'running' } }))).toBe(state)
    expect(
      apply(
        state,
        record('permission', {
          event: { type: 'permission.resolved', requestId: 'missing' },
        }),
      ),
    ).toBe(state)
    expect(apply(state, native('approval/decided', { id: 'unknown' }))).toBe(state)
  })
})

describe('native-subagent access records (ADR-0015)', () => {
  it('an access record surfaces the enabled state on the wire view', () => {
    let state = def.init()
    state = apply(state, record('delegation', { kind: 'access', enabled: true }))
    expect(state.nativeSubagents).toEqual({ enabled: true })
    state = apply(state, record('delegation', { kind: 'access', enabled: false }))
    expect(state.nativeSubagents).toEqual({ enabled: false })
  })

  it('non-access delegation records cost nothing', () => {
    let state = def.init()
    state = apply(state, record('delegation', { kind: 'access', enabled: true }))
    const before = state
    for (const fact of [
      { kind: 'requested', childId: 'c', label: 'l', promptHash: 'h' },
      { kind: 'started', childId: 'c', name: 'n' },
      { kind: 'settled', childId: 'c', stopReason: 'completed', output: 'o' },
      { kind: 'message', childId: 'c', text: 'm' },
      { kind: 'failed', childId: 'c', error: 'e' },
    ]) {
      expect(apply(state, record('delegation', fact))).toBe(before)
    }
  })

  it('a repeated same-value access record returns the same state reference', () => {
    let state = def.init()
    state = apply(state, record('delegation', { kind: 'access', enabled: true }))
    expect(apply(state, record('delegation', { kind: 'access', enabled: true }))).toBe(state)
  })
})

describe('harness-child records (ADR-0016)', () => {
  const marker = (externalSessionId?: string, agentDefinitionId?: string) =>
    record('child', {
      kind: 'marker',
      source: 'harness',
      rootSessionId: 'root-1',
      externalSessionId,
      agentDefinitionId,
    })
  const snap = (data: Record<string, unknown>) => record('child', { kind: 'snapshot', ...data })

  it('the marker establishes identity as unconfirmed and never external', () => {
    let state = def.init()
    state = apply(state, marker('ext-c1', 'def-1'))
    expect(state.harnessChild).toEqual({
      externalSessionId: 'ext-c1',
      agentDefinitionId: 'def-1',
      activity: 'unconfirmed',
      cancellable: false,
    })
    expect(state.isExternal).not.toBe(true)
    // A repeated marker for the same child is referentially stable.
    expect(apply(state, marker('ext-c1', 'def-1'))).toBe(state)
    // A different child replaces the identity (one projection per session).
    const replaced = apply(state, marker('ext-c2', 'def-1'))
    expect(replaced.harnessChild?.externalSessionId).toBe('ext-c2')
  })

  it('ignores markers missing identity fields', () => {
    const state = def.init()
    expect(apply(state, marker(undefined, 'def-1'))).toBe(state)
    expect(apply(state, marker('ext-c1', undefined))).toBe(state)
  })

  it('ignores snapshots before the marker and non-snapshot records', () => {
    const state = def.init()
    expect(apply(state, snap({ activity: 'running', cancellable: true }))).toBe(state)
    expect(apply(state, record('child', { kind: 'something-else' }))).toBe(state)
  })

  it('each snapshot refreshes the activity view with optional fields', () => {
    let state = def.init()
    state = apply(state, marker('ext-c1', 'def-1'))
    state = apply(
      state,
      snap({
        activity: 'running',
        cancellable: true,
        title: 'titled child',
        description: 'desc',
      }),
    )
    expect(state.harnessChild).toEqual({
      externalSessionId: 'ext-c1',
      agentDefinitionId: 'def-1',
      activity: 'running',
      cancellable: true,
      title: 'titled child',
      description: 'desc',
    })
    state = apply(
      state,
      snap({
        activity: 'idle',
        cancellable: false,
        stopReason: 'end_turn',
        error: { message: 'm', code: 'C' },
      }),
    )
    expect(state.harnessChild?.activity).toBe('idle')
    expect(state.harnessChild?.stopReason).toBe('end_turn')
    expect(state.harnessChild?.error).toEqual({ message: 'm', code: 'C' })
    // Optional fields absent from this snapshot are simply absent.
    expect(state.harnessChild?.title).toBeUndefined()
  })

  it('is referentially stable when a snapshot changes nothing', () => {
    let state = def.init()
    state = apply(state, marker('ext-c1', 'def-1'))
    state = apply(state, snap({ activity: 'running', cancellable: true }))
    const error = { message: 'm' }
    const errored = apply(state, snap({ activity: 'idle', cancellable: false, error }))
    expect(apply(errored, snap({ activity: 'idle', cancellable: false, error }))).toBe(errored)
    // A snapshot without an activity folds to nothing.
    expect(apply(errored, snap({ cancellable: true }))).toBe(errored)
  })
})
