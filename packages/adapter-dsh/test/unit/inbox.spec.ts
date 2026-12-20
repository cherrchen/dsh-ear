/**
 * Unit tests for `ExternalInbox` (the DSH inbox contract implementation:
 * durable `agent/inbox/spliced` appends + live `agent/inbox/*` notifications)
 * and `inboxProjectionDefinition` (the fold that reconstructs pending input
 * from committed splice events, including its corruption rejection).
 */

import { describe, expect, it, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { AgentEventDispatch } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { createFakeSession, textMessage } from '../support/fakes.ts'
import { ExternalInbox, inboxProjectionDefinition, inboxProjectionSchema } from '../../src/agent/inbox.ts'

function harness() {
  const { session, inboxState, appended } = createFakeSession('inbox-test')
  const dispatch = {
    emit: vi.fn(),
    serial: vi.fn(),
    waterfall: vi.fn(),
  } as unknown as AgentEventDispatch
  const onMutation = vi.fn()
  const inbox = new ExternalInbox(() => inboxState, session, dispatch, onMutation)
  return { inbox, inboxState, appended, dispatch, onMutation }
}

function splicedEvents(appended: readonly unknown[]): {
  target: string
  start: number
  removedCount?: number
  inserted: UserMessage[]
  outcome?: string
}[] {
  return appended
    .filter((input): input is [string, never] => Array.isArray(input) && input[0] === 'agent/inbox/spliced')
    .map(([, data]) => data as never)
}

describe('ExternalInbox mutations', () => {
  it('append writes a durable splice and emits inserted', () => {
    const { inbox, inboxState, appended, dispatch, onMutation } = harness()
    const message = textMessage('hello')
    inbox.append('next-turn', message)
    expect(inboxState.queues['next-turn']).toEqual([message])
    expect(inbox.nextTurn).toEqual([message])
    expect(splicedEvents(appended)).toEqual([{ target: 'next-turn', start: 0, inserted: [message] }])
    expect(dispatch.emit).toHaveBeenCalledWith('agent/inbox/inserted', { message })
    expect(onMutation).toHaveBeenCalledTimes(1)
  })

  it('prepend inserts at position 0', () => {
    const { inbox, inboxState } = harness()
    const first = textMessage('first')
    const second = textMessage('second')
    inbox.append('next-turn', first)
    inbox.prepend('next-turn', second)
    expect(inboxState.queues['next-turn'].map((m) => m.id)).toEqual([second.id, first.id])
  })

  it('splice removes and reports discarded messages', () => {
    const { inbox, inboxState, dispatch } = harness()
    const a = textMessage('a')
    const b = textMessage('b')
    inbox.append('next-turn', a)
    inbox.append('next-turn', b)
    const removed = inbox.splice('next-turn', 0, 1, [])
    expect(removed).toEqual([a])
    expect(inboxState.queues['next-turn']).toEqual([b])
    expect(dispatch.emit).toHaveBeenCalledWith('agent/inbox/discarded', { message: a })
  })

  it('splice with negative start resolves from the end', () => {
    const { inbox, inboxState } = harness()
    const a = textMessage('a')
    const b = textMessage('b')
    inbox.append('next-turn', a)
    inbox.append('next-turn', b)
    inbox.splice('next-turn', -1, 1, [textMessage('c')])
    expect(inboxState.queues['next-turn'].map((m) => m.content[0])).toEqual([
      { type: 'text', text: 'a' },
      { type: 'text', text: 'c' },
    ])
  })

  it('a no-op splice writes nothing', () => {
    const { inbox, appended, onMutation } = harness()
    inbox.splice('next-turn', 0, 0, [])
    expect(appended).toHaveLength(0)
    expect(onMutation).not.toHaveBeenCalled()
  })

  it('rejects a duplicate pending message id across both lists', () => {
    const { inbox } = harness()
    const message = textMessage('dup')
    inbox.append('next-turn', message)
    expect(() => inbox.append('next-step', message)).toThrow(/already pending/)
  })

  it('replace and remove locate messages across both targets', () => {
    const { inbox, inboxState } = harness()
    const a = textMessage('a')
    const b = textMessage('b')
    inbox.append('next-turn', a)
    inbox.append('next-step', b)
    const replacement = textMessage('a2')
    expect(inbox.replace(a.id as never, replacement)).toBe(true)
    expect(inboxState.queues['next-turn']).toEqual([replacement])
    expect(inbox.remove(b.id as never)).toBe(true)
    expect(inboxState.queues['next-step']).toEqual([])
    expect(inbox.remove('missing' as never)).toBe(false)
    expect(inbox.replace('missing' as never, replacement)).toBe(false)
  })

  it('clear empties next-step before next-turn', () => {
    const { inbox, inboxState, appended } = harness()
    inbox.append('next-turn', textMessage('t'))
    inbox.append('next-step', textMessage('s'))
    inbox.clear()
    expect(inboxState.queues['next-turn']).toEqual([])
    expect(inboxState.queues['next-step']).toEqual([])
    const targets = splicedEvents(appended).map((splice) => splice.target)
    expect(targets.slice(-2)).toEqual(['next-step', 'next-turn'])
  })

  it('hasPending reflects either list', () => {
    const { inbox } = harness()
    expect(inbox.hasPending).toBe(false)
    inbox.append('next-step', textMessage('s'))
    expect(inbox.hasPending).toBe(true)
  })

  it('normalizes NaN splice operands with standard splice semantics', () => {
    const { inbox, inboxState, appended } = harness()
    const a = textMessage('a')
    const inserted = textMessage('inserted')
    inbox.append('next-turn', a)
    expect(inbox.splice('next-turn', Number.NaN, Number.NaN, [inserted])).toEqual([])
    expect(inboxState.queues['next-turn']).toEqual([inserted, a])
    expect(splicedEvents(appended).at(-1)).toEqual({ target: 'next-turn', start: 0, inserted: [inserted] })
  })
})

describe('ExternalInbox.claim', () => {
  it('claims all next-step input plus exactly one next-turn message', () => {
    const { inbox, inboxState, dispatch } = harness()
    const step = textMessage('step')
    const turn1 = textMessage('turn-1')
    const turn2 = textMessage('turn-2')
    inbox.append('next-step', step)
    inbox.append('next-turn', turn1)
    inbox.append('next-turn', turn2)
    const claimed = inbox.claim('next-turn', 7)
    expect(claimed).toEqual([step, turn1])
    expect(inboxState.queues['next-step']).toEqual([])
    expect(inboxState.queues['next-turn']).toEqual([turn2])
    expect(dispatch.emit).toHaveBeenCalledWith('agent/inbox/claimed', { message: step, turn: 7 })
    expect(dispatch.emit).toHaveBeenCalledWith('agent/inbox/claimed', { message: turn1, turn: 7 })
  })

  it('claim on next-step target consumes only next-step input', () => {
    const { inbox, inboxState } = harness()
    const step = textMessage('step')
    const turn = textMessage('turn')
    inbox.append('next-step', step)
    inbox.append('next-turn', turn)
    const claimed = inbox.claim('next-step', 3)
    expect(claimed).toEqual([step])
    expect(inboxState.queues['next-turn']).toEqual([turn])
  })
})

describe('ExternalInbox claim restoration', () => {
  it('returnClaims prepends an unsettled claim in order and does not duplicate it while queued', () => {
    const { inbox, inboxState, appended } = harness()
    const first = textMessage('first')
    const second = textMessage('second')
    inbox.append('next-step', first)
    inbox.append('next-step', second)
    expect(inbox.claim('next-step', 1)).toEqual([first, second])
    expect(inboxState.claim.pending).toEqual([first, second])

    inbox.returnClaims()
    expect(inbox.nextTurn).toEqual([first, second])
    expect(splicedEvents(appended).at(-1)).toEqual({
      target: 'next-turn',
      start: 0,
      inserted: [first, second],
    })

    // The durable claim remains pending until step/start; a repeated return
    // sees the same identities already queued and writes no duplicate splice.
    const eventCount = appended.length
    inbox.returnClaims()
    expect(appended).toHaveLength(eventCount)
    expect(inbox.nextTurn).toEqual([first, second])
  })

  it('clear discards the latest claim so returnClaims does not resurrect it', () => {
    const { inbox, inboxState, appended } = harness()
    inbox.append('next-turn', textMessage('cancel-before-step'))
    expect(inbox.claim('next-turn', 1)).toHaveLength(1)
    expect(inboxState.claim.pending).toHaveLength(1)

    inbox.clear()
    inbox.returnClaims()
    expect(inbox.nextTurn).toEqual([])
    expect(splicedEvents(appended)).toHaveLength(2) // admission + claim; no resurrection splice
  })

  it('restoreInterrupted prepends the interrupted batch once', () => {
    const { inbox, inboxState, appended } = harness()
    const first = textMessage('interrupted-first')
    const second = textMessage('interrupted-second')
    inboxState.claim.interrupted.push(first, second)

    inbox.restoreInterrupted()
    expect(inbox.nextTurn).toEqual([first, second])
    expect(splicedEvents(appended).at(-1)).toEqual({
      target: 'next-turn',
      start: 0,
      inserted: [first, second],
    })

    const eventCount = appended.length
    inbox.restoreInterrupted()
    expect(appended).toHaveLength(eventCount)
    expect(inbox.nextTurn).toEqual([first, second])
  })
})

describe('inboxProjectionDefinition', () => {
  const apply = inboxProjectionDefinition.apply
  const init = inboxProjectionDefinition.init

  function spliceEvent(
    seq: number,
    data: {
      target: 'next-turn' | 'next-step'
      start: number
      removedCount?: number
      inserted: UserMessage[]
      outcome?: 'canceled'
    },
  ): SessionEvent {
    return {
      type: 'agent/inbox/spliced',
      seq: seq as never,
      time: 0,
      data,
    } as unknown as SessionEvent
  }

  function lifecycleEvent(type: string, seq: number, data: unknown): SessionEvent {
    return { type, seq: seq as never, time: 0, data } as unknown as SessionEvent
  }

  it('ignores non-splice events', () => {
    const state = init()
    const event = { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } } as unknown as SessionEvent
    expect(apply(state, event)).toBe(state)
  })

  it('validates that every reconstructed pending message is an object with a string id', () => {
    const valid = textMessage('valid')
    const parseWith = (message: unknown) =>
      inboxProjectionSchema.parse({ 'next-turn': [message], 'next-step': [] })
    expect(parseWith(valid)['next-turn']).toEqual([valid])
    for (const invalid of [null, {}, { id: 42 }, 'message']) {
      expect(() => parseWith(invalid)).toThrow()
    }
  })

  it('folds splices into pending state', () => {
    let state = init()
    const a = textMessage('a')
    const b = textMessage('b')
    const s = textMessage('s')
    state = apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [a] }))
    state = apply(state, spliceEvent(1, { target: 'next-turn', start: 1, inserted: [b] }))
    state = apply(state, spliceEvent(2, { target: 'next-step', start: 0, inserted: [s] }))
    expect(state.queues['next-turn']).toEqual([a, b])
    expect(state.queues['next-step']).toEqual([s])
  })

  it('rejects a splice whose start exceeds the list', () => {
    const state = init()
    expect(() => apply(state, spliceEvent(4, { target: 'next-turn', start: 3, inserted: [] }))).toThrow(
      /invalid persisted inbox splice at session seq 4/,
    )
  })

  it('rejects removedCount running past the list end', () => {
    let state = init()
    state = apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [textMessage('a')] }))
    expect(() =>
      apply(state, spliceEvent(1, { target: 'next-turn', start: 0, removedCount: 5, inserted: [] })),
    ).toThrow(/invalid persisted inbox splice/)
  })

  it('rejects a message id pending in both lists', () => {
    let state = init()
    const a = textMessage('dup')
    state = apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [a] }))
    expect(() => apply(state, spliceEvent(1, { target: 'next-step', start: 0, inserted: [a] }))).toThrow(
      /invalid persisted inbox splice/,
    )
  })

  it('rejects a duplicate id inside one splice', () => {
    const state = init()
    const a = textMessage('dup')
    expect(() => apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [a, a] }))).toThrow(
      /invalid persisted inbox splice/,
    )
  })

  it('wire view reuses the queues object across claim-only changes', () => {
    const state = init()
    expect(inboxProjectionDefinition.wire.view(state)).toBe(state.queues)
  })

  it('records a pure removal as a pending claim and settles it at step/start', () => {
    let state = init()
    const a = textMessage('a')
    state = apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [a] }))
    state = apply(state, spliceEvent(1, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
    expect(state.queues['next-turn']).toEqual([])
    expect(state.claim.pending).toEqual([a])
    const stepStart = {
      type: 'step/start',
      seq: 2,
      time: 0,
      data: { turn: 1, step: 1 },
    } as unknown as SessionEvent
    state = apply(state, stepStart)
    expect(state.claim.pending).toEqual([])
  })

  it('an interrupted turn/end moves the pending claim to interrupted', () => {
    let state = init()
    const a = textMessage('a')
    state = apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [a] }))
    state = apply(state, spliceEvent(1, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
    const turnEnd = {
      type: 'turn/end',
      seq: 2,
      time: 0,
      data: { turn: 1, reason: { kind: 'interrupted' } },
    } as unknown as SessionEvent
    state = apply(state, turnEnd)
    expect(state.claim.pending).toEqual([])
    expect(state.claim.interrupted).toEqual([a])
  })

  it('claim lifecycle events leave a claimless state object unchanged', () => {
    const state = init()
    for (const event of [
      lifecycleEvent('step/start', 0, { turn: 1, step: 1 }),
      lifecycleEvent('turn/end', 1, { turn: 1, reason: { kind: 'completed' } }),
      lifecycleEvent('session/end-seed', 2, { inherited: true }),
      lifecycleEvent('session/end-seed', 3, { inherited: false }),
    ]) {
      expect(apply(state, event)).toBe(state)
    }
  })

  it('a completed turn/end settles the pending claim without an interrupted restore', () => {
    let state = init()
    const a = textMessage('a')
    state = apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [a] }))
    state = apply(state, spliceEvent(1, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
    state = apply(state, lifecycleEvent('turn/end', 2, { turn: 1, reason: { kind: 'completed' } }))
    expect(state.claim).toEqual({ pending: [], interrupted: [] })
  })

  it('an inherited session seed clears claims while keeping the inherited queues', () => {
    let state = init()
    const queued = textMessage('queued')
    const claimed = textMessage('claimed')
    state = apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [queued] }))
    state = apply(state, spliceEvent(1, { target: 'next-turn', start: 1, inserted: [claimed] }))
    state = apply(state, spliceEvent(2, { target: 'next-turn', start: 1, removedCount: 1, inserted: [] }))
    state = apply(state, lifecycleEvent('turn/end', 3, { turn: 1, reason: { kind: 'interrupted' } }))
    expect(state.claim.interrupted).toEqual([claimed])

    state = apply(state, lifecycleEvent('session/end-seed', 4, { inherited: true }))
    expect(state.queues['next-turn']).toEqual([queued])
    expect(state.claim).toEqual({ pending: [], interrupted: [] })
  })

  it('a canceled splice scrubs the discarded message from pending and interrupted claims', () => {
    let state = init()
    const a = textMessage('a')
    state = apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [a] }))
    state = apply(state, spliceEvent(1, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
    state = apply(state, lifecycleEvent('turn/end', 2, { turn: 1, reason: { kind: 'interrupted' } }))
    state = apply(state, spliceEvent(3, { target: 'next-turn', start: 0, inserted: [a] }))
    expect(state.queues['next-turn']).toEqual([a])
    expect(state.claim.interrupted).toEqual([a])

    state = apply(
      state,
      spliceEvent(4, { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' }),
    )
    expect(state.queues['next-turn']).toEqual([])
    expect(state.claim).toEqual({ pending: [], interrupted: [] })
  })

  it('a canceled splice keeps a claim whose identity is reinserted atomically', () => {
    let state = init()
    const a = textMessage('a')
    state = apply(state, spliceEvent(0, { target: 'next-turn', start: 0, inserted: [a] }))
    state = apply(state, spliceEvent(1, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
    state = apply(state, lifecycleEvent('turn/end', 2, { turn: 1, reason: { kind: 'interrupted' } }))
    state = apply(state, spliceEvent(3, { target: 'next-turn', start: 0, inserted: [a] }))

    state = apply(
      state,
      spliceEvent(4, { target: 'next-turn', start: 0, removedCount: 1, inserted: [a], outcome: 'canceled' }),
    )
    expect(state.queues['next-turn']).toEqual([a])
    expect(state.claim.interrupted).toEqual([a])
  })
})
