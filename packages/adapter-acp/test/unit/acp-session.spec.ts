/**
 * `AcpSession` unit tests: the live-session capability refinement that only
 * real `usage.reported` updates may trigger — replayed history on the load
 * path is not evidence.
 */

import { describe, expect, it } from 'vitest'
import type { RuntimeEvent } from '@dsh-ear/contracts'
import { brandId } from '@dsh-ear/contracts'
import { AcpSession } from '../../src/session/acp-session.ts'
import { mapAgentCapabilities } from '../../src/protocol/capabilities.ts'

function harness() {
  const events: { event: RuntimeEvent; replay?: true }[] = []
  const session = new AcpSession({
    host: {
      request: async <T>() => {
        throw new Error('unused') as unknown as T
      },
      notify: async () => {},
      isClosed: false,
    },
    sessionId: 's-1',
    sink: {
      emit: (event: RuntimeEvent, options?: { replay?: true }) =>
        events.push({ event, replay: options?.replay }),
      requestPermission: async () => ({ kind: 'cancelled' as const }),
    },
    capabilities: mapAgentCapabilities(undefined),
    configOptions: [],
    closeSupported: false,
  })
  return { session, events }
}

const USAGE_UPDATE = {
  sessionUpdate: 'usage_update',
  used: 1200,
  size: 200000,
  cost: { amount: 0.01, currency: 'USD' },
} as const

describe('AcpSession usage capability refinement', () => {
  it('claims usageReporting only after a live usage.reported', () => {
    const { session, events } = harness()
    expect(session.capabilities.usageReporting?.supported).toBe(false)
    session.emitUpdate(USAGE_UPDATE)
    expect(events).toHaveLength(1)
    expect(events[0]?.event.type).toBe('usage.reported')
    expect(session.capabilities.usageReporting?.supported).toBe(true)
  })

  it('does not claim usageReporting from replayed history', () => {
    const { session } = harness()
    session.setReplaying(true)
    session.emitUpdate(USAGE_UPDATE)
    expect(session.capabilities.usageReporting?.supported).toBe(false)
  })
})

describe('AcpSession child sessions (ADR-0016)', () => {
  function childHarness() {
    const events: { event: RuntimeEvent; replay?: true }[] = []
    const warnings: string[] = []
    const notifications: { method: string; params: unknown }[] = []
    const session = new AcpSession({
      host: {
        request: async <T>() => {
          throw new Error('unused') as unknown as T
        },
        notify: async (method: string, params: unknown) => {
          notifications.push({ method, params })
        },
        isClosed: false,
        claimChildSession: () => true,
        warn: (message: string) => warnings.push(message),
      } as never,
      sessionId: 'root-1',
      sink: {
        emit: (event: RuntimeEvent, options?: { replay?: true }) =>
          events.push({ event, replay: options?.replay }),
        requestPermission: async () => ({ kind: 'cancelled' as const }),
      },
      capabilities: mapAgentCapabilities(undefined),
      configOptions: [],
      closeSupported: false,
    })
    return { session, events, warnings, notifications }
  }

  const announce = {
    sessionUpdate: 'subagent_update',
    sessionId: 'c1',
    title: 'child',
    state: { state: 'running' },
    capabilities: { cancel: {} },
  } as const

  it('claims childSessions only after a live subagent_update', () => {
    const { session } = childHarness()
    expect(session.capabilities.session.childSessions?.supported).not.toBe(true)
    session.emitUpdate(announce as never)
    expect(session.capabilities.session.childSessions?.supported).toBe(true)
  })

  it('does not claim childSessions from replayed announcements', () => {
    const { session } = childHarness()
    session.setReplaying(true)
    session.emitUpdate(announce as never)
    expect(session.capabilities.session.childSessions?.supported).not.toBe(true)
  })

  it('emits child-session.updated snapshots for announcements', () => {
    const { session, events } = childHarness()
    session.emitUpdate(announce as never)
    expect(events).toHaveLength(1)
    expect(events[0]?.event.type).toBe('child-session.updated')
  })

  it('wraps child content as child-session.event through the child projection', () => {
    const { session, events } = childHarness()
    session.emitUpdate(announce as never)
    session.emitChildUpdate('c1', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'child text' },
    } as never)
    const wrapped = events.filter(({ event }) => event.type === 'child-session.event')
    expect(wrapped).toHaveLength(1)
  })

  it('drops traffic for unannounced children with a warning', () => {
    const { session, events, warnings } = childHarness()
    session.emitChildUpdate('c-unknown', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'rogue' },
    } as never)
    expect(events).toHaveLength(0)
    expect(warnings.some((w) => w.includes('unannounced'))).toBe(true)
  })

  it('routes nested subagent_update with the child as enclosing parent', () => {
    const { session, events } = childHarness()
    session.emitUpdate(announce as never)
    session.emitChildUpdate('c1', {
      sessionUpdate: 'subagent_update',
      sessionId: 'g1',
      state: { state: 'running' },
    } as never)
    const nested = events.find(
      ({ event }) =>
        event.type === 'child-session.updated' &&
        String((event as never as { child: { id: string } }).child.id) === 'g1',
    )
    expect(nested).toBeDefined()
    const nestedEvent = nested?.event as never as { child: { parentId: string } }
    expect(String(nestedEvent.child.parentId)).toBe('c1')
  })

  it('cancelChildSession sends session/cancel carrying the child id', async () => {
    const { session, notifications } = childHarness()
    session.emitUpdate(announce as never)
    await session.cancelChildSession('c1' as never)
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.method).toBe('session/cancel')
    const params = notifications[0]?.params as { sessionId: string }
    expect(params.sessionId).toBe('c1')
  })

  it('child available_commands_update never surfaces', () => {
    const { session, events } = childHarness()
    session.emitUpdate(announce as never)
    session.emitChildUpdate('c1', {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'x', description: 'y' }],
    } as never)
    expect(events.filter(({ event }) => event.type === 'commands.updated')).toHaveLength(0)
  })
})

