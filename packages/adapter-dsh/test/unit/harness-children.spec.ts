/**
 * `HarnessChildrenProjector` unit tests (ADR-0016): deterministic ids,
 * materialization (header/descriptor/marker/catalog), turn boundaries from
 * observed facts only, nesting, replay degradation, disconnect, crash
 * repair, creation containment, and leaf-first teardown.
 */

import { describe, expect, it, vi, afterEach } from 'vitest'
import type { ChildSessionSnapshot, RuntimeEvent, RuntimeEventEnvelope } from '@dsh-ear/contracts'
import { brandId } from '@dsh-ear/contracts'
import type { RuntimeSessionId } from '@dsh-ear/contracts'
import {
  HarnessChildrenProjector,
  childTurnEndReason,
  harnessChildDshId,
} from '../../src/subagents/harness-children.ts'
import { createFakeLifecycleEnv, createFakeSessionData, flush } from '../support/fakes.ts'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'

vi.mock('@deepseek-ai/dsh-session-store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@deepseek-ai/dsh-session-store')>()
  return { ...original, appendPluginRecord: vi.fn(original.appendPluginRecord) }
})

const appendMock = vi.mocked(appendPluginRecord)

afterEach(() => {
  appendMock.mockReset()
  const original = appendMock.getMockImplementation()
  void original
})

type Env = ReturnType<typeof createFakeLifecycleEnv>

function setup() {
  const env = createFakeLifecycleEnv()
  const rootData = createFakeSessionData({ id: 'root-session', header: { cwd: '/root-cwd' } })
  const rootSession = env.sessions.prepare(rootData, { mode: 'create' })
  const projector = new HarnessChildrenProjector({
    hostCtx: env.host.ctx,
    rootSession,
    agentDefinitionId: 'fixture-agent-def',
    sessions: env.sessions as never,
    sessionData: env.sessionData as never,
  })
  return { env, rootData, rootSession, projector }
}

function envelope(event: RuntimeEvent, replay?: boolean): RuntimeEventEnvelope {
  return {
    sessionId: brandId<RuntimeSessionId>('rt-1'),
    seq: 0,
    at: Date.now(),
    ...(replay === true ? { replay: true as const } : {}),
    event,
  }
}

function snapshot(child: Partial<ChildSessionSnapshot> & { id: string }): RuntimeEvent {
  return {
    type: 'child-session.updated',
    child: {
      activity: 'running',
      cancellable: true,
      ...child,
      id: brandId(child.id),
    } as ChildSessionSnapshot,
  }
}

function childEvent(childId: string, event: RuntimeEvent): RuntimeEvent {
  return { type: 'child-session.event', childId: brandId(childId), event } as RuntimeEvent
}

function eventsOfType(data: { events: readonly unknown[] }, type: string): { type: string; data: never }[] {
  return (data.events as { type: string; data: never }[]).filter((event) => event.type === type)
}

function childData(env: Env, rootId: string, externalChildId: string) {
  const dshId = harnessChildDshId(rootId, externalChildId)
  return { dshId, data: env.sessionData.stored.get(String(dshId)) }
}

describe('harnessChildDshId', () => {
  it('is deterministic, prefixed, and 32 hex chars of digest', () => {
    const a = harnessChildDshId('root-1', 'child-1')
    const b = harnessChildDshId('root-1', 'child-1')
    const c = harnessChildDshId('root-1', 'child-2')
    const d = harnessChildDshId('root-2', 'child-1')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).not.toBe(d)
    expect(String(a)).toMatch(/^harness-child-[0-9a-f]{32}$/)
  })
})

describe('childTurnEndReason', () => {
  it('maps only end_turn to completed', () => {
    expect(childTurnEndReason('end_turn', undefined)).toEqual({ kind: 'completed' })
    expect(childTurnEndReason(undefined, undefined)).toEqual({ kind: 'interrupted' })
  })
  it('maps cancelled to aborted/user', () => {
    expect(childTurnEndReason('cancelled', undefined)).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
  })
  it('maps max_tokens and error', () => {
    expect(childTurnEndReason('max_tokens', undefined)).toEqual({ kind: 'max-tokens' })
    const errored = childTurnEndReason('error', { message: 'boom', code: 'E1' })
    expect(errored).toEqual({ kind: 'error', error: { message: 'boom', code: 'E1' } })
  })
  it('never claims completion for unknown stop reasons', () => {
    expect(childTurnEndReason('some_harness_thing', undefined)).toEqual({ kind: 'interrupted' })
  })
  it('maps refusal and max_turn_requests to honest error kinds', () => {
    expect(childTurnEndReason('refusal', undefined)).toEqual({
      kind: 'error',
      error: { message: 'the harness child refused the turn', code: 'REFUSED' },
    })
    expect(childTurnEndReason('refusal', { message: 'said no' })).toEqual({
      kind: 'error',
      error: { message: 'said no', code: 'REFUSED' },
    })
    expect(childTurnEndReason('max_turn_requests', undefined)).toEqual({
      kind: 'error',
      error: { message: 'the harness child exceeded its turn request budget', code: 'MAX_TURN_REQUESTS' },
    })
    expect(childTurnEndReason('error', undefined)).toEqual({
      kind: 'error',
      error: { message: 'child session error', code: 'UNKNOWN' },
    })
  })
})

