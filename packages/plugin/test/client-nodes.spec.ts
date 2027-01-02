/**
 * Coverage for the `ConversationNodeDefinition`s in `src/client/nodes.ts`:
 * match identity, start/update folds, and the chat-node payloads
 * `buildViewNode` materializes — including the healthy-state suppression of
 * runtime notices. Fabricated envelopes and contexts only; no assembler.
 */

import { describe, expect, it } from 'vitest'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ConversationContextReader,
  ConversationLocation,
  ConversationMatch,
  ConversationNodeContext,
  ConversationStartMatch,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  EXTERNAL_NODE_DEFINITIONS,
  externalMessageDefinition,
  externalPlanDefinition,
  externalReasoningDefinition,
  externalSessionMessageDefinition,
  externalStatusDefinition,
  externalToolDefinition,
  externalTurnNoticeDefinition,
} from '../src/client/nodes.ts'
import { RECORD_PREFIX } from '../src/client/wire.ts'
import type { ObservedToolCall, RuntimeEvent } from '../src/client/wire.ts'

function recordEvent(kind: string, seq: number, data?: unknown): SessionEventLike {
  return {
    type: `${RECORD_PREFIX}${kind}`,
    seq,
    time: seq * 1000,
    ...(data === undefined ? {} : { data }),
  } as unknown as SessionEventLike
}

function outputEvent(event: RuntimeEvent, seq: number, stream?: string): SessionEventLike {
  return recordEvent('output', seq, {
    event,
    ...(stream === undefined ? {} : { stream }),
  })
}

const TEXT = (text: string) => ({ type: 'text' as const, text })
const UNRESOLVED = { kind: 'unresolved' } as const
const NO_READER = {} as ConversationContextReader

function startMatch(event: SessionEventLike): ConversationStartMatch {
  return { event, role: 'start', location: UNRESOLVED }
}

function updateMatch(event: SessionEventLike): ConversationMatch {
  return { event, role: 'update', location: UNRESOLVED }
}

/** Context with no folded state; `location` defaults to unresolved. */
function contextFor(location?: ConversationLocation): ConversationNodeContext<never> {
  const match =
    location === undefined ? undefined : { event: recordEvent('output', 0), role: 'start' as const, location }
  return {
    key: 'k1',
    kind: 'external-agent/test',
    id: 'id-1',
    matches: match === undefined ? [] : [match],
    start: match,
    state: undefined,
    current: new Map(),
  }
}

/** Context carrying a folded state (the `update` contract requires it). */
function contextWithState<State>(
  state: State,
  location?: ConversationLocation,
): ConversationNodeContext<State> & { readonly state: State } {
  const match =
    location === undefined ? undefined : { event: recordEvent('output', 0), role: 'start' as const, location }
  return {
    key: 'k1',
    kind: 'external-agent/test',
    id: 'id-1',
    matches: match === undefined ? [] : [match],
    start: match,
    state,
    current: new Map(),
  }
}

/** A turn location whose turn is still open (drives `streaming: true`). */
const OPEN_TURN = {
  kind: 'turn',
  turn: { status: 'open' },
} as unknown as ConversationLocation

/** A turn location whose turn closed with the given end reason. */
function closedTurn(reason?: {
  readonly kind: string
  readonly error?: { readonly message?: string }
}): ConversationLocation {
  return {
    kind: 'turn',
    turn: {
      status: 'closed',
      ...(reason === undefined ? {} : { end: { data: { reason } } }),
    },
  } as unknown as ConversationLocation
}

const call = (over: Partial<ObservedToolCall> = {}): ObservedToolCall => ({
  id: 'call-9',
  title: 'Edit file',
  kind: 'edit',
  status: 'in-progress',
  origin: 'harness-native',
  content: [{ type: 'diff', path: 'a.ts', newText: 'x' }],
  locations: [{ path: 'a.ts' }],
  ...over,
})

