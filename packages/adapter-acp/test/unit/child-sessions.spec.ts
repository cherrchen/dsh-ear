/**
 * `ChildSessionRegistry` unit tests (ADR-0016): announce-before-use, patch
 * semantics, parent/cycle/self rejection, unknown-state mapping, replay
 * degradation, and per-child content projection.
 */

import { describe, expect, it } from 'vitest'
import type { SubagentUpdate } from '@agentclientprotocol/sdk'
import type { RuntimeEvent } from '@dsh-ear/contracts'
import { ChildSessionRegistry, projectChildUpdate } from '../../src/session/child-sessions.ts'

function harness() {
  const warnings: { message: string; details: Record<string, unknown> }[] = []
  const roots = new Set(['root-1'])
  const claimed: string[] = []
  const registry = new ChildSessionRegistry('root-1', {
    registerChild: (childId) => {
      if (roots.has(childId)) return false
      claimed.push(childId)
      return true
    },
    warn: (message, details) => warnings.push({ message, details }),
  })
  return { registry, warnings, claimed }
}

function announce(childId: string, extra: Partial<SubagentUpdate> = {}): SubagentUpdate {
  return {
    sessionUpdate: 'subagent_update',
    sessionId: childId,
    title: 'child title',
    state: { state: 'running' },
    capabilities: { cancel: {} },
    ...extra,
  } as SubagentUpdate
}

function patch(childId: string, extra: Partial<SubagentUpdate>): SubagentUpdate {
  return { sessionUpdate: 'subagent_update', sessionId: childId, ...extra } as SubagentUpdate
}

type SnapshotEvent = Extract<RuntimeEvent, { type: 'child-session.updated' }>

describe('ChildSessionRegistry announcements', () => {
  it('announces a child and emits a root-parented snapshot', () => {
    const { registry } = harness()
    const event = registry.applySubagentUpdate(announce('c1'), undefined, false) as SnapshotEvent
    expect(event.type).toBe('child-session.updated')
    expect(event.child.id).toBe('c1')
    expect(event.child.parentId).toBeUndefined()
    expect(event.child.title).toBe('child title')
    expect(event.child.activity).toBe('running')
    expect(event.child.cancellable).toBe(true)
  })

  it('nests a child under its enclosing child', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    const event = registry.applySubagentUpdate(announce('g1'), 'c1', false) as SnapshotEvent
    expect(event.child.parentId).toBe('c1')
  })

  it('rejects a child whose id is the root session', () => {
    const { registry, warnings } = harness()
    expect(registry.applySubagentUpdate(announce('root-1'), undefined, false)).toBeUndefined()
    expect(warnings[0]?.message).toMatch(/self\/cycle\/root/)
  })

  it('rejects a child whose id is a known root session', () => {
    const { registry, warnings } = harness()
    expect(registry.applySubagentUpdate(announce('root-1'), 'c1', false)).toBeUndefined()
    expect(warnings.length).toBeGreaterThan(0)
  })

  it('rejects a child announced under itself as the parent', () => {
    const { registry, warnings } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    // The update arrives ON c1 naming c1: the child cannot be its own parent.
    const event = registry.applySubagentUpdate(patch('c1', {}), 'c1', false)
    expect(event).toBeUndefined()
    expect(warnings.some((w) => /reparenting|cycle|self/.test(w.message))).toBe(true)
  })

  it('rejects cycles: a child cannot re-announce its ancestor', () => {
    const { registry, warnings } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    registry.applySubagentUpdate(announce('g1'), 'c1', false)
    // g1 announces c1 — c1 is an ancestor of g1: cycle.
    const event = registry.applySubagentUpdate(announce('c1'), 'g1', false)
    // c1 already exists with root parent, so this surfaces as a reparent rejection.
    expect(event).toBeUndefined()
    expect(warnings.some((w) => /reparenting|cycle/.test(w.message))).toBe(true)
  })

  it('rejects reparenting a known child', () => {
    const { registry, warnings } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    registry.applySubagentUpdate(announce('c2'), undefined, false)
    const event = registry.applySubagentUpdate(patch('c1', { title: 'moved' }), 'c2', false)
    expect(event).toBeUndefined()
    expect(warnings.some((w) => /reparenting/.test(w.message))).toBe(true)
    // The original title is untouched.
    expect(registry.get('c1')?.title).toBe('child title')
  })
})