describe('HarnessChildrenProjector materialization', () => {
  it('creates the child session with subagent origin, parent linkage, and effective cwd', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1', title: 'child one', cwd: '/child-cwd' })))
    await flush(8)
    const created = env.sessionData.created.find((entry) => String(entry.id).startsWith('harness-child-'))
    expect(created).toBeDefined()
    const meta = created?.meta as Record<string, unknown>
    expect(meta.origin).toBe('subagent')
    expect(String(meta.parentSession)).toBe('root-session')
    expect(meta.cwd).toBe('/child-cwd')
    expect(meta.delegationDepth).toBe(1)
  })

  it('clears stale approval labels, snapshot metadata and inherited cwd', async () => {
    const { env, projector } = setup()
    projector.handleEvent(
      envelope(snapshot({ id: 'c1', title: 'old title', description: 'old description', cwd: '/old' })),
    )
    await flush(10)
    expect(projector.childTitle('c1')).toBe('old title')
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    projector.handleEvent(envelope(snapshot({ id: 'nested', parentId: brandId('c1') })))
    await flush(20)
    expect(projector.childTitle('c1')).toBeUndefined()
    const { data } = childData(env, 'root-session', 'c1')
    const last = eventsOfType(data!, 'plugin:dsh-ear/child').at(-1)?.data
    expect(last).toMatchObject({ kind: 'snapshot' })
    expect(last).not.toHaveProperty('title')
    expect(last).not.toHaveProperty('description')
    const nested = env.sessionData.created.find(
      (item) => item.id === harnessChildDshId('root-session', 'nested'),
    )
    expect(nested?.meta).toMatchObject({ cwd: '/root-cwd' })
  })

  it('inherits cwd from the root when the child reports none', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    const created = env.sessionData.created.find((entry) => String(entry.id).startsWith('harness-child-'))
    const cwdMeta = created?.meta as Record<string, unknown>
    expect(cwdMeta.cwd).toBe('/root-cwd')
  })

  it('appends descriptor, ownership marker, and version-1 catalog without a name', async () => {
    const { env, rootData, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1', title: 'titled' })))
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    expect(data).toBeDefined()
    const descriptors = eventsOfType(data!, 'subagent/descriptor')
    expect(descriptors).toHaveLength(1)
    expect(descriptors[0]?.data).toMatchObject({ version: 3, mode: 'one-shot', provider: 'dsh-ear:harness' })
    expect(descriptors[0]?.data).not.toHaveProperty('name')
    const markers = eventsOfType(data!, 'plugin:dsh-ear/child').filter(
      (event) => (event.data as { kind?: string }).kind === 'marker',
    )
    expect(markers).toHaveLength(1)
    expect(markers[0]?.data).toMatchObject({
      source: 'harness',
      rootSessionId: 'root-session',
      externalSessionId: 'c1',
      agentDefinitionId: 'fixture-agent-def',
    })
    const catalog = eventsOfType(rootData, 'subagent/catalog')
    expect(catalog).toHaveLength(1)
    expect(catalog[0]?.data).toMatchObject({ version: 1, mode: 'one-shot', label: 'titled' })
    expect(catalog[0]?.data).not.toHaveProperty('name')
    expect(String((catalog[0]!.data as { childId: string }).childId)).toBe(
      String(harnessChildDshId('root-session', 'c1')),
    )
  })

  it('never creates an Agent for the child', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    expect(env.agents.created).toHaveLength(0)
    expect(env.agents.announced).toHaveLength(0)
  })

  it('contains creation failure without breaking the parent feed', async () => {
    const { env, projector } = setup()
    const baseCreate = env.sessionData.create.bind(env.sessionData)
    let failOnce = true
    env.sessionData.create = async (id: never, meta: never, options: never) => {
      if (failOnce && String(id).startsWith('harness-child-')) {
        failOnce = false
        throw new Error('disk full')
      }
      return baseCreate(id, meta, options)
    }
    projector.handleEvent(envelope(snapshot({ id: 'c-bad' })))
    await flush(8)
    // Contained: a sibling child still materializes afterwards.
    projector.handleEvent(envelope(snapshot({ id: 'c-good' })))
    await flush(8)
    const good = childData(env, 'root-session', 'c-good')
    expect(good.data).toBeDefined()
  })
})

