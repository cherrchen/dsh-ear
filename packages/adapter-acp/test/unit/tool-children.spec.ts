import { describe, expect, it } from 'vitest'
import { brandId } from '@dsh-ear/contracts'
import type { ObservedToolCallId, ObservedToolCall } from '@dsh-ear/contracts'
import { ToolChildren } from '../../src/projection/tool-children.ts'

const agent = 'Antigravity ACP Server'
function tool(patch: Partial<ObservedToolCall> = {}) {
  const call: ObservedToolCall = {
    id: brandId<ObservedToolCallId>('call_42'),
    title: 'Run invoke_subagent',
    rawInput: { Prompt: 'Review changes', Role: 'Reviewer', TypeName: 'research' },
    status: 'in-progress',
    kind: 'other',
    origin: 'harness-native',
    content: [],
    locations: [],
    ...patch,
  }
  return { type: 'tool.observed' as const, call }
}

describe('tool-only delegation', () => {
  it('requires the provider, structured input and tool identity, and prefers standard children', () => {
    expect(new ToolChildren('unknown').project(tool(), false, false)).toEqual([])
    const projection = new ToolChildren(agent)
    expect(projection.project(tool({ rawInput: { Prompt: 'invoke_subagent' } }), false, false)).toEqual([])
    expect(projection.project(tool({ title: 'Run ordinary_tool' }), false, false)).toEqual([])
    expect(projection.project(tool(), false, true)).toEqual([])
  })

  it('replays task history once without granting cancellation or asserting live activity', () => {
    const projection = new ToolChildren(agent)
    const events = projection.project(tool(), true, false)
    expect(events).toMatchObject([
      { child: { title: 'Reviewer', activity: 'unconfirmed', cancellable: false } },
      { event: { type: 'session.message', content: [{ text: 'Review changes' }] } },
      { event: { type: 'tool.observed' } },
    ])
    expect(projection.project(tool({ status: 'completed' }), true, false)).toMatchObject([
      { event: { type: 'tool.observed' } },
    ])
    const done = tool({ title: 'Updated', status: 'completed' })
    expect(projection.project(done, false, true)).toMatchObject([
      { event: done },
      { child: { title: 'Reviewer', activity: 'idle', stopReason: 'end_turn', cancellable: false } },
    ])
    expect(projection.project(done, false, true)).toEqual([])
  })

  it('handles a terminal first observation without reporting a running state', () => {
    const events = new ToolChildren(agent).project(tool({ status: 'failed' }), false, false)
    expect(events[0]).toMatchObject({ child: { activity: 'unconfirmed' } })
    expect(events.at(-1)).toMatchObject({ child: { activity: 'idle', stopReason: 'error' } })
  })
})
