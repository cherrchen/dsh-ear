/**
 * Unit tests for the delegation ledger (ADR-0015): fold rules, task-state
 * transitions, truncation caps, the interrupted-on-restart contract, and
 * the veto-facing ticket lookup.
 */

import { describe, expect, it } from 'vitest'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  DELEGATION_MESSAGE_CAP,
  DELEGATION_OUTPUT_CAP,
  DelegationLedger,
  capDelegationText,
  delegationPromptHash,
} from '../../src/subagents/ledger.ts'
import type { ExternalDelegationRecord } from '../../src/persistence/plugin-records.ts'

/** One durable delegation record event as the store would replay it. */
function eventOf(record: ExternalDelegationRecord, seq: number): SessionEvent {
  return {
    type: 'plugin:dsh-ear/delegation',
    seq,
    time: seq * 1000,
    data: record,
    ignorable: true,
  } as unknown as SessionEvent
}

/** A minimal session stand-in whose durable log is exactly `events`. */
function sessionWith(events: readonly SessionEvent[]): Session {
  return {
    id: 's-parent',
    ownEvents: () => events[Symbol.iterator](),
  } as unknown as Session
}

function requested(
  childId: string,
  extra?: Partial<Extract<ExternalDelegationRecord, { kind: 'requested' }>>,
) {
  return {
    kind: 'requested',
    childId,
    label: 'task label',
    promptHash: 'hash-1',
    ...extra,
  } as const satisfies ExternalDelegationRecord
}

describe('capDelegationText', () => {
  it('passes short text through unflagged', () => {
    expect(capDelegationText('hello', 10)).toEqual({ text: 'hello', truncated: false })
  })

  it('caps overlong text and flags it', () => {
    const result = capDelegationText('x'.repeat(100), 10)
    expect(result.text).toHaveLength(10)
    expect(result.truncated).toBe(true)
  })
})

describe('delegationPromptHash', () => {
  it('is stable per payload and distinct across payloads', () => {
    expect(delegationPromptHash('abc')).toBe(delegationPromptHash('abc'))
    expect(delegationPromptHash('abc')).not.toBe(delegationPromptHash('abd'))
  })
})

describe('DelegationLedger.apply', () => {
  it('tracks access records as the current enabled state', () => {
    const ledger = new DelegationLedger()
    expect(ledger.enabled).toBe(false)
    ledger.apply({ kind: 'access', enabled: true })
    expect(ledger.enabled).toBe(true)
    ledger.apply({ kind: 'access', enabled: false })
    expect(ledger.enabled).toBe(false)
  })

  it('opens a starting ticket on requested and moves to running on started', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1', { requestId: 'req-1', name: 'alpha' }))
    const task = ledger.get('child-1')
    expect(task?.state).toBe('starting')
    expect(task?.requestId).toBe('req-1')
    ledger.apply({ kind: 'started', childId: 'child-1', name: 'alpha-1' })
    expect(ledger.get('child-1')?.state).toBe('running')
    expect(ledger.get('child-1')?.name).toBe('alpha-1')
  })

  it('settles a running ticket with its output', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1'))
    ledger.apply({ kind: 'started', childId: 'child-1', name: 'n' })
    ledger.apply({ kind: 'settled', childId: 'child-1', stopReason: 'completed', output: 'done' })
    const task = ledger.get('child-1')
    expect(task?.state).toBe('completed')
    expect(task?.output).toBe('done')
    expect(task?.stopReason).toBe('completed')
  })

  it('maps the aborted stop reason to cancelled', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1'))
    ledger.apply({ kind: 'settled', childId: 'child-1', stopReason: 'aborted', output: '' })
    expect(ledger.get('child-1')?.state).toBe('cancelled')
  })

  it('maps unknown stop reasons to failed', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1'))
    ledger.apply({ kind: 'settled', childId: 'child-1', stopReason: 'error', output: '', diagnostic: 'boom' })
    const task = ledger.get('child-1')
    expect(task?.state).toBe('failed')
    expect(task?.diagnostic).toBe('boom')
  })

  it('a start failure closes only a starting ticket and permanently unregisters the child', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1'))
    expect(ledger.isRegisteredChild('child-1')).toBe(true)
    ledger.apply({ kind: 'failed', childId: 'child-1', error: 'no capacity', code: 'CAPACITY' })
    const task = ledger.get('child-1')
    expect(task?.state).toBe('failed')
    expect(task?.error).toBe('no capacity')
    expect(task?.code).toBe('CAPACITY')
    expect(ledger.isRegisteredChild('child-1')).toBe(false)
  })

  it('ignores a failure record for a child that already started', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1'))
    ledger.apply({ kind: 'started', childId: 'child-1', name: 'n' })
    ledger.apply({ kind: 'failed', childId: 'child-1', error: 'late' })
    expect(ledger.get('child-1')?.state).toBe('running')
    expect(ledger.get('child-1')?.error).toBeUndefined()
  })

  it('a later settled record updates the latest result (native-UI follow-up)', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1'))
    ledger.apply({ kind: 'settled', childId: 'child-1', stopReason: 'completed', output: 'first' })
    ledger.apply({ kind: 'settled', childId: 'child-1', stopReason: 'completed', output: 'second' })
    expect(ledger.get('child-1')?.output).toBe('second')
    expect(ledger.list()).toHaveLength(1)
  })

  it('collects child messages in arrival order, unread', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1'))
    ledger.apply({ kind: 'message', childId: 'child-1', text: 'one' })
    ledger.apply({ kind: 'message', childId: 'child-1', text: 'two' })
    const messages = ledger.get('child-1')?.messages
    expect(messages?.map((message) => message.text)).toEqual(['one', 'two'])
    expect(messages?.every((message) => !message.read)).toBe(true)
  })

  it('re-flags oversize historical output on read', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1'))
    ledger.apply({
      kind: 'settled',
      childId: 'child-1',
      stopReason: 'completed',
      output: 'x'.repeat(DELEGATION_OUTPUT_CAP + 10),
    })
    expect(ledger.get('child-1')?.truncated).toBe(true)
  })

  it('re-flags oversize historical messages on read', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-1'))
    ledger.apply({ kind: 'message', childId: 'child-1', text: 'x'.repeat(DELEGATION_MESSAGE_CAP + 10) })
    const message = ledger.get('child-1')?.messages[0]
    expect(message?.truncated).toBe(true)
    expect(message?.text).toHaveLength(DELEGATION_MESSAGE_CAP)
  })

  it('keeps first-request order in the task list', () => {
    const ledger = new DelegationLedger()
    ledger.apply(requested('child-2'))
    ledger.apply(requested('child-1'))
    expect(ledger.list().map((task) => task.childId)).toEqual(['child-2', 'child-1'])
  })

  it('ignores records for unknown children', () => {
    const ledger = new DelegationLedger()
    ledger.apply({ kind: 'started', childId: 'ghost', name: 'n' })
    ledger.apply({ kind: 'settled', childId: 'ghost', stopReason: 'completed', output: 'x' })
    ledger.apply({ kind: 'message', childId: 'ghost', text: 'x' })
    expect(ledger.get('ghost')).toBeUndefined()
    expect(ledger.list()).toHaveLength(0)
  })
})