describe('HarnessChildrenProjector turn boundaries', () => {
  it('opens turn/start on running and closes completed on idle end_turn', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    projector.handleEvent(
      envelope(snapshot({ id: 'c1', activity: 'idle', stopReason: 'end_turn', cancellable: false })),
    )
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    const starts = eventsOfType(data!, 'turn/start')
    const ends = eventsOfType(data!, 'turn/end')
    expect(starts).toHaveLength(1)
    expect(ends).toHaveLength(1)
    expect((ends[0]!.data as { reason: { kind: string } }).reason).toEqual({ kind: 'completed' })
  })

  it('closes interrupted when the harness never claimed completion', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    projector.handleEvent(envelope(snapshot({ id: 'c1', activity: 'idle', cancellable: false })))
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    const ends = eventsOfType(data!, 'turn/end')
    expect((ends[0]!.data as { reason: { kind: string } }).reason).toEqual({ kind: 'interrupted' })
  })

  it('closes aborted on cancelled and error on error', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    projector.handleEvent(
      envelope(snapshot({ id: 'c1', activity: 'idle', stopReason: 'cancelled', cancellable: false })),
    )
    await flush(8)
    const cancelled = eventsOfType(childData(env, 'root-session', 'c1').data!, 'turn/end')
    expect((cancelled[0]!.data as { reason: { kind: string } }).reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'user' },
    })

    projector.handleEvent(envelope(snapshot({ id: 'c2' })))
    await flush(8)
    projector.handleEvent(
      envelope(
        snapshot({
          id: 'c2',
          activity: 'idle',
          stopReason: 'error',
          error: { message: 'exploded', code: 'E' },
          cancellable: false,
        }),
      ),
    )
    await flush(8)
    const errored = eventsOfType(childData(env, 'root-session', 'c2').data!, 'turn/end')
    expect((errored[0]!.data as { reason: { kind: string } }).reason).toEqual({
      kind: 'error',
      error: { message: 'exploded', code: 'E' },
    })
  })

  it('unknown activity never touches an open turn', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    projector.handleEvent(envelope(snapshot({ id: 'c1', activity: 'unknown' })))
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    expect(eventsOfType(data!, 'turn/end')).toHaveLength(0)
    expect(eventsOfType(data!, 'turn/start')).toHaveLength(1)
  })

  it('opens a turn on first live content while no turn is open', async () => {
    const { env, projector } = setup()
    // Announced without a state: activity unconfirmed, no turn yet.
    projector.handleEvent(envelope(snapshot({ id: 'c1', activity: 'unconfirmed', cancellable: false })))
    await flush(8)
    projector.handleEvent(
      envelope(
        childEvent('c1', {
          type: 'session.message',
          messageId: 'm1',
          content: [{ type: 'text', text: 'hello' }],
          update: 'replace',
        } as RuntimeEvent),
      ),
    )
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    expect(eventsOfType(data!, 'turn/start')).toHaveLength(1)
    // Content lands as an output record; never as user/message or assistant.
    expect(eventsOfType(data!, 'user/message')).toHaveLength(0)
    expect(eventsOfType(data!, 'assistant/message')).toHaveLength(0)
    expect(eventsOfType(data!, 'plugin:dsh-ear/output').length).toBeGreaterThan(0)
  })

  it('records no step/assistant/tool/request upstream events, only plugin records', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    projector.handleEvent(
      envelope(
        childEvent('c1', {
          type: 'tool.observed',
          toolCallId: 'tc-1',
          status: 'completed',
        } as unknown as RuntimeEvent),
      ),
    )
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    for (const type of ['assistant/message', 'assistant/tool', 'step', 'llm/request', 'user/message']) {
      expect(eventsOfType(data!, type), type).toHaveLength(0)
    }
  })
})

