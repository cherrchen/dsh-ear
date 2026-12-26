/**
 * Unit tests for session-update projection: every SessionUpdate kind maps to
 * the right RuntimeEvent(s); tool calls merge; unknown kinds become
 * `extension` events; nothing is synthesized.
 */

import { describe, expect, it } from 'vitest'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { brandId } from '@dsh-ear/contracts'
import type { TurnId } from '@dsh-ear/contracts'
import { SessionProjection, projectSessionUpdate } from '../../src/projection/session-update.ts'

const TURN = brandId<TurnId>('turn-1')

function ctx(): SessionProjection {
  return new SessionProjection()
}

describe('message chunks', () => {
  it('maps agent_message_chunk to assistant message.delta', () => {
    const update: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'hi' },
    }
    const events = projectSessionUpdate(update, ctx())
    expect(events).toEqual([
      {
        type: 'message.delta',
        messageId: 'm1',
        role: 'assistant',
        content: { type: 'text', text: 'hi' },
      },
    ])
  })

  it('maps user_message_chunk to user message.delta', () => {
    const update: SessionUpdate = {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'echo' },
    }
    expect(projectSessionUpdate(update, ctx())).toEqual([
      { type: 'message.delta', role: 'user', content: { type: 'text', text: 'echo' } },
    ])
  })

  it('maps agent_thought_chunk to reasoning.delta', () => {
    const update: SessionUpdate = {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking' },
    }
    expect(projectSessionUpdate(update, ctx())).toEqual([
      { type: 'reasoning.delta', content: { type: 'text', text: 'thinking' } },
    ])
  })

  it('attaches the active turnId to turn-scoped events only', () => {
    const projection = ctx()
    projection.turnId = TURN
    const delta = projectSessionUpdate(
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } },
      projection,
    )
    expect(delta[0]).toMatchObject({ turnId: TURN })
    const info = projectSessionUpdate({ sessionUpdate: 'session_info_update', title: 't' }, projection)
    expect(info[0]).not.toHaveProperty('turnId')
  })
})

describe('tool calls', () => {
  it('emits a merged ObservedToolCall snapshot per update', () => {
    const projection = ctx()
    projection.turnId = TURN
    const first = projectSessionUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc1',
        title: 'Read',
        kind: 'read',
        status: 'in_progress',
        locations: [{ path: '/a.ts', line: 2 }],
        rawInput: { path: '/a.ts' },
      },
      projection,
    )
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({
      type: 'tool.observed',
      turnId: TURN,
      call: {
        id: 'tc1',
        title: 'Read',
        kind: 'read',
        status: 'in-progress',
        origin: 'harness-native',
        locations: [{ path: '/a.ts', line: 2 }],
      },
    })

    const second = projectSessionUpdate(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'body' } }],
        rawOutput: { ok: true },
      },
      projection,
    )
    const call = (second[0] as { call: Record<string, unknown> }).call
    // Merged: title/kind/locations/rawInput survive; status/content/rawOutput updated.
    expect(call).toMatchObject({
      title: 'Read',
      kind: 'read',
      status: 'completed',
      locations: [{ path: '/a.ts', line: 2 }],
      rawInput: { path: '/a.ts' },
      rawOutput: { ok: true },
    })
    expect(call['content']).toEqual([{ type: 'content', content: { type: 'text', text: 'body' } }])
  })

  it('creates a snapshot for an update with no prior tool_call', () => {
    const events = projectSessionUpdate(
      { sessionUpdate: 'tool_call_update', toolCallId: 'orphan', status: 'failed', title: 'X' },
      ctx(),
    )
    expect(events[0]).toMatchObject({
      type: 'tool.observed',
      call: { id: 'orphan', title: 'X', status: 'failed', origin: 'harness-native' },
    })
  })

  it('maps diff, terminal and session-reference tool content', () => {
    const projection = ctx()
    projectSessionUpdate(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc2',
        content: [
          { type: 'diff', path: '/f.ts', oldText: 'a', newText: 'b' },
          { type: 'terminal', terminalId: 'term-1' },
          {
            type: 'session',
            sessionId: 'other',
            sessionTitle: 'x',
            updatedAt: null,
          } as never,
        ],
      },
      projection,
    )
    const events = projectSessionUpdate(
      { sessionUpdate: 'tool_call_update', toolCallId: 'tc2', status: 'completed' },
      projection,
    )
    const call = (events[0] as { call: { content: unknown[] } }).call
    expect(call.content).toEqual([
      { type: 'diff', path: '/f.ts', oldText: 'a', newText: 'b' },
      { type: 'terminal', terminalId: 'term-1' },
      { type: 'session', sessionId: 'other' },
    ])
  })
})