describe('delta definitions (message + reasoning)', () => {
  const msgEvent = outputEvent(
    { type: 'message.delta', role: 'assistant', turnId: 't1', messageId: 'm1', content: TEXT('Hel') },
    3,
    'msg-stream',
  )

  it('message: match → start → update → view node', () => {
    expect(externalMessageDefinition.match(msgEvent)).toEqual({ id: 'msg:msg-stream', role: 'start' })
    const state = externalMessageDefinition.start(contextFor(), startMatch(msgEvent), NO_READER)
    expect(state.text).toBe('Hel')
    const later = outputEvent(
      { type: 'message.delta', role: 'assistant', content: TEXT('lo') },
      4,
      'msg-stream',
    )
    const updated = externalMessageDefinition.update(contextWithState(state), updateMatch(later))
    expect(updated.text).toBe('Hello')
    const node = externalMessageDefinition.buildViewNode!(contextWithState(updated, OPEN_TURN))
    expect(node).toMatchObject({
      kind: 'external-message',
      target: 'chat',
      anchorSeq: 3 - 0.1,
      visibility: 'visible',
    })
    expect(node?.data).toMatchObject({
      text: 'Hello',
      role: 'assistant',
      streaming: true,
      turnId: 't1',
      messageId: 'm1',
    })
  })

  it('reasoning: emits the reasoning kind without a role', () => {
    const event = outputEvent({ type: 'reasoning.delta', content: TEXT('hmm') }, 5, 'rs')
    expect(externalReasoningDefinition.match(event)).toEqual({ id: 'rsn:rs', role: 'start' })
    const state = externalReasoningDefinition.start(contextFor(), startMatch(event), NO_READER)
    const node = externalReasoningDefinition.buildViewNode!(contextWithState(state))
    expect(node?.kind).toBe('external-reasoning')
    expect(node?.data).toMatchObject({ text: 'hmm', streaming: false })
    expect(node?.data).not.toHaveProperty('role')
  })

  it('rejects foreign events at match time', () => {
    expect(externalMessageDefinition.match(recordEvent('status', 1))).toBeNull()
    expect(
      externalReasoningDefinition.match(
        outputEvent({ type: 'message.delta', role: 'user', content: TEXT('x') }, 2, 's'),
      ),
    ).toBeNull()
  })
})

describe('tool definition', () => {
  it('anchors one node per call id and replaces snapshots', () => {
    const event = outputEvent({ type: 'tool.observed', turnId: 't1', call: call() }, 10)
    expect(externalToolDefinition.match(event)).toEqual({ id: 'call:call-9', role: 'start' })
    const state = externalToolDefinition.start(contextFor(), startMatch(event), NO_READER)
    const done = outputEvent({ type: 'tool.observed', call: call({ status: 'completed' }) }, 11)
    const updated = externalToolDefinition.update(contextWithState(state), updateMatch(done))
    const node = externalToolDefinition.buildViewNode!(contextWithState(updated))
    expect(node?.kind).toBe('external-tool')
    expect(node).toMatchObject({ anchorSeq: 10 - 0.1 })
    expect(node?.data).toMatchObject({ call: { id: 'call-9', status: 'completed' } })
  })
})

describe('tool stopped flag', () => {
  const event = outputEvent({ type: 'tool.observed', turnId: 't1', call: call() }, 10)

  it('marks an unsettled call stopped only when its turn is closed', () => {
    const state = externalToolDefinition.start(contextFor(), startMatch(event), NO_READER)
    const closed = externalToolDefinition.buildViewNode!(
      contextWithState(state, closedTurn({ kind: 'aborted' })),
    )
    expect(closed?.data).toMatchObject({ stopped: true })
    const open = externalToolDefinition.buildViewNode!(contextWithState(state, OPEN_TURN))
    expect(open?.data).toMatchObject({ stopped: false })
    const unresolved = externalToolDefinition.buildViewNode!(contextWithState(state))
    expect(unresolved?.data).toMatchObject({ stopped: false })
  })

  it('never marks a settled call stopped', () => {
    const settled = outputEvent({ type: 'tool.observed', call: call({ status: 'completed' }) }, 10)
    const state = externalToolDefinition.start(contextFor(), startMatch(settled), NO_READER)
    const node = externalToolDefinition.buildViewNode!(
      contextWithState(state, closedTurn({ kind: 'aborted' })),
    )
    expect(node?.data).toMatchObject({ stopped: false })
  })
})

describe('plan definition', () => {
  it('keeps one node per turn and emits the latest snapshot', () => {
    const entries = [{ content: 'a', priority: 'high' as const, status: 'pending' as const }]
    const event = outputEvent({ type: 'plan.updated', turnId: 't7', entries }, 20)
    expect(externalPlanDefinition.match(event)).toEqual({ id: 'plan:t7', role: 'start' })
    const state = externalPlanDefinition.start(contextFor(), startMatch(event), NO_READER)
    const node = externalPlanDefinition.buildViewNode!(contextWithState(state))
    expect(node?.kind).toBe('external-plan')
    expect(node?.data).toMatchObject({ turnId: 't7' })
    expect((node?.data as { entries: unknown[] } | undefined)?.entries).toHaveLength(1)
  })
})