describe('HarnessChildrenProjector nesting', () => {
  it('nested children materialize under their parent child with catalog on the parent', async () => {
    const { env, rootData, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1', title: 'outer' })))
    // The grandchild arrives before the parent finished materializing — it must wait.
    projector.handleEvent(envelope(snapshot({ id: 'g1', parentId: brandId('c1'), title: 'inner' } as never)))
    await flush(12)
    const outer = childData(env, 'root-session', 'c1')
    const inner = childData(env, 'root-session', 'g1')
    expect(outer.data).toBeDefined()
    expect(inner.data).toBeDefined()
    const created = env.sessionData.created.find((entry) => String(entry.id) === String(inner.dshId))
    const createdMeta = created?.meta as { parentSession: unknown }
    expect(String(createdMeta.parentSession)).toBe(String(outer.dshId))
    // The grandchild is cataloged on the parent's log, never on the root's.
    expect(eventsOfType(outer.data!, 'subagent/catalog')).toHaveLength(1)
    expect(eventsOfType(rootData, 'subagent/catalog')).toHaveLength(1)
    expect(
      (
        (outer.data!.events as { type: string; data: { childId?: string } }[]).find(
          (e) => e.type === 'subagent/catalog',
        ) as { data: { childId?: string } }
      ).data.childId,
    ).toBe(String(inner.dshId))
    // Depth accumulates along the chain.
    const depthMeta = created?.meta as { delegationDepth?: number }
    expect(depthMeta.delegationDepth).toBe(2)
  })
})

describe('HarnessChildrenProjector replay', () => {
  it('imports an unseen history in full and suppresses it on every later attachment', async () => {
    const { env, projector } = setup()
    const history = () => {
      for (const messageId of ['first', 'second']) {
        projector.handleEvent(
          envelope(snapshot({ id: 'c1', activity: 'unconfirmed', cancellable: false }), true),
        )
        projector.handleEvent(
          envelope(
            childEvent('c1', {
              type: 'session.message',
              messageId,
              content: [{ type: 'text', text: messageId }],
              update: 'replace',
            }),
            true,
          ),
        )
      }
    }
    history()
    for (let i = 0; i < 2; i++) {
      projector.handleEvent(envelope({ type: 'session.state', state: 'detached' }))
      projector.handleEvent(envelope({ type: 'session.state', state: 'starting' }))
      history()
    }
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    projector.handleEvent(
      envelope(
        childEvent('c1', {
          type: 'session.message',
          messageId: 'live',
          content: [{ type: 'text', text: 'live' }],
          update: 'replace',
        }),
      ),
    )
    await flush(80)
    const { data } = childData(env, 'root-session', 'c1')
    const records = eventsOfType(data!, 'plugin:dsh-ear/output')
    expect(records).toHaveLength(3)
    expect(
      records.map((record) => (record.data as { event: { messageId: string } }).event.messageId),
    ).toEqual(['first', 'second', 'live'])
  })

  it('records replayed history once for a never-seen child, activity unconfirmed', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1', activity: 'unconfirmed', cancellable: false }), true))
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    expect(data).toBeDefined()
    const snapshots = eventsOfType(data!, 'plugin:dsh-ear/child').filter(
      (event) => (event.data as { kind?: string }).kind === 'snapshot',
    )
    expect(snapshots).toHaveLength(1)
    expect((snapshots[0]!.data as { activity: string }).activity).toBe('unconfirmed')
    // No turn boundary is ever inferred from replay.
    expect(eventsOfType(data!, 'turn/start')).toHaveLength(0)
  })
})

describe('HarnessChildrenProjector disconnect and teardown', () => {
  it('marks active children disconnected on parent detach: interrupted turn, snapshot, status off', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    projector.handleEvent(envelope({ type: 'session.state', state: 'detached' } as RuntimeEvent))
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    const ends = eventsOfType(data!, 'turn/end')
    expect((ends[0]!.data as { reason: { kind: string } }).reason).toEqual({ kind: 'interrupted' })
    const snapshots = eventsOfType(data!, 'plugin:dsh-ear/child').filter(
      (event) => (event.data as { kind?: string; activity?: string }).kind === 'snapshot',
    )
    expect((snapshots.at(-1)!.data as { activity: string }).activity).toBe('disconnected')
    const statuses = env.host.emitted.filter((entry) => entry.event === 'api-session/status')
    expect(statuses.length).toBeGreaterThan(0)
    expect(statuses.at(-1)?.args.at(-1)).toBe(false)
  })

  it('keeps the durable outcome of already-idle children on disconnect', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    projector.handleEvent(
      envelope(snapshot({ id: 'c1', activity: 'idle', stopReason: 'end_turn', cancellable: false })),
    )
    await flush(8)
    projector.handleEvent(envelope({ type: 'session.state', state: 'closed' } as RuntimeEvent))
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    const disconnected = eventsOfType(data!, 'plugin:dsh-ear/child').filter(
      (event) => (event.data as { activity?: string }).activity === 'disconnected',
    )
    expect(disconnected).toHaveLength(0)
    const ends = eventsOfType(data!, 'turn/end')
    expect(ends).toHaveLength(1)
    expect((ends[0]!.data as { reason: { kind: string } }).reason).toEqual({ kind: 'completed' })
  })

  it('dispose closes children leaf-first and is idempotent', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    projector.handleEvent(envelope(snapshot({ id: 'g1', parentId: brandId('c1') } as never)))
    await flush(12)
    await projector.dispose()
    await projector.dispose()
    const outer = childData(env, 'root-session', 'c1').data
    const inner = childData(env, 'root-session', 'g1').data
    expect(inner?.closed).toBeGreaterThan(0)
    expect(outer?.closed).toBeGreaterThan(0)
    // Open turns close interrupted at teardown.
    const ends = eventsOfType(outer!, 'turn/end')
    expect((ends.at(-1)!.data as { reason: { kind: string } }).reason).toEqual({ kind: 'interrupted' })
  })
})