describe('plans and commands', () => {
  it('maps plan entries with status translation', () => {
    const events = projectSessionUpdate(
      {
        sessionUpdate: 'plan',
        entries: [
          { content: 'step 1', priority: 'high', status: 'in_progress' },
          { content: 'step 2', priority: 'low', status: 'pending' },
        ],
      },
      ctx(),
    )
    expect(events).toEqual([
      {
        type: 'plan.updated',
        entries: [
          { content: 'step 1', priority: 'high', status: 'in-progress' },
          { content: 'step 2', priority: 'low', status: 'pending' },
        ],
      },
    ])
  })

  it('maps plan_update items to plan.updated and markdown to extension', () => {
    const projection = ctx()
    const items = projectSessionUpdate(
      {
        sessionUpdate: 'plan_update',
        plan: {
          type: 'items',
          planId: 'p1',
          entries: [{ content: 'a', priority: 'medium', status: 'completed' }],
        },
      },
      projection,
    )
    expect(items[0]).toMatchObject({ type: 'plan.updated' })
    const markdown = projectSessionUpdate(
      { sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'p1', content: '# plan' } },
      projection,
    )
    expect(markdown[0]).toMatchObject({ type: 'extension', namespace: 'acp', name: 'plan_update' })
  })

  it('maps available_commands_update', () => {
    const events = projectSessionUpdate(
      {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'review', description: 'Review code', input: { hint: '<path>' } },
          { name: 'bare', description: 'No hint' },
        ],
      },
      ctx(),
    )
    expect(events).toEqual([
      {
        type: 'commands.updated',
        commands: [
          { name: 'review', description: 'Review code', inputHint: '<path>' },
          { name: 'bare', description: 'No hint' },
        ],
      },
    ])
  })
})

describe('config, info and usage', () => {
  it('maps config_option_update to the full current option list', () => {
    const projection = ctx()
    projection.setConfigOptions([
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'a',
        options: [{ value: 'a', name: 'A' }],
      },
    ])
    const events = projectSessionUpdate(
      {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: 'b',
            options: [{ value: 'b', name: 'B' }],
          },
        ],
      },
      projection,
    )
    expect(events[0]).toMatchObject({
      type: 'config.updated',
      options: [{ id: 'model', currentValue: 'b', values: [{ value: 'b', name: 'B' }] }],
    })
  })

  it('maps current_mode_update to config.updated only when modes are in use', () => {
    const plain = ctx()
    expect(
      projectSessionUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'x' }, plain)[0],
    ).toMatchObject({ type: 'extension', name: 'current_mode_update' })

    const withModes = ctx()
    withModes.setModes({
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan' },
      ],
    })
    const events = projectSessionUpdate(
      { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
      withModes,
    )
    expect(events[0]).toMatchObject({
      type: 'config.updated',
      options: [{ id: 'acp.mode', currentValue: 'plan' }],
    })
  })

  it('maps session_info_update and usage_update', () => {
    const projection = ctx()
    projection.turnId = TURN
    expect(
      projectSessionUpdate({ sessionUpdate: 'session_info_update', title: 'My session' }, projection),
    ).toEqual([{ type: 'session.info', title: 'My session' }])
    expect(
      projectSessionUpdate(
        {
          sessionUpdate: 'usage_update',
          used: 1200,
          size: 200000,
          cost: { amount: 0.01, currency: 'USD' },
        },
        projection,
      ),
    ).toEqual([
      {
        type: 'usage.reported',
        turnId: TURN,
        usage: { contextUsed: 1200, contextSize: 200000, cost: { amount: 0.01, currency: 'USD' } },
      },
    ])
  })
})