describe('DelegationLedger.fold', () => {
  it('rebuilds the exact task table from durable records', () => {
    const records: ExternalDelegationRecord[] = [
      { kind: 'access', enabled: true },
      requested('child-1', { requestId: 'r1' }),
      { kind: 'started', childId: 'child-1', name: 'alpha' },
      { kind: 'settled', childId: 'child-1', stopReason: 'completed', output: 'result' },
    ]
    const ledger = DelegationLedger.fold(
      sessionWith(records.map((record, index) => eventOf(record, index + 1))),
    )
    expect(ledger.enabled).toBe(true)
    const task = ledger.get('child-1')
    expect(task?.state).toBe('completed')
    expect(task?.output).toBe('result')
    expect(task?.name).toBe('alpha')
  })

  it('marks still-open tickets interrupted at restart', () => {
    const records: ExternalDelegationRecord[] = [
      requested('child-open'),
      { kind: 'started', childId: 'child-open', name: 'n' },
      requested('child-never-started'),
    ]
    const ledger = DelegationLedger.fold(
      sessionWith(records.map((record, index) => eventOf(record, index + 1))),
    )
    expect(ledger.get('child-open')?.state).toBe('interrupted')
    expect(ledger.get('child-never-started')?.state).toBe('interrupted')
  })

  it('an interrupted ticket is still a registered child for the veto', () => {
    const ledger = DelegationLedger.fold(
      sessionWith([
        eventOf(requested('child-1'), 1),
        eventOf({ kind: 'started', childId: 'child-1', name: 'n' }, 2),
      ]),
    )
    expect(ledger.isRegisteredChild('child-1')).toBe(true)
  })

  it('an unreadable log yields an empty ledger', () => {
    const session = {
      id: 's-x',
      ownEvents: () => {
        throw new Error('log gone')
      },
    } as unknown as Session
    const ledger = DelegationLedger.fold(session)
    expect(ledger.enabled).toBe(false)
    expect(ledger.list()).toHaveLength(0)
  })

  it('a log that dies mid-fold surfaces nothing — not even a stale access grant', () => {
    const events = [eventOf({ kind: 'access', enabled: true }, 1), eventOf(requested('child-1'), 2)]
    const session = {
      id: 's-corrupt',
      ownEvents: () => {
        let index = 0
        return {
          next: () => {
            index += 1
            if (index === 1) return { value: events[0], done: false }
            throw new Error('log corrupt mid-read')
          },
          [Symbol.iterator]() {
            return this
          },
        }
      },
    } as unknown as Session
    const ledger = DelegationLedger.fold(session)
    // The access record WAS read before the corruption — and must still not
    // surface: partial folds are never honest.
    expect(ledger.enabled).toBe(false)
    expect(ledger.list()).toHaveLength(0)
  })

  it('skips foreign plugin records', () => {
    const foreign = {
      type: 'plugin:dsh-ear/binding',
      seq: 1,
      time: 1,
      data: { binding: {} },
      ignorable: true,
    } as unknown as SessionEvent
    const ledger = DelegationLedger.fold(
      sessionWith([foreign, eventOf({ kind: 'access', enabled: true }, 2)]),
    )
    expect(ledger.enabled).toBe(true)
  })
})