describe('HarnessChildrenProjector crash repair at resume', () => {
  it('marks a still-active persisted child disconnected and closes its orphaned turn', async () => {
    const { env, rootData, projector } = setup()
    // Build the crash remains: a cataloged child whose log ends mid-turn.
    const dshId = harnessChildDshId('root-session', 'c1')
    rootData.append([
      {
        type: 'subagent/catalog',
        data: { version: 1, mode: 'one-shot', childId: dshId, childCreatedAt: 1 },
        meta: {},
      } as never,
    ])
    const orphan = createFakeSessionData({
      id: dshId,
      events: [
        {
          seq: 0,
          type: 'plugin:dsh-ear/child',
          data: { kind: 'snapshot', activity: 'running', cancellable: true },
          meta: {},
        },
        { seq: 1, type: 'turn/start', data: { turn: 1 }, meta: {} },
      ],
    })
    env.sessionData.stored.set(String(dshId), orphan)
    await projector.repairAfterResume()
    const ends = eventsOfType(orphan, 'turn/end')
    expect(ends.length).toBeGreaterThan(0)
    expect((ends.at(-1)!.data as { reason: { kind: string } }).reason).toEqual({ kind: 'interrupted' })
    const snapshots = eventsOfType(orphan, 'plugin:dsh-ear/child')
    expect(snapshots.some((event) => (event.data as { activity?: string }).activity === 'disconnected')).toBe(
      true,
    )
  })

  it('leaves idle children untouched', async () => {
    const { env, rootData, projector } = setup()
    const dshId = harnessChildDshId('root-session', 'c1')
    rootData.append([
      {
        type: 'subagent/catalog',
        data: { version: 1, mode: 'one-shot', childId: dshId, childCreatedAt: 1 },
        meta: {},
      } as never,
    ])
    const settled = createFakeSessionData({
      id: dshId,
      events: [
        {
          seq: 0,
          type: 'plugin:dsh-ear/child',
          data: { kind: 'snapshot', activity: 'idle', stopReason: 'end_turn', cancellable: false },
          meta: {},
        },
        { seq: 1, type: 'turn/start', data: { turn: 1 }, meta: {} },
        { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, meta: {} },
      ],
    })
    env.sessionData.stored.set(String(dshId), settled)
    await projector.repairAfterResume()
    expect(
      eventsOfType(settled, 'plugin:dsh-ear/child').some(
        (event) => (event.data as { activity?: string }).activity === 'disconnected',
      ),
    ).toBe(false)
  })
})

describe('HarnessChildrenProjector auxiliary surface', () => {
  it('childTitle and externalIdForDshId resolve live children', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1', title: 'titled', description: 'desc' })))
    await flush(8)
    const dshId = String(harnessChildDshId('root-session', 'c1'))
    expect(projector.childTitle('c1')).toBe('titled')
    expect(projector.childTitle('unknown')).toBeUndefined()
    expect(projector.externalIdForDshId(dshId)).toBe('c1')
    expect(projector.externalIdForDshId('harness-child-nope')).toBeUndefined()
    void env
  })

  it('drops events for never-announced children without throwing', async () => {
    const { projector } = setup()
    projector.handleEvent(
      envelope(
        childEvent('ghost', {
          type: 'session.message',
          messageId: 'm1',
          content: [{ type: 'text', text: 'hi' }],
          update: 'replace',
        } as RuntimeEvent),
      ),
    )
    await flush(6)
    // Contained: a real child still materializes afterwards.
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    expect(projector.externalIdForDshId(String(harnessChildDshId('root-session', 'c1')))).toBe('c1')
  })

  it('drains content queued behind creation in order once live', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    // Sent before the creation chain finished — queued, then drained.
    projector.handleEvent(
      envelope(
        childEvent('c1', {
          type: 'session.message',
          messageId: 'm1',
          content: [{ type: 'text', text: 'early' }],
          update: 'replace',
        } as RuntimeEvent),
      ),
    )
    await flush(10)
    const { data } = childData(env, 'root-session', 'c1')
    const output = eventsOfType(data!, 'plugin:dsh-ear/output')
    expect(output.length).toBeGreaterThan(0)
    expect(JSON.stringify(output.map((entry) => entry.data))).toContain('early')
  })

  it('ignores replayed snapshots of a child that already has DSH history', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    const before = eventsOfType(data!, 'plugin:dsh-ear/child').length
    projector.handleEvent(envelope(snapshot({ id: 'c1', activity: 'unconfirmed', cancellable: false }), true))
    await flush(8)
    const after = eventsOfType(childData(env, 'root-session', 'c1').data!, 'plugin:dsh-ear/child')
    expect(after.length).toBe(before)
    expect(after.some((event) => (event.data as { activity?: string }).activity === 'unconfirmed')).toBe(
      false,
    )
  })
})