describe('ChildSessionRegistry patch semantics', () => {
  it('omitted fields keep their values', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    const event = registry.applySubagentUpdate(patch('c1', {}), undefined, false) as SnapshotEvent
    expect(event.child.title).toBe('child title')
    expect(event.child.activity).toBe('running')
    expect(event.child.cancellable).toBe(true)
  })

  it('null clears title and description', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1', { description: 'desc' }), undefined, false)
    const event = registry.applySubagentUpdate(
      patch('c1', { title: null, description: null }),
      undefined,
      false,
    ) as SnapshotEvent
    expect(event.child.title).toBeUndefined()
    expect(event.child.description).toBeUndefined()
  })

  it('capabilities replace whole: a cancel-less patch drops cancellable', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    const event = registry.applySubagentUpdate(
      patch('c1', { capabilities: {} }),
      undefined,
      false,
    ) as SnapshotEvent
    expect(event.child.cancellable).toBe(false)
  })

  it('cancel requires an object value, not a truthy scalar', () => {
    const { registry } = harness()
    const event = registry.applySubagentUpdate(
      announce('c1', { capabilities: { cancel: true } }),
      undefined,
      false,
    ) as SnapshotEvent
    expect(event.child.cancellable).toBe(false)
  })

  it('null state resets to unconfirmed without inferring idle', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    const event = registry.applySubagentUpdate(
      patch('c1', { state: null }),
      undefined,
      false,
    ) as SnapshotEvent
    expect(event.child.activity).toBe('unconfirmed')
    expect(event.child.stopReason).toBeUndefined()
  })
})

describe('ChildSessionRegistry state mapping', () => {
  it('maps running/requires_action/idle/unknown', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    for (const [state, activity] of [
      ['running', 'running'],
      ['requires_action', 'requires-action'],
      ['idle', 'idle'],
      ['unknown', 'unknown'],
    ] as const) {
      const event = registry.applySubagentUpdate(
        patch('c1', { state: { state } }),
        undefined,
        false,
      ) as SnapshotEvent
      expect(event.child.activity).toBe(activity)
    }
  })

  it('keeps the raw string of an unrecognized `-`-prefixed state in details', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    const event = registry.applySubagentUpdate(
      patch('c1', { state: { state: '_impl_specific' } }),
      undefined,
      false,
    ) as SnapshotEvent
    expect(event.child.activity).toBe('unknown')
    expect((event.child as { details?: { stateRaw?: string } }).details?.stateRaw).toBe('_impl_specific')
  })

  it('idle carries stopReason and error facts verbatim', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    const event = registry.applySubagentUpdate(
      patch('c1', {
        state: { state: 'idle', stopReason: 'error', error: { code: -32603, message: 'boom' } },
      }),
      undefined,
      false,
    ) as SnapshotEvent
    expect(event.child.stopReason).toBe('error')
    expect(event.child.error).toEqual({ message: 'boom', code: '-32603' })
  })

  it('idle without stopReason claims none', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    const event = registry.applySubagentUpdate(
      patch('c1', { state: { state: 'idle' } }),
      undefined,
      false,
    ) as SnapshotEvent
    expect(event.child.activity).toBe('idle')
    expect(event.child.stopReason).toBeUndefined()
  })
})

describe('ChildSessionRegistry replay degradation', () => {
  it('replayed snapshots are unconfirmed and never cancellable', () => {
    const { registry } = harness()
    const event = registry.applySubagentUpdate(announce('c1'), undefined, true) as SnapshotEvent
    expect(event.child.activity).toBe('unconfirmed')
    expect(event.child.cancellable).toBe(false)
    expect(event.child.stopReason).toBeUndefined()
  })
})

describe('projectChildUpdate', () => {
  it('wraps content events as child-session.event', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    const entry = registry.get('c1')
    expect(entry).toBeDefined()
    const events = projectChildUpdate(entry!, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hi' },
    } as never)
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('child-session.event')
    const wrapped = events[0] as Extract<RuntimeEvent, { type: 'child-session.event' }>
    expect(String(wrapped.childId)).toBe('c1')
    expect(wrapped.event.type).toBe('message.delta')
  })

  it('never surfaces child available_commands_update', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    const entry = registry.get('c1')!
    expect(
      projectChildUpdate(entry, {
        sessionUpdate: 'available_commands_update',
        availableCommands: [],
      } as never),
    ).toHaveLength(0)
  })

  it('scopes tool calls per child: the same toolCallId never mixes', () => {
    const { registry } = harness()
    registry.applySubagentUpdate(announce('c1'), undefined, false)
    registry.applySubagentUpdate(announce('c2'), undefined, false)
    const one = registry.get('c1')!
    const two = registry.get('c2')!
    const open = {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-shared',
      title: 'tool',
      kind: 'read',
      status: 'in_progress',
    } as never
    const eventsOne = projectChildUpdate(one, open)
    const eventsTwo = projectChildUpdate(two, open)
    expect(eventsOne).toHaveLength(1)
    expect(eventsTwo).toHaveLength(1)
    // Independent projections: closing in one child does not affect the other.
    const closeOne = projectChildUpdate(one, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-shared',
      status: 'completed',
    } as never)
    expect(closeOne.length).toBeGreaterThan(0)
    const reopened = projectChildUpdate(two, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-shared',
      status: 'completed',
    } as never)
    expect(reopened.length).toBeGreaterThan(0)
  })
})