describe('notice definitions', () => {
  it('turn-notice: only non-completed outcomes produce a node', () => {
    const cancelled = recordEvent('turn', 30, {
      event: { type: 'turn.ended', turnId: 't1', outcome: { kind: 'cancelled' } },
    })
    expect(externalTurnNoticeDefinition.match(cancelled)).toEqual({ id: 'turn-end:t1', role: 'start' })
    const state = externalTurnNoticeDefinition.start(contextFor(), startMatch(cancelled), NO_READER)
    const node = externalTurnNoticeDefinition.buildViewNode!(contextWithState(state))
    expect(node?.kind).toBe('external-notice')
    expect(node?.data).toMatchObject({ kind: 'turn', turnId: 't1' })

    const completed = recordEvent('turn', 31, {
      event: { type: 'turn.ended', turnId: 't2', outcome: { kind: 'completed' } },
    })
    expect(externalTurnNoticeDefinition.match(completed)).toBeNull()
  })

  it('turn-notice: error outcomes defer to the native row while the turn is open or natively closed', () => {
    const failedTurn = recordEvent('turn', 32, {
      event: {
        type: 'turn.ended',
        turnId: 't3',
        outcome: { kind: 'failed', failure: { code: 'RUNTIME_FAILED', message: 'boom' } },
      },
    })
    const state = externalTurnNoticeDefinition.start(contextFor(), startMatch(failedTurn), NO_READER)
    expect(externalTurnNoticeDefinition.buildViewNode!(contextWithState(state, OPEN_TURN))).toBeNull()
    for (const kind of ['error', 'max-tokens', 'interrupted']) {
      expect(
        externalTurnNoticeDefinition.buildViewNode!(contextWithState(state, closedTurn({ kind }))),
      ).toBeNull()
    }
    const kept = externalTurnNoticeDefinition.buildViewNode!(
      contextWithState(state, closedTurn({ kind: 'aborted' })),
    )
    expect(kept?.kind).toBe('external-notice')
    expect(externalTurnNoticeDefinition.buildViewNode!(contextWithState(state))?.kind).toBe('external-notice')
  })

  it('turn-notice: cancelled renders regardless of the turn location', () => {
    const cancelled = recordEvent('turn', 33, {
      event: { type: 'turn.ended', turnId: 't4', outcome: { kind: 'cancelled' } },
    })
    const state = externalTurnNoticeDefinition.start(contextFor(), startMatch(cancelled), NO_READER)
    expect(externalTurnNoticeDefinition.buildViewNode!(contextWithState(state, OPEN_TURN))?.kind).toBe(
      'external-notice',
    )
    expect(
      externalTurnNoticeDefinition.buildViewNode!(contextWithState(state, closedTurn({ kind: 'aborted' })))
        ?.kind,
    ).toBe('external-notice')
  })

  it('status: healthy states emit nothing, failures emit a runtime notice', () => {
    const healthy = recordEvent('status', 40, { event: { type: 'session.state', state: 'running' } })
    expect(externalStatusDefinition.match(healthy)).toEqual({ id: 'runtime-status', role: 'start' })
    const healthyState = externalStatusDefinition.start(contextFor(), startMatch(healthy), NO_READER)
    expect(externalStatusDefinition.buildViewNode!(contextWithState(healthyState))).toBeNull()

    const failed = recordEvent('status', 41, {
      event: {
        type: 'session.state',
        state: 'failed',
        failure: { code: 'RUNTIME_FAILED', message: 'harness died' },
      },
    })
    const failedState = externalStatusDefinition.update(contextWithState(healthyState), updateMatch(failed))
    const node = externalStatusDefinition.buildViewNode!(contextWithState(failedState))
    expect(node?.kind).toBe('external-notice')
    expect(node?.data).toMatchObject({ kind: 'runtime', state: 'failed' })
    expect((node?.data as { failure?: { code: string } } | undefined)?.failure?.code).toBe('RUNTIME_FAILED')
  })
})

describe('registry surface', () => {
  it('exports seven definitions covering every emitted chat kind', () => {
    expect(EXTERNAL_NODE_DEFINITIONS).toHaveLength(7)
    for (const def of EXTERNAL_NODE_DEFINITIONS) {
      expect(def.target).toBe('chat')
      expect(def.kind.startsWith('external-agent/')).toBe(true)
    }
  })
})