describe('AcpSession prompt outcomes and lifecycle surface', () => {
  function promptHarness(
    options: {
      stopReason?: string
      requestError?: Error
      isClosed?: boolean
      closeDuringRequest?: boolean
    } = {},
  ) {
    const events: { event: RuntimeEvent; replay?: true }[] = []
    const notifications: { method: string; params: unknown }[] = []
    const closeFailures: unknown[] = []
    let closedFlag = options.isClosed ?? false
    const session = new AcpSession({
      host: {
        request: async <T>() => {
          if (options.requestError !== undefined) {
            if (options.closeDuringRequest === true) closedFlag = true
            throw options.requestError
          }
          return { stopReason: options.stopReason ?? 'end_turn' } as T
        },
        notify: async (method: string, params: unknown) => {
          notifications.push({ method, params })
        },
        get isClosed() {
          return closedFlag
        },
        claimChildSession: () => true,
        warn: () => {},
        reportCloseFailure: (failure: unknown) => closeFailures.push(failure),
      } as never,
      sessionId: 's-1',
      sink: {
        emit: (event: RuntimeEvent, opts?: { replay?: true }) => events.push({ event, replay: opts?.replay }),
        requestPermission: async () => ({ kind: 'cancelled' as const }),
      },
      capabilities: mapAgentCapabilities(undefined),
      configOptions: [],
      closeSupported: true,
    })
    return { session, events, notifications, closeFailures }
  }

  const turn = (signal?: AbortSignal) => ({
    turnId: brandId('t-1'),
    items: [],
    signal: signal ?? new AbortController().signal,
  })

  it('maps every prompt stop reason to its honest outcome kind', async () => {
    for (const [stopReason, kind] of [
      ['end_turn', 'completed'],
      ['refusal', 'refused'],
      ['max_tokens', 'max-tokens'],
      ['max_turn_requests', 'max-turn-requests'],
    ] as const) {
      const { session } = promptHarness({ stopReason })
      const outcome = await session.prompt(turn() as never)
      expect(outcome).toEqual({ kind })
    }
  })

  it('reports a torn-down closed connection during cancel as cancelled, not failed', async () => {
    const controller = new AbortController()
    const { session } = promptHarness({
      requestError: new Error('connection dead'),
      closeDuringRequest: true,
    })
    // The connection dies underneath the in-flight turn; the user's cancel
    // is what ended it, so the outcome is cancelled, never failed.
    controller.abort()
    const outcome = await session.prompt(turn(controller.signal) as never)
    expect(outcome).toEqual({ kind: 'cancelled' })
  })

  it('reports prompt failures as failed outcomes, never throws', async () => {
    const { session } = promptHarness({ requestError: new Error('boom') })
    const outcome = await session.prompt(turn() as never)
    expect(outcome.kind).toBe('failed')
  })

  it('cancelChildSession notifies session/cancel carrying the child id', async () => {
    const { session, notifications } = promptHarness()
    session.emitUpdate({
      sessionUpdate: 'subagent_update',
      sessionId: 'child-9',
      title: 'cancellable child',
      state: { state: 'running' },
      capabilities: { cancel: {} },
    } as never)
    await session.cancelChildSession('child-9' as never)
    expect(notifications).toHaveLength(1)
    expect((notifications[0]!.params as { sessionId: string }).sessionId).toBe('child-9')
  })

  it('cancelChildSession refuses when the session is closed', async () => {
    const { session } = promptHarness()
    await session.close()
    await expect(session.cancelChildSession('child-9' as never)).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
  })

  it('ownsChild tracks announced children only', async () => {
    const { session } = promptHarness()
    expect(session.ownsChild('c1')).toBe(false)
    session.emitUpdate({
      sessionUpdate: 'subagent_update',
      sessionId: 'c1',
      title: 'child',
      state: { state: 'running' },
    } as never)
    expect(session.ownsChild('c1')).toBe(true)
  })

  it('awaitingReplay mirrors setReplaying', () => {
    const { session } = promptHarness()
    expect(session.awaitingReplay).toBe(false)
    session.setReplaying(true)
    expect(session.awaitingReplay).toBe(true)
  })

  it('setConfigOption refuses unknown options and mode-less sessions', async () => {
    const { session } = promptHarness()
    await expect(session.setConfigOption('nope', 'x')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(session.setConfigOption('acp.mode', 'x')).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  })

  it('close reports close failures that are not NOT_FOUND', async () => {
    const { session, closeFailures } = promptHarness({ requestError: new Error('close boom') })
    await session.close()
    expect(closeFailures).toHaveLength(1)
    // Idempotent: a second close does nothing.
    await session.close()
    expect(closeFailures).toHaveLength(1)
  })
})

describe('AcpSession replay authorization masking (ADR-0016)', () => {
  function replayHarness() {
    const events: { event: RuntimeEvent; replay?: true }[] = []
    const notifications: { method: string; params: unknown }[] = []
    const session = new AcpSession({
      host: {
        request: async <T>() => {
          throw new Error('unused') as unknown as T
        },
        notify: async (method: string, params: unknown) => {
          notifications.push({ method, params })
        },
        isClosed: false,
        claimChildSession: () => true,
        warn: () => {},
      } as never,
      sessionId: 'root-1',
      sink: {
        emit: (event: RuntimeEvent, opts?: { replay?: true }) => events.push({ event, replay: opts?.replay }),
        requestPermission: async () => ({ kind: 'cancelled' as const }),
      },
      capabilities: mapAgentCapabilities(undefined),
      configOptions: [],
      closeSupported: false,
    })
    return { session, events, notifications }
  }

  const runningCancellable = {
    sessionUpdate: 'subagent_update',
    sessionId: 'c1',
    title: 'replayed child',
    state: { state: 'running' },
    capabilities: { cancel: {} },
  } as const

  it('a live title-only patch after replay stays unconfirmed and uncancellable', () => {
    const { session, events } = replayHarness()
    // Load replay: the child WAS running with cancel advertised — history.
    session.setReplaying(true)
    session.emitUpdate(runningCancellable as never)
    session.setReplaying(false)
    // A live patch carrying only a title must not inherit the replayed
    // authorization: no cancel, no activity.
    session.emitUpdate({
      sessionUpdate: 'subagent_update',
      sessionId: 'c1',
      title: 'renamed',
    } as never)
    const last = events.at(-1)?.event as Extract<RuntimeEvent, { type: 'child-session.updated' }>
    expect(last.child.activity).toBe('unconfirmed')
    expect(last.child.cancellable).toBe(false)
    expect(last.child.title).toBe('renamed')
  })

  it('cancelChildSession refuses replayed and never-advertised children', async () => {
    const { session, notifications } = replayHarness()
    session.setReplaying(true)
    session.emitUpdate(runningCancellable as never)
    // Still replaying: refuse outright.
    await expect(session.cancelChildSession('c1' as never)).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    // After replay ends the entry holds no live authorization either.
    session.setReplaying(false)
    await expect(session.cancelChildSession('c1' as never)).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    expect(notifications).toHaveLength(0)
  })

  it('a live re-announcement re-establishes cancel honestly', async () => {
    const { session, notifications } = replayHarness()
    session.setReplaying(true)
    session.emitUpdate(runningCancellable as never)
    session.setReplaying(false)
    // The harness re-announces live with the cancel capability — only now
    // is cancellation evidence-based.
    session.emitUpdate(runningCancellable as never)
    await session.cancelChildSession('c1' as never)
    expect(notifications).toHaveLength(1)
  })

  it('childSessions capability is not claimed for dropped announcements', () => {
    const { session } = replayHarness()
    // A self-child announcement is rejected — no evidence, no capability.
    session.emitUpdate({
      sessionUpdate: 'subagent_update',
      sessionId: 'root-1',
      state: { state: 'running' },
    } as never)
    expect(session.capabilities.session.childSessions?.supported).not.toBe(true)
  })

  it('close drops every child id so nothing stale stays cancellable', async () => {
    const { session } = replayHarness()
    session.emitUpdate(runningCancellable as never)
    expect(session.ownsChild('c1')).toBe(true)
    await session.close()
    expect(session.ownsChild('c1')).toBe(false)
  })
})