describe('HarnessChildrenProjector reopen of cataloged children', () => {
  function seedCatalogedChild(env: Env, rootData: { append: (inputs: readonly unknown[]) => void }) {
    const dshId = harnessChildDshId('root-session', 'c1')
    rootData.append([
      {
        type: 'subagent/catalog',
        data: { version: 1, mode: 'one-shot', childId: dshId, childCreatedAt: 1 },
        meta: {},
      } as never,
    ])
    const persisted = createFakeSessionData({
      id: dshId,
      events: [
        {
          seq: 0,
          type: 'plugin:dsh-ear/child',
          data: { kind: 'snapshot', activity: 'idle', stopReason: 'end_turn', cancellable: false },
          meta: {},
        },
        { seq: 1, type: 'turn/start', data: { turn: 1 }, meta: {} },
        { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, meta: {} },
      ],
    })
    env.sessionData.stored.set(String(dshId), persisted)
    return { dshId, persisted }
  }

  it('reopens from persisted data without re-cataloging or re-marking', async () => {
    const { env, rootData, projector } = setup()
    seedCatalogedChild(env, rootData)
    ;(env.sessions as { get?: (id: unknown) => undefined }).get = () => undefined
    projector.handleEvent(envelope(snapshot({ id: 'c1', activity: 'running' })))
    await flush(10)
    // Exactly one catalog row ever — the seeded one.
    expect(eventsOfType(rootData, 'subagent/catalog')).toHaveLength(1)
    const { data } = childData(env, 'root-session', 'c1')
    const markers = eventsOfType(data!, 'plugin:dsh-ear/child').filter(
      (event) => (event.data as { kind?: string }).kind === 'marker',
    )
    expect(markers).toHaveLength(0)
    // The reopen path restores through open(mode: write).
    expect(
      env.sessionData.opened.some(
        (entry) => String(entry.id) === String(harnessChildDshId('root-session', 'c1')),
      ),
    ).toBe(true)
    // The fresh live snapshot lands as a new record on the reopened log.
    const snapshots = eventsOfType(data!, 'plugin:dsh-ear/child').filter(
      (event) => (event.data as { kind?: string }).kind === 'snapshot',
    )
    expect(snapshots.some((event) => (event.data as { activity?: string }).activity === 'running')).toBe(true)
    // A new turn opened on the reopened session; bookkeeping restarted closed.
    expect(eventsOfType(data!, 'turn/start').length).toBeGreaterThan(1)
  })
})

describe('HarnessChildrenProjector crash repair recursion and containment', () => {
  it('recurses into nested catalogs and repairs the grandchild too', async () => {
    const { env, rootData, projector } = setup()
    const outerId = harnessChildDshId('root-session', 'c1')
    const innerId = harnessChildDshId('root-session', 'g1')
    rootData.append([
      {
        type: 'subagent/catalog',
        data: { version: 1, mode: 'one-shot', childId: outerId, childCreatedAt: 1 },
        meta: {},
      } as never,
    ])
    const outer = createFakeSessionData({
      id: outerId,
      events: [
        {
          seq: 0,
          type: 'plugin:dsh-ear/child',
          data: { kind: 'snapshot', activity: 'idle', stopReason: 'end_turn', cancellable: false },
          meta: {},
        },
        {
          seq: 1,
          type: 'subagent/catalog',
          data: { version: 1, mode: 'one-shot', childId: innerId, childCreatedAt: 2 },
          meta: {},
        },
      ],
    })
    const inner = createFakeSessionData({
      id: innerId,
      events: [
        {
          seq: 0,
          type: 'plugin:dsh-ear/child',
          data: { kind: 'snapshot', activity: 'running', cancellable: true },
          meta: {},
        },
        { seq: 1, type: 'turn/start', data: { turn: 1 }, meta: {} },
      ],
    })
    env.sessionData.stored.set(String(outerId), outer)
    env.sessionData.stored.set(String(innerId), inner)
    await projector.repairAfterResume()
    // The outer is idle — untouched except as the recursion path.
    expect(
      eventsOfType(outer, 'plugin:dsh-ear/child').some(
        (event) => (event.data as { activity?: string }).activity === 'disconnected',
      ),
    ).toBe(false)
    // The inner grandchild is repaired: interrupted turn + disconnected snapshot.
    const innerEnds = eventsOfType(inner, 'turn/end')
    expect(innerEnds.length).toBeGreaterThan(0)
    expect(
      eventsOfType(inner, 'plugin:dsh-ear/child').some(
        (event) => (event.data as { activity?: string }).activity === 'disconnected',
      ),
    ).toBe(true)
  })

  it('contains a failing repair scan without breaking other children', async () => {
    const { env, rootData, projector } = setup()
    const badId = harnessChildDshId('root-session', 'bad')
    const goodId = harnessChildDshId('root-session', 'good')
    rootData.append([
      {
        type: 'subagent/catalog',
        data: { version: 1, mode: 'one-shot', childId: badId, childCreatedAt: 1 },
        meta: {},
      } as never,
      {
        type: 'subagent/catalog',
        data: { version: 1, mode: 'one-shot', childId: goodId, childCreatedAt: 2 },
        meta: {},
      } as never,
    ])
    const good = createFakeSessionData({
      id: goodId,
      events: [
        {
          seq: 0,
          type: 'plugin:dsh-ear/child',
          data: { kind: 'snapshot', activity: 'running', cancellable: true },
          meta: {},
        },
        { seq: 1, type: 'turn/start', data: { turn: 1 }, meta: {} },
      ],
    })
    env.sessionData.stored.set(String(goodId), good)
    const baseOpen = env.sessionData.open.bind(env.sessionData)
    env.sessionData.open = async (id: never, options: never) => {
      if (String(id) === String(badId)) throw new Error('corrupt log')
      return baseOpen(id, options)
    }
    await projector.repairAfterResume()
    expect(
      eventsOfType(good, 'plugin:dsh-ear/child').some(
        (event) => (event.data as { activity?: string }).activity === 'disconnected',
      ),
    ).toBe(true)
  })
})