describe('externalSessionMessageDefinition (ADR-0016)', () => {
  const sessionMessage = (
    messageId: string,
    seq: number,
    extra: Record<string, unknown> = {},
  ): SessionEventLike =>
    outputEvent(
      {
        type: 'session.message',
        messageId,
        senderId: 'root-1',
        recipientId: 'child-1',
        content: [{ type: 'text', text: 'hello child' }],
        update: 'replace',
        ...extra,
      } as RuntimeEvent,
      seq,
    )

  it('matches by messageId and never collides across messages', () => {
    const a = externalSessionMessageDefinition.match(sessionMessage('m1', 1))
    const b = externalSessionMessageDefinition.match(sessionMessage('m2', 2))
    expect(a?.id).toBe('sesmsg:m1')
    expect(b?.id).toBe('sesmsg:m2')
    expect(
      externalSessionMessageDefinition.match(recordEvent('output', 3, { event: { type: 'message.delta' } })),
    ).toBeNull()
  })

  it('start folds text and attribution into the view node', () => {
    const match = startMatch(sessionMessage('m1', 5))
    const state = externalSessionMessageDefinition.start(contextFor(), match as never, NO_READER)
    const view = externalSessionMessageDefinition.buildViewNode!(contextWithState(state) as never)
    expect(view?.kind).toBe('external-session-message')
    expect(view).toMatchObject({ groupTree: 'turn' })
    const data = view?.data as { text: string; senderId?: string; recipientId?: string }
    expect(data.text).toBe('hello child')
    expect(data.senderId).toBe('root-1')
    expect(data.recipientId).toBe('child-1')
  })

  it('append updates continue the text; replace updates start over', () => {
    const start = externalSessionMessageDefinition.start(
      contextFor() as never,
      startMatch(sessionMessage('m1', 5)) as never,
      NO_READER,
    )
    const appended = externalSessionMessageDefinition.update(
      contextWithState(start) as never,
      updateMatch(
        sessionMessage('m1', 6, {
          content: [{ type: 'text', text: ' — more' }],
          update: 'append',
          senderId: undefined,
          recipientId: undefined,
        }),
      ) as never,
    )
    expect(appended.text).toBe('hello child — more')
    // Attribution persists across chunks that omit it.
    expect(appended.senderId).toBe('root-1')
    const replaced = externalSessionMessageDefinition.update(
      contextWithState(appended) as never,
      updateMatch(
        sessionMessage('m1', 7, { content: [{ type: 'text', text: 'fresh' }], update: 'replace' }),
      ) as never,
    )
    expect(replaced.text).toBe('fresh')
  })

  it('is registered in EXTERNAL_NODE_DEFINITIONS', () => {
    expect(EXTERNAL_NODE_DEFINITIONS).toContain(externalSessionMessageDefinition)
  })
})

describe('runtime notice dedupe', () => {
  const failed = recordEvent('status', 50, {
    event: {
      type: 'session.state',
      state: 'failed',
      failure: { code: 'RUNTIME_FAILED', message: 'harness died' },
    },
  })

  it('suppresses the runtime row when the closed turn carries the same error message', () => {
    const state = externalStatusDefinition.start(contextFor(), startMatch(failed), NO_READER)
    const same = closedTurn({ kind: 'error', error: { message: 'harness died' } })
    expect(externalStatusDefinition.buildViewNode!(contextWithState(state, same))).toBeNull()
    const different = closedTurn({ kind: 'error', error: { message: 'something else' } })
    expect(externalStatusDefinition.buildViewNode!(contextWithState(state, different))?.kind).toBe(
      'external-notice',
    )
    expect(externalStatusDefinition.buildViewNode!(contextWithState(state))?.kind).toBe('external-notice')
  })

  it('suppresses the runtime row while the owning turn is still open', () => {
    const state = externalStatusDefinition.start(contextFor(), startMatch(failed), NO_READER)
    // A red row here would only flash ahead of the native turn-error row the
    // Host is about to close the turn with.
    expect(externalStatusDefinition.buildViewNode!(contextWithState(state, OPEN_TURN))).toBeNull()
    // Closed with a non-error reason, or never located into a turn: still shown.
    expect(
      externalStatusDefinition.buildViewNode!(contextWithState(state, closedTurn({ kind: 'aborted' })))?.kind,
    ).toBe('external-notice')
    expect(externalStatusDefinition.buildViewNode!(contextWithState(state))?.kind).toBe('external-notice')
  })
})
