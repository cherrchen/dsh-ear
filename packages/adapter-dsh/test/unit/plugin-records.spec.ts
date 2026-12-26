/**
 * Unit tests for `SessionRecordWriter`: which runtime events become
 * `plugin:` records, replay/unknown-type filtering, delta coalescing
 * (merge keys, flush triggers, timer), close semantics, and containment of
 * `appendPluginRecord` failures.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { brandId } from '@dsh-ear/contracts'
import type { RuntimeBinding, RuntimeEvent, RuntimeEventEnvelope, TurnId } from '@dsh-ear/contracts'

vi.mock('@deepseek-ai/dsh-session-store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@deepseek-ai/dsh-session-store')>()
  return { ...original, appendPluginRecord: vi.fn() }
})

import {
  DELTA_FLUSH_MS,
  SessionRecordWriter,
  writeDelegationRecord,
} from '../../src/persistence/plugin-records.ts'

const appendMock = vi.mocked(appendPluginRecord)

const session = { id: 'sess-1' } as unknown as Session

function envelope(event: RuntimeEvent, options: { replay?: true; seq?: number } = {}): RuntimeEventEnvelope {
  return {
    sessionId: brandId('rt-1'),
    seq: options.seq ?? 0,
    at: 0,
    ...(options.replay === true ? { replay: true as const } : {}),
    event,
  }
}

function delta(text: string, overrides: Record<string, unknown> = {}): RuntimeEvent {
  return {
    type: 'message.delta',
    turnId: 'turn-1' as TurnId,
    messageId: 'm-1',
    role: 'assistant',
    content: { type: 'text', text },
    ...overrides,
  } as RuntimeEvent
}

function recorded(): { type: string; data: { event: RuntimeEvent } }[] {
  return appendMock.mock.calls.map(([, type, data]) => ({
    type: type as string,
    data: data as { event: RuntimeEvent },
  }))
}

beforeEach(() => {
  appendMock.mockReset()
  appendMock.mockImplementation(() => 0 as never)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('SessionRecordWriter.write', () => {
  it('records a turn outcome under the turn record type', () => {
    const writer = new SessionRecordWriter(session)
    const event: RuntimeEvent = {
      type: 'turn.ended',
      turnId: brandId<TurnId>('t-1'),
      outcome: { kind: 'completed' },
    }
    writer.write(envelope(event))
    expect(recorded()).toEqual([{ type: 'plugin:dsh-ear/turn', data: { event } }])
  })

  it('routes event kinds to their record namespaces', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(
      envelope({
        type: 'tool.observed',
        turnId: 't' as TurnId,
        call: {
          id: 'c1' as never,
          title: 'Read',
          kind: 'read',
          status: 'completed',
          origin: 'harness-native',
          content: [],
          locations: [],
        },
      }),
    )
    writer.write(envelope({ type: 'permission.requested', request: { id: 'p1' as never, options: [] } }))
    writer.write(envelope({ type: 'config.updated', options: [] }))
    writer.write(envelope({ type: 'session.info', title: 'hi' }))
    const types = recorded().map((record) => record.type)
    expect(types).toEqual([
      'plugin:dsh-ear/output',
      'plugin:dsh-ear/permission',
      'plugin:dsh-ear/session',
      'plugin:dsh-ear/session',
    ])
  })

  it('ignores replay envelopes entirely', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(envelope(delta('replayed'), { replay: true }))
    writer.write(
      envelope(
        { type: 'turn.ended', turnId: 't' as TurnId, outcome: { kind: 'completed' } },
        { replay: true },
      ),
    )
    expect(appendMock).not.toHaveBeenCalled()
  })

  it('ignores lifecycle-duplicate event types', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(envelope({ type: 'turn.started', turnId: 't' as TurnId, inputIds: [] }))
    expect(appendMock).not.toHaveBeenCalled()
  })

  it('records session.state under the status record type', () => {
    const writer = new SessionRecordWriter(session)
    const event: RuntimeEvent = { type: 'session.state', state: 'running' }
    writer.write(envelope(event))
    expect(recorded()).toEqual([{ type: 'plugin:dsh-ear/status', data: { event } }])
  })

  it('contains appendPluginRecord failures', () => {
    appendMock.mockImplementation(() => {
      throw new Error('session detached')
    })
    const writer = new SessionRecordWriter(session)
    expect(() => writer.write(envelope({ type: 'session.info', title: 'x' }))).not.toThrow()
  })
})

describe('SessionRecordWriter delta coalescing', () => {
  it('merges consecutive same-key text deltas into one record', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(envelope(delta('Hel')))
    writer.write(envelope(delta('lo ')))
    writer.write(envelope(delta('world')))
    expect(appendMock).not.toHaveBeenCalled()
    writer.endTurn()
    const calls = recorded()
    expect(calls).toHaveLength(1)
    const event = calls[0]?.data.event as Extract<RuntimeEvent, { type: 'message.delta' }>
    expect(event.content).toEqual({ type: 'text', text: 'Hello world' })
  })

  it('flushes the pending delta when the merge key changes', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(envelope(delta('one', { turnId: 't-1' as TurnId })))
    writer.write(envelope(delta('two', { turnId: 't-2' as TurnId })))
    writer.write(envelope(delta('three', { turnId: 't-2' as TurnId })))
    writer.flush()
    const texts = recorded().map(
      (record) => (record.data.event as Extract<RuntimeEvent, { type: 'message.delta' }>).content,
    )
    expect(texts).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'twothree' },
    ])
  })

  it('does not merge across delta kinds or roles', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(envelope(delta('a')))
    writer.write(
      envelope({
        type: 'reasoning.delta',
        turnId: 'turn-1' as TurnId,
        messageId: 'm-1',
        content: { type: 'text', text: 'r' },
      } as RuntimeEvent),
    )
    writer.write(
      envelope({
        type: 'message.delta',
        turnId: 'turn-1' as TurnId,
        messageId: 'm-1',
        role: 'user',
        content: { type: 'text', text: 'u' },
      } as RuntimeEvent),
    )
    writer.flush()
    expect(recorded()).toHaveLength(3)
  })

  it('flushes the pending delta before a non-delta record', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(envelope(delta('partial')))
    writer.write(envelope({ type: 'plan.updated', turnId: 't' as TurnId, entries: [] }))
    const calls = recorded()
    expect(calls).toHaveLength(2)
    expect(calls[0]?.type).toBe('plugin:dsh-ear/output')
    expect((calls[0]?.data.event as { type: string } | undefined)?.type).toBe('message.delta')
    expect((calls[1]?.data.event as { type: string } | undefined)?.type).toBe('plan.updated')
  })

  it('flushes on the timer when no new deltas arrive', () => {
    vi.useFakeTimers()
    const writer = new SessionRecordWriter(session, 100)
    writer.write(envelope(delta('tick')))
    expect(appendMock).not.toHaveBeenCalled()
    vi.advanceTimersByTime(100)
    expect(recorded()).toHaveLength(1)
  })

  it('a later delta resets the flush window', () => {
    vi.useFakeTimers()
    const writer = new SessionRecordWriter(session, 100)
    writer.write(envelope(delta('a')))
    vi.advanceTimersByTime(90)
    writer.write(envelope(delta('b')))
    vi.advanceTimersByTime(90)
    expect(appendMock).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10)
    expect(recorded()).toHaveLength(1)
    expect(
      (recorded()[0]?.data.event as Extract<RuntimeEvent, { type: 'message.delta' }> | undefined)?.content,
    ).toEqual({ type: 'text', text: 'ab' })
  })

  it('non-text delta content is recorded immediately, not coalesced', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(
      envelope({
        type: 'message.delta',
        turnId: 't' as TurnId,
        role: 'assistant',
        content: { type: 'image', mimeType: 'image/png', data: 'aGk=' },
      } as RuntimeEvent),
    )
    expect(recorded()).toHaveLength(1)
  })

  it('coalesces deltas that carry no turn or message ids', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(envelope(delta('a', { turnId: undefined, messageId: undefined })))
    writer.write(envelope(delta('b', { turnId: undefined, messageId: undefined })))
    writer.flush()
    const calls = recorded()
    expect(calls).toHaveLength(1)
    expect(
      (calls[0]?.data.event as Extract<RuntimeEvent, { type: 'message.delta' }> | undefined)?.content,
    ).toEqual({
      type: 'text',
      text: 'ab',
    })
  })

  it('reuses the stream id when a timer flush splits one delta run', () => {
    vi.useFakeTimers()
    const writer = new SessionRecordWriter(session, 100)
    writer.write(envelope(delta('first')))
    vi.advanceTimersByTime(100) // timer flush: pending cleared, stream stays open
    writer.write(envelope(delta('second')))
    writer.flush()
    const streams = recorded().map((record) => (record.data as { stream?: string }).stream)
    expect(streams).toHaveLength(2)
    expect(streams[0]).toBeDefined()
    expect(streams[0]).toBe(streams[1])
  })
})

describe('SessionRecordWriter lifecycle', () => {
  it('close() flushes pending deltas and is idempotent', () => {
    const writer = new SessionRecordWriter(session)
    writer.write(envelope(delta('tail')))
    writer.close()
    writer.close()
    writer.write(envelope(delta('late')))
    expect(recorded()).toHaveLength(1)
    expect(
      (recorded()[0]?.data.event as Extract<RuntimeEvent, { type: 'message.delta' }> | undefined)?.content,
    ).toEqual({ type: 'text', text: 'tail' })
  })

  it('write() after close() is a no-op', () => {
    const writer = new SessionRecordWriter(session)
    writer.close()
    writer.write(envelope({ type: 'session.info', title: 'x' }))
    expect(appendMock).not.toHaveBeenCalled()
  })

  it('exposes the documented flush window', () => {
    expect(DELTA_FLUSH_MS).toBe(250)
  })
})

describe('SessionRecordWriter.markBound', () => {
  const binding: RuntimeBinding = {
    sessionId: brandId('external-1'),
    runtimeId: brandId('acp'),
    agentDefinitionId: brandId('def-1'),
    externalSessionId: brandId('fixture-session-1'),
    cwd: '/work',
    resumeStrategy: 'resume',
    host: { kind: 'dsh', ref: 'external-1' },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    revision: 3,
  } as RuntimeBinding

  it('writes the ownership marker under the binding record type', () => {
    const writer = new SessionRecordWriter(session)
    writer.markBound(binding)
    expect(appendMock).toHaveBeenCalledTimes(1)
    expect(appendMock).toHaveBeenCalledWith(session, 'plugin:dsh-ear/binding', {
      binding: {
        sessionId: 'external-1',
        runtimeId: 'acp',
        agentDefinitionId: 'def-1',
        externalSessionId: 'fixture-session-1',
        resumeStrategy: 'resume',
        status: 'active',
        revision: 3,
      },
    })
  })

  it('omits externalSessionId while the native session is unbound', () => {
    const writer = new SessionRecordWriter(session)
    const unbound = {
      sessionId: brandId('external-2'),
      runtimeId: brandId('acp'),
      agentDefinitionId: brandId('def-1'),
      cwd: '/work',
      resumeStrategy: 'resume',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
      revision: 0,
    } as RuntimeBinding
    writer.markBound(unbound)
    const data = appendMock.mock.calls[0]?.[2] as { binding: Record<string, unknown> }
    expect(data.binding).not.toHaveProperty('externalSessionId')
    expect(data.binding.sessionId).toBe('external-2')
  })

  it('contains appendPluginRecord failures', () => {
    appendMock.mockImplementation(() => {
      throw new Error('announcement incomplete')
    })
    const writer = new SessionRecordWriter(session)
    expect(() => writer.markBound(binding)).not.toThrow()
  })

  it('is a no-op after close()', () => {
    const writer = new SessionRecordWriter(session)
    writer.close()
    writer.markBound(binding)
    expect(appendMock).not.toHaveBeenCalled()
  })
})

describe('SessionRecordWriter.writeHandoff', () => {
  it('writes the handoff target and failure markers under their record type', () => {
    const writer = new SessionRecordWriter(session)
    writer.writeHandoff({ sessionId: 'session-2', provider: 'deepseek-official', model: 'deepseek-flash' })
    expect(appendMock).toHaveBeenCalledWith(session, 'plugin:dsh-ear/handoff', {
      sessionId: 'session-2',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    writer.writeHandoff({ error: 'spawn failed', provider: 'deepseek-official', model: 'deepseek-flash' })
    expect(appendMock).toHaveBeenLastCalledWith(session, 'plugin:dsh-ear/handoff', {
      error: 'spawn failed',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
  })

  it('contains append failures and is a no-op after close()', () => {
    appendMock.mockImplementation(() => {
      throw new Error('announcement incomplete')
    })
    const writer = new SessionRecordWriter(session)
    expect(() => writer.writeHandoff({ sessionId: 's', provider: 'p', model: 'm' })).not.toThrow()

    appendMock.mockReset()
    appendMock.mockImplementation(() => 0 as never)
    const closed = new SessionRecordWriter(session)
    closed.close()
    closed.writeHandoff({ sessionId: 's', provider: 'p', model: 'm' })
    expect(appendMock).not.toHaveBeenCalled()
  })
})

describe('SessionRecordWriter.writeConfigOptions', () => {
  const options = [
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
  ]

  it('records the advertised set as a session record, once per distinct value', () => {
    const writer = new SessionRecordWriter(session)
    writer.writeConfigOptions(options)
    writer.writeConfigOptions(options) // unchanged: no second record
    writer.writeConfigOptions([{ ...options[0]!, currentValue: 'smart' }])
    const calls = recorded()
    expect(calls).toHaveLength(2)
    expect(calls[0]?.type).toBe('plugin:dsh-ear/session')
    expect(calls[0]?.data.event).toEqual({ type: 'config.updated', options })
    expect(calls[1]?.data.event).toMatchObject({
      type: 'config.updated',
      options: [{ id: 'model', currentValue: 'smart' }],
    })
  })

  it('is a no-op after close()', () => {
    const writer = new SessionRecordWriter(session)
    writer.close()
    writer.writeConfigOptions(options)
    expect(appendMock).not.toHaveBeenCalled()
  })

  it('contains appendPluginRecord failures', () => {
    appendMock.mockImplementation(() => {
      throw new Error('unentered')
    })
    const writer = new SessionRecordWriter(session)
    expect(() => writer.writeConfigOptions(options)).not.toThrow()
  })
})

describe('SessionRecordWriter.writeCapabilities', () => {
  const capabilities = { session: { steering: { supported: true } } } as never

  it('records each distinct capability set once', () => {
    const writer = new SessionRecordWriter(session)
    writer.writeCapabilities(capabilities)
    writer.writeCapabilities(capabilities) // unchanged: no second record
    writer.writeCapabilities({ session: { steering: { supported: false } } } as never)
    const calls = recorded()
    expect(calls).toHaveLength(2)
    expect(calls[0]?.type).toBe('plugin:dsh-ear/capabilities')
    expect(calls[1]?.type).toBe('plugin:dsh-ear/capabilities')
  })

  it('is a no-op after close()', () => {
    const writer = new SessionRecordWriter(session)
    writer.close()
    writer.writeCapabilities(capabilities)
    expect(appendMock).not.toHaveBeenCalled()
  })

  it('contains appendPluginRecord failures', () => {
    appendMock.mockImplementation(() => {
      throw new Error('detached')
    })
    const writer = new SessionRecordWriter(session)
    expect(() => writer.writeCapabilities(capabilities)).not.toThrow()
  })
})

describe('writeDelegationRecord failure modes', () => {
  const ticket = { kind: 'access', enabled: true } as never

  it('gate mode rethrows the append failure', () => {
    appendMock.mockImplementation(() => {
      throw new Error('log full')
    })
    expect(() => writeDelegationRecord(session, ticket, 'gate')).toThrow('log full')
  })

  it('best-effort mode reports through onError and returns false', () => {
    appendMock.mockImplementation(() => {
      throw new Error('log full')
    })
    const errors: unknown[] = []
    const ok = writeDelegationRecord(session, ticket, 'best-effort', (error) => errors.push(error))
    expect(ok).toBe(false)
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toContain('log full')
  })

  it('a successful write returns true', () => {
    expect(writeDelegationRecord(session, ticket, 'best-effort')).toBe(true)
    expect(appendMock).toHaveBeenCalledWith(session, 'plugin:dsh-ear/delegation', ticket)
  })
})