describe('HarnessChildrenProjector snapshot ordering and disconnect authority', () => {
  it('synchronously arriving running → content → idle records each snapshot with its own state', async () => {
    const { env, projector } = setup()
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    projector.handleEvent(
      envelope(
        childEvent('c1', {
          type: 'session.message',
          messageId: 'm1',
          content: [{ type: 'text', text: 'work' }],
          update: 'replace',
        } as RuntimeEvent),
      ),
    )
    projector.handleEvent(
      envelope(snapshot({ id: 'c1', activity: 'idle', stopReason: 'end_turn', cancellable: false })),
    )
    await flush(12)
    const { data } = childData(env, 'root-session', 'c1')
    const snapshots = eventsOfType(data!, 'plugin:dsh-ear/child').filter(
      (event) => (event.data as { kind?: string }).kind === 'snapshot',
    )
    expect(snapshots.length).toBeGreaterThanOrEqual(2)
    const running = snapshots.find((event) => (event.data as { activity?: string }).activity === 'running')
    // The running record must not carry the future idle snapshot's stop reason.
    expect((running!.data as { stopReason?: string }).stopReason).toBeUndefined()
    const ends = eventsOfType(data!, 'turn/end')
    expect((ends.at(-1)!.data as { reason: { kind: string } }).reason).toEqual({ kind: 'completed' })
  })

  it('a synchronous running → text → idle → running → text → idle produces two distinct ordered turns', async () => {
    const { env, projector } = setup()
    const text = (messageId: string) =>
      childEvent('c1', {
        type: 'session.message',
        messageId,
        content: [{ type: 'text', text: messageId }],
        update: 'replace',
      } as RuntimeEvent)
    // Every event arrives before the chain settles: ordering is entirely
    // the projector's serialization, never the caller's timing.
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    projector.handleEvent(envelope(text('m1')))
    projector.handleEvent(
      envelope(snapshot({ id: 'c1', activity: 'idle', stopReason: 'end_turn', cancellable: false })),
    )
    projector.handleEvent(envelope(snapshot({ id: 'c1', activity: 'running', cancellable: true })))
    projector.handleEvent(envelope(text('m2')))
    projector.handleEvent(
      envelope(snapshot({ id: 'c1', activity: 'idle', stopReason: 'end_turn', cancellable: false })),
    )
    await flush(14)
    const { data } = childData(env, 'root-session', 'c1')
    const starts = eventsOfType(data!, 'turn/start')
    const ends = eventsOfType(data!, 'turn/end')
    expect(starts).toHaveLength(2)
    expect(ends).toHaveLength(2)
    expect((starts[0]!.data as { turn: number }).turn).toBe(1)
    expect((starts[1]!.data as { turn: number }).turn).toBe(2)
    expect((ends[0]!.data as { turn: number }).turn).toBe(1)
    expect((ends[1]!.data as { turn: number }).turn).toBe(2)
    // Strict alternation: each turn closes before the next opens.
    const boundaries = (data!.events as { type: string; data: { turn?: number } }[]).filter(
      (event) => event.type === 'turn/start' || event.type === 'turn/end',
    )
    expect(boundaries.map((event) => event.type)).toEqual([
      'turn/start',
      'turn/end',
      'turn/start',
      'turn/end',
    ])
  })

  it('disconnect revokes cancel authority even for idle children while keeping their outcome', async () => {
    const { env, projector } = setup()
    // Child runs with cancel advertised, then settles idle/end_turn.
    projector.handleEvent(envelope(snapshot({ id: 'c1' })))
    await flush(8)
    projector.handleEvent(
      envelope(snapshot({ id: 'c1', activity: 'idle', stopReason: 'end_turn', cancellable: false })),
    )
    await flush(8)
    projector.handleEvent(envelope({ type: 'session.state', state: 'detached' } as RuntimeEvent))
    await flush(8)
    const { data } = childData(env, 'root-session', 'c1')
    const snapshots = eventsOfType(data!, 'plugin:dsh-ear/child').filter(
      (event) => (event.data as { kind?: string }).kind === 'snapshot',
    )
    // No disconnected record — but the final snapshot still revokes cancel.
    expect(snapshots.some((event) => (event.data as { activity?: string }).activity === 'disconnected')).toBe(
      false,
    )
    const last = snapshots.at(-1)!.data as { activity: string; cancellable: boolean; stopReason?: string }
    expect(last.activity).toBe('idle')
    expect(last.cancellable).toBe(false)
    expect(last.stopReason).toBe('end_turn')
  })
})