describe('null/absent field branches', () => {
  it('omits messageId when null on chunk updates and title when null on session info', () => {
    const chunk = projectSessionUpdate(
      {
        sessionUpdate: 'user_message_chunk',
        messageId: null,
        content: { type: 'text', text: 'x' },
      } as unknown as SessionUpdate,
      ctx(),
    )
    expect(chunk[0]).not.toHaveProperty('messageId')
    const thought = projectSessionUpdate(
      {
        sessionUpdate: 'agent_thought_chunk',
        messageId: 'th-1',
        content: { type: 'text', text: 'x' },
      } as unknown as SessionUpdate,
      ctx(),
    )
    expect(thought[0]).toHaveProperty('messageId', 'th-1')
    const info = projectSessionUpdate(
      { sessionUpdate: 'session_info_update', title: null } as unknown as SessionUpdate,
      ctx(),
    )
    expect(info[0]).not.toHaveProperty('title')
  })

  it('maps session_message with absent sender/recipient and empty content', () => {
    const events = projectSessionUpdate(
      {
        sessionUpdate: 'session_message',
        messageId: 'sm-1',
        content: null,
        senderSessionId: null,
        recipientSessionId: null,
      } as unknown as SessionUpdate,
      ctx(),
    )
    expect(events).toEqual([{ type: 'session.message', messageId: 'sm-1', content: [], update: 'replace' }])
    const addressed = projectSessionUpdate(
      {
        sessionUpdate: 'session_message',
        messageId: 'sm-2',
        content: [{ type: 'text', text: 'hi' }],
        senderSessionId: 'ext-a',
        recipientSessionId: 'ext-b',
      } as unknown as SessionUpdate,
      ctx(),
    )
    expect(addressed[0]).toMatchObject({ senderId: 'ext-a', recipientId: 'ext-b' })
  })

  it('usage without cost and plan entries with unknown status degrade honestly', () => {
    const usage = projectSessionUpdate(
      { sessionUpdate: 'usage_update', used: 5, size: 10, cost: null } as unknown as SessionUpdate,
      ctx(),
    )
    expect((usage[0] as { usage: Record<string, unknown> }).usage).not.toHaveProperty('cost')
    const plan = projectSessionUpdate(
      {
        sessionUpdate: 'plan',
        entries: [{ content: 'x', priority: 'high', status: 'mystery' }],
      } as unknown as SessionUpdate,
      ctx(),
    )
    expect((plan[0] as { entries: { status: string }[] }).entries[0]!.status).toBe('pending')
  })

  it('current_mode_update without modes state degrades to extension; extension events omit absent turnId', () => {
    const projection = ctx()
    const mode = projectSessionUpdate(
      { sessionUpdate: 'current_mode_update', modeId: 'm' } as unknown as SessionUpdate,
      projection,
    )
    // Without modes state the update cannot be applied; it degrades to a
    // sanitized extension event rather than disappearing silently.
    expect((mode[0] as { type: string }).type).toBe('extension')
    const extension = projectSessionUpdate(
      { sessionUpdate: 'notice', text: 'n' } as unknown as SessionUpdate,
      projection,
    )
    expect(extension[0]).not.toHaveProperty('turnId')
    expect((extension[0] as { name: string }).name).toBe('notice')
  })
})

describe('extension fallback', () => {
  it('maps unknown update kinds to extension events with sanitized payload', () => {
    const update = {
      sessionUpdate: 'notice',
      severity: 'info',
      title: 'heads up',
    } as unknown as SessionUpdate
    const events = projectSessionUpdate(update, ctx())
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'extension',
      namespace: 'acp',
      name: 'notice',
      payload: { severity: 'info', title: 'heads up' },
    })
  })

  it('strips sensitive keys from extension payloads', () => {
    const update = {
      sessionUpdate: 'subagent_update',
      apiToken: 'sekrit',
      nested: { authToken: 'x', ok: 1 },
    } as unknown as SessionUpdate
    const events = projectSessionUpdate(update, ctx())
    const payload = (events[0] as { payload: Record<string, unknown> }).payload
    expect(payload).not.toHaveProperty('apiToken')
    expect(payload['nested']).toEqual({ ok: 1 })
  })
})