describe('HarnessChildrenProjector marker gate and reopen numbering', () => {
  it('a failed ownership marker blocks the catalog and releases the child session', async () => {
    const { env, rootData, projector } = setup()
    appendMock.mockImplementation(((...args: unknown[]) => {
      const data = args[2] as { kind?: string } | undefined
      if (data?.kind === 'marker') throw new Error('append refused')
      return 0 as never
    }) as never)
    projector.handleEvent(envelope(snapshot({ id: 'c-bad' })))
    await flush(10)
    // No catalog row was ever published for the unmarked child.
    expect(eventsOfType(rootData, 'subagent/catalog')).toHaveLength(0)
    // The half-created session data is closed, never leaked half-published.
    const orphan = env.sessionData.stored.get(String(harnessChildDshId('root-session', 'c-bad')))
    expect(orphan === undefined || orphan.closed > 0).toBe(true)
    appendMock.mockReset()
    appendMock.mockImplementation((() => 0) as never)
    // A later sibling still materializes — the failure was contained.
    projector.handleEvent(envelope(snapshot({ id: 'c-good' })))
    await flush(8)
    expect(eventsOfType(rootData, 'subagent/catalog')).toHaveLength(1)
  })

  it('replay of a cataloged child reopens it so grandchildren materialize and turns continue numbering', async () => {
    const { env, rootData, projector } = setup()
    const dshId = harnessChildDshId('root-session', 'c1')
    rootData.append([
      {
        type: 'subagent/catalog',
        data: { version: 1, mode: 'one-shot', childId: dshId, childCreatedAt: 1 },
        meta: {},
      } as never,
    ])
    const persisted = createFakeSessionData({
      id: dshId,
      events: [
        {
          seq: 0,
          type: 'plugin:dsh-ear/child',
          data: { kind: 'snapshot', activity: 'idle', stopReason: 'end_turn', cancellable: false },
          meta: {},
        },
        { seq: 1, type: 'turn/start', data: { turn: 1 }, meta: {} },
        { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, meta: {} },
      ],
    })
    env.sessionData.stored.set(String(dshId), persisted)
    ;(env.sessions as { get?: (id: unknown) => undefined }).get = () => undefined
    // Replayed snapshots for the child AND its grandchild: the parent must
    // materialize (reopen) for the grandchild to have a projection parent.
    projector.handleEvent(envelope(snapshot({ id: 'c1', activity: 'unconfirmed', cancellable: false }), true))
    projector.handleEvent(
      envelope(
        snapshot({ id: 'g1', parentId: brandId('c1'), activity: 'unconfirmed', cancellable: false } as never),
        true,
      ),
    )
    await flush(14)
    const inner = childData(env, 'root-session', 'g1')
    expect(inner.data).toBeDefined()
    // The reopened parent was never re-cataloged.
    expect(eventsOfType(rootData, 'subagent/catalog')).toHaveLength(1)
    // A later live run on the reopened child continues turn numbering at 2.
    projector.handleEvent(envelope(snapshot({ id: 'c1', activity: 'running' })))
    await flush(8)
    const starts = eventsOfType(childData(env, 'root-session', 'c1').data!, 'turn/start')
    const turns = starts.map((event) => (event.data as { turn: number }).turn)
    expect(Math.max(...turns)).toBe(2)
  })
})
