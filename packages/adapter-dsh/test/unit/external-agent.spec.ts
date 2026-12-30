/**
 * Unit tests for `ExternalAgent`: the plugin-owned DSH `Agent` driver.
 * Covers the turn loop (inbox claim → turn/start → step/start + user/message
 * → runtime submit → turn.ended → step/end + mapped turn/end), queueing, cancel, steering,
 * unsupported surfaces, maintenance, and disposal — against the fake
 * cordis/session/runtime surfaces in `test/support/fakes.ts`.
 */

import { describe, expect, it } from 'vitest'
import { brandId, isRuntimeError, RuntimeError } from '@dsh-ear/contracts'
import type { InputId, PermissionRequestId, SubmitReceipt, TurnId } from '@dsh-ear/contracts'
import type { SessionEventInput } from '@deepseek-ai/dsh-session'
import {
  createFakeCordisContext,
  createFakeRuntimeHandle,
  createFakeSession,
  flush,
  textMessage,
  turnEndedEnvelope,
} from '../support/fakes.ts'
import { bindScopeParent, scopeParentOf } from '@deepseek-ai/dsh-scope'
import { ExternalAgent } from '../../src/agent/external-agent.ts'
import { SessionRecordWriter } from '../../src/persistence/plugin-records.ts'
import { EXTERNAL_MODEL_PROVIDER } from '../../src/agent/model.ts'

function harness(
  options: {
    lastTurn?: number
    capabilities?: unknown
    configOptions?: unknown
    modelSelection?: { provider: string; model: string }
    declaredModels?: (provider: string) => readonly string[] | undefined
    handoff?: (selection: unknown, cwd: string | undefined) => Promise<string>
  } = {},
) {
  const host = createFakeCordisContext()
  const { session, inboxState, appended } = createFakeSession('agent-test')
  const runtime = createFakeRuntimeHandle()
  if (options.capabilities !== undefined) {
    runtime.capabilitiesValue = options.capabilities as never
  }
  if (options.configOptions !== undefined) {
    runtime.configOptionsValue = options.configOptions as never
  }
  const agent = new ExternalAgent({
    hostCtx: host.ctx,
    session,
    runtime,
    agentDefinitionId: 'def-1',
    lastTurn: options.lastTurn ?? 0,
    readInbox: () => inboxState,
    records: new SessionRecordWriter(session),
    ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
    ...(options.declaredModels === undefined ? {} : { declaredModels: options.declaredModels }),
    ...(options.handoff === undefined ? {} : { handoff: options.handoff }),
  })
  return { host, session, inboxState, appended, runtime, agent }
}

const MODEL_CONFIG = [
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

const EFFORT_CONFIG = [
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    currentValue: 'low',
    values: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
  },
]

function eventTypes(appended: readonly SessionEventInput[]): string[] {
  return appended.map((input) => input[0] as string)
}

function turnEnds(appended: readonly SessionEventInput[]) {
  return appended
    .filter((input) => input[0] === 'turn/end')
    .map((input) => input[1] as { turn: number; reason: { kind: string; reason?: unknown; error?: unknown } })
}

function permissionRequestFor(id: string) {
  return {
    id: brandId<PermissionRequestId>(id),
    turnId: brandId<TurnId>('rt-turn-1'),
    toolCall: { title: 'Run ls' } as never,
    options: [
      { optionId: 'allow-1', name: 'Allow once', kind: 'allow-once' },
      { optionId: 'deny-1', name: 'Reject', kind: 'reject-once' },
    ],
  } as never
}

const STEERING_CAPS = {
  session: { steering: { supported: true } },
} as never

describe('ExternalAgent turn driving', () => {
  it('durably cancels both inbox queues on permanent failure and rejects later input', async () => {
    const { agent, runtime, appended } = harness()
    runtime.state = 'starting'
    agent.send(textMessage('turn'), 'next-turn', true)
    agent.send(textMessage('step'), 'next-step', false)
    const idle = agent.whenIdle()
    const failure = { code: 'NOT_FOUND', message: 'session no longer exists' } as const
    runtime.state = 'failed'
    runtime.emit({ type: 'session.state', state: 'failed', failure })
    await idle
    expect(appended.filter(([kind]) => kind === 'agent/inbox/spliced').slice(-2)).toMatchObject([
      ['agent/inbox/spliced', { target: 'next-step', outcome: 'canceled', removedCount: 1 }],
      ['agent/inbox/spliced', { target: 'next-turn', outcome: 'canceled', removedCount: 1 }],
    ])
    expect(() => agent.followup(textMessage('later'))).toThrowError(expect.objectContaining(failure))
    expect(() => agent.steer(textMessage('later'))).toThrowError(expect.objectContaining(failure))
    expect(runtime.submits).toHaveLength(0)
    await agent.dispose()
  })

  it.each(['before', 'after'])(
    'settles a failed lazy resume %s the queued receipt returns',
    async (timing) => {
      const { agent, runtime, appended } = harness()
      const failure = { code: 'RESUME_UNAVAILABLE', message: 'gone' } as const
      const fail = () => {
        runtime.state = 'failed'
        runtime.emit({ type: 'session.state', state: 'failed', failure })
      }
      runtime.submit = async () => {
        runtime.state = 'starting'
        if (timing === 'before') fail()
        return { disposition: 'queued', inputId: brandId<InputId>('queued') }
      }
      agent.followup(textMessage('next'))
      await flush()
      if (timing === 'after') fail()
      await flush()
      expect(agent.status).toBe('idle')
      expect(turnEnds(appended)).toEqual([{ turn: 1, reason: { kind: 'error', error: failure } }])
      await agent.whenIdle()
      await agent.dispose()
    },
  )

  it('runs one turn: claim → turn/start + step/user message → submit → turn/end', async () => {
    const { appended, runtime, agent, inboxState } = harness()
    const message = textMessage('hello harness')
    agent.followup(message)
    expect(agent.status).toBe('running')
    await flush()

    // The runtime saw exactly one queued submit with the text content.
    expect(runtime.submits).toHaveLength(1)
    expect(runtime.submits[0]?.options).toEqual({ mode: 'queue' })
    expect(runtime.submits[0]?.content).toEqual([{ type: 'text', text: 'hello harness' }])

    // Native log order: the admission splice, turn/start, the claim splice,
    // the single harness-step boundary, then user/message — no turn/end yet.
    const types = eventTypes(appended)
    expect(types).toEqual([
      'agent/inbox/spliced',
      'turn/start',
      'agent/inbox/spliced',
      'step/start',
      'user/message',
    ])
    expect(appended[1]?.[1]).toEqual({ turn: 1 })
    expect(inboxState.queues['next-turn']).toEqual([])

    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush()

    const ends = turnEnds(appended)
    expect(ends).toEqual([{ turn: 1, reason: { kind: 'completed' } }])
    const finalTypes = eventTypes(appended)
    const stepEnd = finalTypes.lastIndexOf('step/end')
    expect(stepEnd).toBeGreaterThan(-1)
    expect(finalTypes[stepEnd + 1]).toBe('turn/end')
    expect(agent.status).toBe('idle')
    await expect(agent.whenIdle()).resolves.toBeUndefined()
  })

  it('numbers turns after the boundary captured at construction', async () => {
    const { appended, runtime, agent } = harness({ lastTurn: 4 })
    agent.followup(textMessage('hi'))
    await flush()
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush()
    expect(appended.find((input) => input[0] === 'turn/start')?.[1]).toEqual({ turn: 5 })
    expect(turnEnds(appended)[0]?.turn).toBe(5)
  })

  it('drains queued follow-ups as sequential turns', async () => {
    const { appended, runtime, agent } = harness()
    agent.followup(textMessage('first'))
    await flush()
    agent.followup(textMessage('second'))
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush()
    // Second turn submitted after the first ended.
    expect(runtime.submits).toHaveLength(2)
    expect(runtime.submits[1]?.content).toEqual([{ type: 'text', text: 'second' }])
    turnEndedEnvelope(runtime, 'rt-turn-2')
    await flush()
    const ends = turnEnds(appended)
    expect(ends.map((end) => end.turn)).toEqual([1, 2])
    expect(ends.every((end) => end.reason.kind === 'completed')).toBe(true)
  })

  it('maps a failed runtime outcome onto turn/end error with the failure code', async () => {
    const { appended, runtime, agent } = harness()
    agent.followup(textMessage('boom'))
    await flush()
    turnEndedEnvelope(runtime, 'rt-turn-1', {
      kind: 'failed',
      failure: { code: 'PROTOCOL_ERROR', message: 'wire broke' },
    })
    await flush()
    expect(turnEnds(appended)[0]?.reason).toEqual({
      kind: 'error',
      error: { message: 'wire broke', code: 'PROTOCOL_ERROR' },
    })
  })

  it('maps a refused outcome onto turn/end error REFUSED', async () => {
    const { appended, runtime, agent } = harness()
    agent.followup(textMessage('no'))
    await flush()
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'refused', reason: 'policy' })
    await flush()
    expect(turnEnds(appended)[0]?.reason).toEqual({
      kind: 'error',
      error: { message: 'policy', code: 'REFUSED' },
    })
  })

  it('a rejected runtime submit closes the turn as an error', async () => {
    const { appended, runtime, agent } = harness()
    runtime.submitError = new Error('spawn failed')
    agent.followup(textMessage('hi'))
    await flush(6)
    const ends = turnEnds(appended)
    expect(ends).toHaveLength(1)
    expect(ends[0]?.reason).toMatchObject({ kind: 'error' })
    expect(agent.status).toBe('idle')
  })

  it('waits for runtime idle before claiming inbox work', async () => {
    const { appended, runtime, agent } = harness()
    runtime.state = 'running' // something else holds the harness
    agent.followup(textMessage('queued'))
    await flush(6)
    expect(runtime.submits).toHaveLength(0)
    expect(eventTypes(appended)).not.toContain('turn/start')
    runtime.state = 'idle'
    runtime.emit({ type: 'session.state', state: 'idle' })
    await flush()
    expect(runtime.submits).toHaveLength(1)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush()
    expect(turnEnds(appended)).toHaveLength(1)
  })

  it('exits the driver without claiming when the runtime is closed', async () => {
    const { appended, runtime, agent } = harness()
    runtime.state = 'closed'
    agent.followup(textMessage('x'))
    await flush(6)
    expect(runtime.submits).toHaveLength(0)
    expect(eventTypes(appended)).not.toContain('turn/start')
    expect(agent.status).toBe('idle')
  })

  it('closes the turn as UNSUPPORTED when claimed input converts to nothing', async () => {
    const { appended, runtime, agent } = harness()
    agent.followup({ ...textMessage('placeholder'), content: [] })
    await flush(6)
    expect(runtime.submits).toHaveLength(0)
    const ends = turnEnds(appended)
    expect(ends).toHaveLength(1)
    expect(ends[0]?.reason).toMatchObject({
      kind: 'error',
      error: { code: 'UNSUPPORTED', message: expect.stringContaining('empty continuation') },
    })
    expect(agent.status).toBe('idle')
  })

  it('returns claimed input to the inbox when conversion fails before step/start', async () => {
    const { appended, inboxState, runtime, agent } = harness()
    const message = {
      ...textMessage('image input'),
      content: [{ type: 'image', attachment: {} } as never],
    }
    agent.followup(message)
    await flush(8)

    // No attachments service is mounted, so conversion fails before the
    // harness step opens. The error turn must not consume the input: the
    // claim is returned before turn/end settles it, and the driver stops
    // instead of retrying the same unsupported conversion forever.
    expect(runtime.submits).toHaveLength(0)
    expect(eventTypes(appended)).toEqual([
      'agent/inbox/spliced',
      'turn/start',
      'agent/inbox/spliced',
      'agent/inbox/spliced',
      'turn/end',
    ])
    expect(eventTypes(appended).filter((type) => type === 'turn/start')).toHaveLength(1)
    expect(inboxState.queues['next-turn']).toEqual([message])
    expect(inboxState.claim).toEqual({ pending: [], interrupted: [] })
    expect(turnEnds(appended)[0]?.reason).toMatchObject({
      kind: 'error',
      error: { code: 'UNSUPPORTED' },
    })
    expect(agent.status).toBe('idle')
  })

  it('preserves the runtime error code on turn/end', async () => {
    const { appended, runtime, agent } = harness()
    runtime.submitError = new RuntimeError('RUNTIME_FAILED', 'harness died')
    agent.followup(textMessage('x'))
    await flush(6)
    expect(turnEnds(appended)[0]?.reason).toEqual({
      kind: 'error',
      error: { message: 'harness died', code: 'RUNTIME_FAILED' },
    })
  })

  it('maps a non-Error submit failure to an UNKNOWN error reason', async () => {
    const { appended, runtime, agent } = harness()
    runtime.submitError = 'wire exploded' as never
    agent.followup(textMessage('x'))
    await flush(6)
    expect(turnEnds(appended)[0]?.reason).toEqual({
      kind: 'error',
      error: { message: 'wire exploded', code: 'UNKNOWN' },
    })
  })
})

describe('ExternalAgent cancel', () => {
  it('cancel during a turn records the cause and aborts the native turn', async () => {
    const { appended, runtime, agent } = harness()
    agent.followup(textMessage('work'))
    await flush()
    expect(runtime.state).toBe('running')
    agent.cancel({ kind: 'user' })
    expect(runtime.cancelCalls).toBe(1)
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'cancelled' })
    await flush()
    expect(turnEnds(appended)[0]?.reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'user' },
    })
  })

  it('re-issues a cancel requested while the runtime was still attaching', async () => {
    const { runtime, agent } = harness()
    let releaseSubmit!: () => void
    const submitGate = new Promise<void>((resolve) => {
      releaseSubmit = resolve
    })
    runtime.submit = async (content, options) => {
      runtime.submits.push({ content, options })
      runtime.state = 'starting'
      await submitGate
      runtime.state = 'running'
      return {
        inputId: brandId<InputId>('in-1'),
        disposition: 'started',
        turnId: brandId<TurnId>('rt-turn-1'),
      }
    }
    runtime.cancel = async () => {
      runtime.cancelCalls += 1
    }

    agent.followup(textMessage('work'))
    await flush()
    expect(runtime.submits).toHaveLength(1)
    agent.cancel({ kind: 'user' })
    expect(runtime.cancelCalls).toBe(1)

    releaseSubmit()
    await flush(2)
    expect(runtime.cancelCalls).toBe(2)
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'cancelled' })
    await flush()
  })

  it('cancel with keepInbox preserves pending input', async () => {
    const { inboxState, runtime, agent } = harness()
    agent.followup(textMessage('running'))
    await flush()
    agent.followup(textMessage('waiting'))
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    expect(inboxState.queues['next-turn']).toHaveLength(1)
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'cancelled' })
    await flush()
    // The preserved message starts its own turn afterwards.
    expect(runtime.submits).toHaveLength(2)
    turnEndedEnvelope(runtime, 'rt-turn-2')
    await flush()
  })

  it('cancel without keepInbox discards pending input', async () => {
    const { inboxState, runtime, agent } = harness()
    agent.followup(textMessage('running'))
    await flush()
    agent.followup(textMessage('waiting'))
    agent.cancel({ kind: 'user' })
    expect(inboxState.queues['next-turn']).toHaveLength(0)
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'cancelled' })
    await flush(6)
    expect(runtime.submits).toHaveLength(1)
  })

  it('a second cancel during the same turn keeps the first cause', async () => {
    const { appended, runtime, agent } = harness()
    agent.followup(textMessage('work'))
    await flush()
    agent.cancel({ kind: 'user' })
    agent.cancel({ kind: 'disposed' })
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'cancelled' })
    await flush()
    expect(turnEnds(appended)[0]?.reason).toEqual({
      kind: 'aborted',
      reason: { kind: 'user' },
    })
  })

  it('cancel aborts an in-flight maintenance task', async () => {
    const { agent } = harness()
    const task = agent.runMaintenance(
      (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        }),
    )
    agent.cancel({ kind: 'user' })
    await task
  })

  it('warns when the runtime cancel call itself fails', async () => {
    const { host, appended, runtime, agent } = harness()
    agent.followup(textMessage('work'))
    await flush()
    runtime.cancel = async () => {
      throw new Error('cancel wire broke')
    }
    agent.cancel({ kind: 'user' })
    await flush()
    expect(
      host.logger.calls.some(
        (call) => call.level === 'warn' && call.message.includes('runtime cancel failed'),
      ),
    ).toBe(true)
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'cancelled' })
    await flush()
    expect(turnEnds(appended)).toHaveLength(1)
  })

  it('cancel after dispose is a no-op', async () => {
    const { agent, runtime } = harness()
    await agent.dispose()
    agent.cancel({ kind: 'user' })
    expect(runtime.cancelCalls).toBe(0)
  })
})

describe('ExternalAgent steering and unsupported surfaces', () => {
  it('steer throws UNSUPPORTED when the harness did not negotiate steering', () => {
    const { agent } = harness()
    try {
      agent.steer(textMessage('hint'))
      expect.unreachable('steer must throw')
    } catch (error) {
      expect(isRuntimeError(error, 'UNSUPPORTED')).toBe(true)
    }
  })

  it('steer throws UNSUPPORTED with the negotiated reason', () => {
    const { agent } = harness({
      capabilities: { session: { steering: { supported: false, reason: 'no mid-turn input' } } },
    })
    try {
      agent.steer(textMessage('hint'))
      expect.unreachable('steer must throw')
    } catch (error) {
      expect(isRuntimeError(error, 'UNSUPPORTED')).toBe(true)
      expect((error as Error).message).toContain('no mid-turn input')
    }
  })

  it('steer parks input that the driver delivers into the running turn', async () => {
    const { appended, runtime, agent } = harness({ capabilities: STEERING_CAPS })
    agent.followup(textMessage('main'))
    await flush()
    expect(runtime.submits).toHaveLength(1)
    agent.steer(textMessage('steer me'))
    await flush(8)
    // The steering message went out as a steer submit, not a new turn.
    expect(runtime.submits).toHaveLength(2)
    expect(runtime.submits[1]?.options).toEqual({ mode: 'steer' })
    expect(runtime.submits[1]?.content).toEqual([{ type: 'text', text: 'steer me' }])
    // Its user/message is recorded on the surface.
    const userMessages = appended.filter((input) => input[0] === 'user/message')
    expect(userMessages).toHaveLength(2)
    // Only ONE turn exists.
    expect(eventTypes(appended).filter((type) => type === 'turn/start')).toHaveLength(1)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush()
    expect(turnEnds(appended)).toHaveLength(1)
  })

  it('re-parks a steering message the runtime answers as queued', async () => {
    const { runtime, agent } = harness({ capabilities: STEERING_CAPS })
    let steerSubmits = 0
    const original = runtime.submit
    runtime.submit = async (content, options) => {
      if (options?.mode === 'steer') {
        steerSubmits += 1
        runtime.submits.push({ content, options })
        return steerSubmits === 1
          ? { inputId: brandId<InputId>('in-queued'), disposition: 'queued' }
          : { inputId: brandId<InputId>(`in-steer-${steerSubmits}`), disposition: 'steered' }
      }
      return original(content, options)
    }
    agent.followup(textMessage('main'))
    await flush()
    agent.steer(textMessage('parked steer'))
    await flush(10)
    // 'queued' parked the message back; the retry delivered it as steered.
    expect(steerSubmits).toBe(2)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush(6)
  })

  it('re-parks a steering message whose submit fails and warns', async () => {
    const { host, runtime, agent } = harness({ capabilities: STEERING_CAPS })
    let steerSubmits = 0
    const original = runtime.submit
    runtime.submit = async (content, options) => {
      if (options?.mode === 'steer') {
        steerSubmits += 1
        if (steerSubmits === 1) throw new Error('steer wire broke')
        return { inputId: brandId<InputId>('in-steer-2'), disposition: 'steered' }
      }
      return original(content, options)
    }
    agent.followup(textMessage('main'))
    await flush()
    agent.steer(textMessage('fragile steer'))
    await flush(10)
    expect(steerSubmits).toBe(2)
    expect(
      host.logger.calls.some(
        (call) => call.level === 'warn' && call.message.includes('steering delivery failed'),
      ),
    ).toBe(true)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush(6)
  })

  it('inject always throws UNSUPPORTED', () => {
    const { agent } = harness()
    try {
      agent.inject(textMessage('ctx'))
      expect.unreachable('inject must throw')
    } catch (error) {
      expect(isRuntimeError(error, 'UNSUPPORTED')).toBe(true)
    }
  })

  it('send with wakeup=false parks without starting the driver', async () => {
    const { inboxState, runtime, agent } = harness()
    agent.send(textMessage('parked'), 'next-turn', false)
    await flush()
    expect(inboxState.queues['next-turn']).toHaveLength(1)
    expect(runtime.submits).toHaveLength(0)
    // A later wakeup drains it.
    agent.followup(textMessage('wake'))
    await flush()
    expect(runtime.submits.length).toBeGreaterThan(0)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    turnEndedEnvelope(runtime, 'rt-turn-2')
    await flush(6)
  })
})

describe('ExternalAgent model, options and maintenance', () => {
  it('exposes the frozen external options, an empty model selection and a refusing select', () => {
    const { agent } = harness()
    expect(agent.options).toEqual({ provider: EXTERNAL_MODEL_PROVIDER, model: 'def-1' })
    expect(Object.isFrozen(agent.options)).toBe(true)
    // current() must stay undefined: the controller resolves selections via
    // ctx.llm and a fabricated provider would break image prompts.
    expect(agent.model.current()).toBeUndefined()
    try {
      agent.model.select({ provider: 'p', model: 'm' })
      expect.unreachable('select must throw')
    } catch (error) {
      expect(isRuntimeError(error, 'UNSUPPORTED')).toBe(true)
    }
  })

  it('runMaintenance executes while idle and rejects during a turn', async () => {
    const { host, agent, runtime } = harness()
    const statuses: string[] = []
    host.ctx.on('agent/status', (payload: { status: string }) => {
      statuses.push(payload.status)
    })
    await expect(agent.runMaintenance(async () => 'done')).resolves.toBe('done')
    expect(statuses).toEqual([])
    agent.followup(textMessage('busy'))
    expect(statuses).toEqual(['running'])
    await flush()
    expect(() => agent.runMaintenance(async () => 'nope')).toThrowError(/cannot run maintenance/)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush()
  })

  it('emits agent/status transitions through the scoped dispatcher', async () => {
    const { host, agent, runtime } = harness()
    const statuses: string[] = []
    host.ctx.on('agent/status', (payload: { status: string }) => {
      statuses.push(payload.status)
    })
    agent.followup(textMessage('x'))
    await flush()
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush()
    expect(statuses).toEqual(['running', 'idle'])
  })
})

describe('ExternalAgent preset-scope guard', () => {
  it('pre-binds the agent scope parent so preset join/recompose fails closed', () => {
    const { agent } = harness()
    // The scope key is the agent itself (`createScope(hostCtx, this)`); the
    // fake ctx cannot propagate the `kScope` tag through `extend`, so assert
    // the binding on the key directly — on a real host `scopeOf(agent.ctx)`
    // resolves to this same object.
    const key = agent as unknown as object
    // The private guard parent is already linked: a preset registry
    // `join`/`bindScopeParent` on this key must throw instead of binding
    // the session to a real preset generation.
    expect(scopeParentOf(key)).toBeDefined()
    expect(() => bindScopeParent(key, {})).toThrowError(/already bound/)
  })
})

describe('ExternalAgent dispose', () => {
  it('detaches the runtime, closes records and resolves idle waiters', async () => {
    const { agent, runtime } = harness()
    const idle = agent.whenIdle()
    await agent.dispose()
    await idle
    expect(runtime.detached).toBe(1)
    expect(runtime.closed).toBe(0) // detach keeps the binding active
    expect(() => agent.followup(textMessage('late'))).toThrowError(/disposed/)
    // Idempotent.
    await agent.dispose()
    expect(runtime.detached).toBe(1)
  })

  it('dispose during a running turn closes it aborted once the runtime reports turn.ended', async () => {
    const { agent, runtime, appended } = harness()
    agent.followup(textMessage('work'))
    await flush()
    expect(runtime.submits).toHaveLength(1)
    // Dispose asks the runtime to cancel; a real runtime then reports
    // `turn.ended` (cancelled/failed/completed — process exit included)
    // before `detach()` runs. The driver must wait for that end rather than
    // erroring out through the steering escape.
    const disposing = agent.dispose()
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'cancelled' })
    await disposing
    expect(runtime.detached).toBe(1)
    // The open turn was closed as aborted with the disposed cause, never
    // left dangling and never recorded as a spurious error.
    const ends = turnEnds(appended)
    expect(ends).toHaveLength(1)
    expect(ends[0]?.reason).toEqual({ kind: 'aborted', reason: { kind: 'disposed' } })
  })

  it('dispose with the input still queued in the runtime (lazy re-attach window) does not deadlock', async () => {
    const { agent, runtime, appended } = harness()
    // The lazy resume window: the driver submits before the re-attach
    // completes, the runtime parks the input without starting a turn, and
    // the driver waits for a `turn.ended` that — once the dispose-time
    // cancel discards the runtime queue — can never arrive.
    runtime.state = 'detached'
    runtime.submit = async (content, options) => {
      runtime.submits.push({ content, options })
      return {
        inputId: brandId<InputId>('in-queued'),
        disposition: 'queued',
      } satisfies SubmitReceipt
    }
    agent.followup(textMessage('post-restart prompt'))
    await flush(4)
    expect(runtime.submits).toHaveLength(1)

    // The teardown must not wait for the impossible turn end: dispose
    // settles, and the phantom host turn (its `turn/start` was written
    // optimistically at submit time) closes aborted with the disposed cause
    // instead of dangling open.
    await agent.dispose()
    expect(runtime.detached).toBe(1)
    const ends = turnEnds(appended)
    expect(ends).toHaveLength(1)
    expect(ends[0]?.reason).toEqual({ kind: 'aborted', reason: { kind: 'disposed' } })
  })

  it('dispose while waiting for runtime idle exits the driver cleanly', async () => {
    const { runtime, agent } = harness()
    runtime.state = 'running' // an external turn holds the harness
    agent.followup(textMessage('queued'))
    await flush(4)
    await agent.dispose()
    expect(runtime.detached).toBe(1)
    expect(agent.status).toBe('idle')
  })

  it('warns but resolves when runtime detach fails during dispose', async () => {
    const { host, agent, runtime } = harness()
    runtime.detach = async () => {
      throw new Error('detach wire broke')
    }
    await agent.dispose()
    expect(
      host.logger.calls.some(
        (call) => call.level === 'warn' && call.message.includes('runtime detach failed'),
      ),
    ).toBe(true)
  })
})

describe('ExternalAgent idle waiting and session state', () => {
  it('whenIdle stays pending while a turn runs and resolves after it', async () => {
    const { runtime, agent } = harness()
    agent.followup(textMessage('work'))
    await flush()
    let settled = false
    const idle = agent.whenIdle().then(() => {
      settled = true
    })
    await flush()
    expect(settled).toBe(false)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await idle
    expect(settled).toBe(true)
  })

  it('a maintenance task delays a woken driver until it settles', async () => {
    const { runtime, agent } = harness()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const task = agent.runMaintenance(async () => {
      await gate
      return 'done'
    })
    agent.followup(textMessage('after maintenance'))
    await flush(6)
    // The driver woke for the inbox but parks on the maintenance task.
    expect(runtime.submits).toHaveLength(0)
    release()
    await expect(task).resolves.toBe('done')
    await flush(6)
    expect(runtime.submits).toHaveLength(1)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush(6)
  })

  it('a failed session.state cancels pending approvals; detach wakes idle waiters', async () => {
    const { host, runtime, agent } = harness()
    const responded: { id: string; outcome: unknown }[] = []
    host.ctx.provide('approval', {
      request: ({ signal }: { signal: AbortSignal }) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
        }),
    })
    runtime.respondToPermission = (id, outcome) => {
      responded.push({ id: String(id), outcome })
    }
    agent.followup(textMessage('work'))
    await flush()
    runtime.emit({ type: 'permission.requested', request: permissionRequestFor('perm-f') })
    await flush(4)
    runtime.emit({ type: 'session.state', state: 'failed' })
    runtime.emit({ type: 'session.state', state: 'detached' })
    await flush(8)
    // The aborted ask still answers the runtime — fail closed, never silent.
    expect(responded).toEqual([{ id: 'perm-f', outcome: { kind: 'cancelled' } }])
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'cancelled' })
    await flush(6)
  })
})

describe('ExternalAgent approvals', () => {
  it('routes permission.requested through ctx.approval and answers the offered option', async () => {
    const { host, runtime, agent } = harness()
    const requests: { agent: unknown; toolName: string; reason: string; signal: AbortSignal }[] = []
    const responded: { id: string; outcome: unknown }[] = []
    host.ctx.provide('approval', {
      request: async (request: (typeof requests)[number]) => {
        requests.push(request)
        return 'allowed-once'
      },
    })
    runtime.respondToPermission = (id, outcome) => {
      responded.push({ id: String(id), outcome })
    }
    agent.followup(textMessage('work'))
    await flush()
    runtime.emit({ type: 'permission.requested', request: permissionRequestFor('perm-1') })
    await flush(8)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.agent).toBe(agent)
    expect(requests[0]?.toolName).toBe('Run ls')
    expect(requests[0]?.reason).toContain('def-1')
    expect(responded).toEqual([{ id: 'perm-1', outcome: { kind: 'selected', optionId: 'allow-1' } }])
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush(6)
  })

  it('fails closed with cancelled when no approval service is mounted', async () => {
    const { host, runtime } = harness()
    const responded: { id: string; outcome: unknown }[] = []
    runtime.respondToPermission = (id, outcome) => {
      responded.push({ id: String(id), outcome })
    }
    runtime.emit({ type: 'permission.requested', request: permissionRequestFor('perm-x') })
    await flush(8)
    expect(responded).toEqual([{ id: 'perm-x', outcome: { kind: 'cancelled' } }])
    expect(
      host.logger.calls.some((call) => call.level === 'warn' && call.message.includes('failed closed')),
    ).toBe(true)
  })

  it('ignores replayed permission events', async () => {
    const { runtime } = harness()
    const responded: unknown[] = []
    runtime.respondToPermission = (id, outcome) => {
      responded.push({ id: String(id), outcome })
    }
    runtime.emit(
      { type: 'permission.requested', request: permissionRequestFor('perm-replay') },
      { replay: true },
    )
    await flush(6)
    expect(responded).toHaveLength(0)
  })

  it('a harness-side permission.resolved withdraws the pending ask', async () => {
    const { host, runtime } = harness()
    const responded: unknown[] = []
    host.ctx.provide('approval', {
      request: ({ signal }: { signal: AbortSignal }) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => resolve('allowed-once'), { once: true })
        }),
    })
    runtime.respondToPermission = (id, outcome) => {
      responded.push({ id: String(id), outcome })
    }
    runtime.emit({ type: 'permission.requested', request: permissionRequestFor('perm-2') })
    await flush(4)
    runtime.emit({
      type: 'permission.resolved',
      requestId: brandId<PermissionRequestId>('perm-2'),
      outcome: { kind: 'cancelled' },
    })
    await flush(8)
    // The ask aborted but its late answer is suppressed: no respond lands.
    expect(responded).toHaveLength(0)
  })
})

describe('ExternalAgent model routing (Phase B)', () => {
  function modelHarness(over: Parameters<typeof harness>[0] = {}) {
    return harness({
      configOptions: MODEL_CONFIG,
      declaredModels: () => ['fast', 'smart'],
      ...over,
    })
  }

  it('applies a same-runtime switch to the harness config and the session log', async () => {
    const { appended, runtime, agent } = modelHarness()
    agent.model.select({ provider: 'def-1', model: 'smart' })
    expect(appended).toContainEqual(['model/selection', { provider: 'def-1', model: 'smart' }])
    await flush()
    expect(runtime.configSet).toEqual([{ optionId: 'model', value: 'smart' }])
    expect(agent.model.current()).toEqual({ provider: 'def-1', model: 'smart' })
  })

  it('applies a reasoning level together with the model', async () => {
    const { runtime, agent } = modelHarness({ configOptions: [...MODEL_CONFIG, ...EFFORT_CONFIG] })
    agent.model.select({ provider: 'def-1', model: 'smart', reasoningEffort: 'high' as never })
    await flush()
    expect(runtime.configSet).toEqual([
      { optionId: 'model', value: 'smart' },
      { optionId: 'thought_level', value: 'high' },
    ])
    expect(agent.model.current()).toMatchObject({ model: 'smart', reasoningEffort: 'high' })
  })

  it('retries a selection a detached harness could not accept before the next submit', async () => {
    const { runtime, agent } = modelHarness({ configOptions: [] })
    agent.model.select({ provider: 'def-1', model: 'smart' })
    await flush()
    expect(runtime.configSet).toEqual([])
    // The attach performed for the next turn advertises its options.
    runtime.configOptionsValue = [...MODEL_CONFIG] as never
    agent.followup(textMessage('go'))
    await flush()
    expect(runtime.configSet).toEqual([{ optionId: 'model', value: 'smart' }])
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush(6)
  })

  it('refuses competing picks while handing off or running a turn', async () => {
    const { agent, runtime } = modelHarness({ handoff: async () => 'target' })
    const cross = { provider: 'other', model: 'other' }
    agent.model.select(cross)
    expect(() => agent.model.select({ provider: 'def-1', model: 'smart' })).toThrow(/busy/)
    expect(() => agent.model.select(cross)).toThrow(/busy/)
    await flush()
    agent.followup(textMessage('go'))
    expect(() => agent.model.select(cross)).toThrow(/busy/)
    await flush()
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush()
  })

  it('routes a cross-runtime selection through the handoff hook instead of failing', async () => {
    const handed: unknown[] = []
    const { agent } = modelHarness({
      handoff: async (selection) => {
        handed.push(selection)
        return 'session-2'
      },
    })
    expect(() => agent.model.select({ provider: 'deepseek-official', model: 'deepseek-flash' })).not.toThrow()
    await flush(6)
    expect(handed).toEqual([{ provider: 'deepseek-official', model: 'deepseek-flash' }])
    // The external session keeps routing to its own harness until the browser
    // navigates to the opened Session.
    expect(agent.model.current()).toBeUndefined()
  })

  it('records a handoff failure and keeps the external session usable', async () => {
    const { host, agent } = modelHarness({
      handoff: async () => {
        throw new Error('spawn failed')
      },
    })
    agent.model.select({ provider: 'deepseek-official', model: 'deepseek-flash' })
    await flush(6)
    expect(
      host.logger.calls.some(
        (call) => call.level === 'warn' && call.message.includes('handoff to "deepseek-official'),
      ),
    ).toBe(true)
  })

  it('ignores a repeated identical selection', () => {
    const { appended, agent } = modelHarness({ modelSelection: { provider: 'def-1', model: 'fast' } })
    const before = appended.length
    agent.model.select({ provider: 'def-1', model: 'fast' })
    expect(appended.length).toBe(before)
  })

  it('reverts the durable selection when the harness refuses the switch', async () => {
    const { appended, runtime, agent } = modelHarness({
      modelSelection: { provider: 'def-1', model: 'fast' },
    })
    runtime.configSetError = new Error('harness refused')
    agent.model.select({ provider: 'def-1', model: 'smart' })
    await flush()
    const selections = appended.filter((input) => input[0] === 'model/selection')
    expect(selections.at(-1)?.[1]).toEqual({ provider: 'def-1', model: 'fast' })
    expect(agent.model.current()).toEqual({ provider: 'def-1', model: 'fast' })
  })

  it('rolls two rapid refused picks back to the last applied selection', async () => {
    const { appended, runtime, agent } = modelHarness({
      modelSelection: { provider: 'def-1', model: 'fast' },
      declaredModels: () => ['fast', 'smart', 'turbo'],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'fast',
          values: [
            { value: 'fast', name: 'Fast' },
            { value: 'smart', name: 'Smart' },
            { value: 'turbo', name: 'Turbo' },
          ],
        },
      ],
    })
    // Refuse every switch away from the applied model; the rollback write back
    // to it must still land.
    runtime.setConfigOption = (async (optionId: string, value: string) => {
      if (value !== 'fast') throw new Error('harness refused')
      runtime.configSet.push({ optionId, value })
      return runtime.configOptionsValue
    }) as never
    agent.model.select({ provider: 'def-1', model: 'smart' })
    agent.model.select({ provider: 'def-1', model: 'turbo' })
    await flush()
    const selections = appended.filter((input) => input[0] === 'model/selection')
    // Durable and current both settle on the applied pick — never a refused one.
    expect(selections.at(-1)?.[1]).toEqual({ provider: 'def-1', model: 'fast' })
    expect(agent.model.current()).toEqual({ provider: 'def-1', model: 'fast' })
  })

  it('latches unconfirmed after a failed rollback, fails the next submit closed, recovers on a later pick', async () => {
    const { appended, runtime, agent } = modelHarness({
      modelSelection: { provider: 'def-1', model: 'fast' },
      // Cloned: the fake writes below mutate advertised currentValue.
      configOptions: structuredClone(MODEL_CONFIG),
    })
    const options = () => runtime.configOptionsValue as { id: string; currentValue: string }[]
    // Partial apply: the advertised value flips, then the write reports
    // failure — the rollback therefore has to write too, and it also fails.
    runtime.setConfigOption = (async (optionId: string, value: string) => {
      const opt = options().find((o) => o.id === optionId)
      if (opt !== undefined) opt.currentValue = value
      throw new Error('harness refused')
    }) as never
    agent.model.select({ provider: 'def-1', model: 'smart' })
    await flush()
    // Durable picker restored to the last applied pick; the tail settled
    // without rejecting (no unhandled rejection when nothing awaits it).
    expect(agent.model.current()).toEqual({ provider: 'def-1', model: 'fast' })
    // A delayed follow-up must not submit under an unconfirmed model.
    agent.followup(textMessage('go'))
    await flush(6)
    expect(runtime.submits).toHaveLength(0)
    expect(turnEnds(appended).at(-1)?.reason).toMatchObject({ kind: 'error' })
    // A later pick writes successfully, clears the latch, and submits again.
    runtime.setConfigOption = (async (optionId: string, value: string) => {
      const opt = options().find((o) => o.id === optionId)
      if (opt !== undefined) opt.currentValue = value
      runtime.configSet.push({ optionId, value })
      return runtime.configOptionsValue
    }) as never
    agent.model.select({ provider: 'def-1', model: 'smart' })
    await flush()
    expect(agent.model.current()).toEqual({ provider: 'def-1', model: 'smart' })
    agent.followup(textMessage('again'))
    await flush()
    expect(runtime.submits).toHaveLength(1)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush(6)
  })

  it('does not submit the first turn if the initial selection is still unconfirmed', async () => {
    const { agent, runtime, appended } = modelHarness({
      modelSelection: { provider: 'def-1', model: 'smart' },
    })
    runtime.setConfigOption = async () => runtime.configOptions()
    agent.followup(textMessage('go'))
    await agent.whenIdle()
    expect(runtime.submits).toHaveLength(0)
    expect(turnEnds(appended)).toMatchObject([
      { reason: { kind: 'error', error: { code: 'INVALID_STATE' } } },
    ])
  })

  it('a rejected deferred pick fails the submit turn closed exactly once', async () => {
    const { appended, runtime, agent } = modelHarness({ configOptions: [] })
    agent.model.select({ provider: 'def-1', model: 'smart' })
    await flush()
    // The attach advertises options but rejects the deferred write itself.
    runtime.configOptionsValue = [...MODEL_CONFIG] as never
    runtime.configSetError = new Error('harness refused')
    agent.followup(textMessage('go'))
    await flush(8)
    expect(runtime.submits).toHaveLength(0)
    const ends = turnEnds(appended)
    expect(ends).toHaveLength(1)
    expect(ends[0]?.reason).toMatchObject({ kind: 'error', error: { code: 'INVALID_STATE' } })
    expect(agent.status).toBe('idle')
  })

  it.each(['refused', 'ignored', 'missing'])(
    'blocks the prompt if resume leaves the model %s',
    async (mode) => {
      const { agent, runtime, appended } = modelHarness({
        modelSelection: { provider: 'def-1', model: 'smart' },
      })
      await runtime.detach()
      if (mode === 'refused') runtime.configSetError = new Error('switch refused')
      if (mode === 'ignored') runtime.setConfigOption = async () => runtime.configOptionsValue
      if (mode === 'missing') runtime.configOptionsValue = []
      agent.followup(textMessage('go'))
      await agent.whenIdle()
      expect(runtime.submits).toHaveLength(0)
      expect(turnEnds(appended)).toMatchObject([
        { reason: { kind: 'error', error: { code: 'INVALID_STATE' } } },
      ])
      expect(agent.model.current()?.model).toBe('smart')
    },
  )

  it('restores a pick on the follow-up even if the prompt that reconnected was cancelled', async () => {
    const { agent, runtime, appended } = modelHarness({
      modelSelection: { provider: 'def-1', model: 'smart' },
    })
    await runtime.detach()
    const resume = Promise.withResolvers<void>()
    runtime.attach = async () => {
      runtime.state = 'starting'
      await resume.promise
      runtime.state = 'idle'
    }
    agent.followup(textMessage('stop this'))
    await flush()
    expect(runtime.state).toBe('starting')
    agent.followup(textMessage('keep this'))
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    resume.resolve()
    await flush()
    expect(turnEnds(appended)).toMatchObject([{ reason: { kind: 'aborted' } }])
    expect(runtime.configSet).toEqual([{ optionId: 'model', value: 'smart' }])
    expect(runtime.submits.map(({ content }) => content)).toEqual([[{ type: 'text', text: 'keep this' }]])
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await agent.whenIdle()
  })

  it('refuses a selection after disposal', async () => {
    const { agent } = modelHarness()
    await agent.dispose()
    expect(() => agent.model.select({ provider: 'def-1', model: 'smart' })).toThrow(/disposed/)
  })

  it('records the settings dialog model and effort and ignores unrelated options', async () => {
    const { agent, runtime, appended } = modelHarness({
      configOptions: [...MODEL_CONFIG, ...EFFORT_CONFIG, { id: 'mode', currentValue: 'normal', values: [] }],
    })
    await Promise.all([
      agent.setConfigOption('model', 'smart'),
      agent.setConfigOption('thought_level', 'high'),
    ])
    await agent.setConfigOption('mode', 'plan')
    const expected = { provider: 'def-1', model: 'smart', reasoningEffort: 'high' }
    expect(agent.model.current()).toEqual(expected)
    expect(appended.filter(([type]) => type === 'model/selection').map((entry) => entry[1])).toEqual([
      { ...expected, reasoningEffort: 'low' },
      expected,
    ])
    runtime.configOptionsValue = [...MODEL_CONFIG, ...EFFORT_CONFIG]
    await runtime.detach()
    agent.followup(textMessage('go'))
    await flush(6)
    expect(runtime.configSet.slice(-2)).toEqual([
      { optionId: 'model', value: 'smart' },
      { optionId: 'thought_level', value: 'high' },
    ])
    expect(runtime.submits).toHaveLength(1)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await agent.whenIdle()
  })

  it('never lets a late settings reply overwrite the newer picker change', async () => {
    const { agent, runtime } = modelHarness()
    const settings = agent.setConfigOption('model', 'smart')
    agent.model.select({ provider: 'def-1', model: 'fast' })
    await settings
    await flush()
    expect(agent.model.current()?.model).toBe('fast')
    expect(runtime.configOptions()[0]?.currentValue).toBe('fast')
  })

  it('rejects an ignored settings write without poisoning the next one', async () => {
    const { agent, runtime } = modelHarness()
    const write = runtime.setConfigOption
    runtime.setConfigOption = async () => runtime.configOptions()
    await expect(agent.setConfigOption('model', 'smart')).rejects.toMatchObject({ code: 'INVALID_STATE' })
    expect(agent.model.current()).toBeUndefined()
    runtime.setConfigOption = write
    await agent.setConfigOption('model', 'smart')
    expect(agent.model.current()?.model).toBe('smart')
  })

  it('does not invent a model on effort-only harnesses', async () => {
    const { agent } = modelHarness({ configOptions: EFFORT_CONFIG })
    await agent.setConfigOption('thought_level', 'high')
    expect(agent.model.current()).toBeUndefined()
  })

  it('serializes config writes and holds the submit until the pending write lands', async () => {
    const { runtime, agent } = modelHarness({ configOptions: [...MODEL_CONFIG, ...EFFORT_CONFIG] })
    const order: string[] = []
    const write = runtime.setConfigOption.bind(runtime)
    let releaseModel: (() => void) | undefined
    runtime.setConfigOption = (async (optionId: string, value: string) => {
      order.push(`write:${optionId}=${value}`)
      if (optionId === 'model') {
        await new Promise<void>((resolve) => (releaseModel = resolve))
      }
      const refreshed = await write(optionId, value)
      order.push(`written:${optionId}=${value}`)
      return refreshed
    }) as never

    agent.model.select({ provider: 'def-1', model: 'smart', reasoningEffort: 'high' as never })
    agent.followup(textMessage('go'))
    await flush()
    // The model write is still pending: the submit waits on the write tail.
    expect(order).toEqual(['write:model=smart'])
    expect(runtime.submits).toHaveLength(0)

    releaseModel?.()
    await flush(6)
    expect(order).toEqual([
      'write:model=smart',
      'written:model=smart',
      'write:thought_level=high',
      'written:thought_level=high',
    ])
    // Only after the whole write tail settled did the prompt reach the runtime.
    expect(runtime.submits).toHaveLength(1)
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush(6)
  })

  it('rejects model selection while maintenance is running', async () => {
    const { agent } = modelHarness()
    let release: (() => void) | undefined
    const task = agent.runMaintenance(async () => {
      await new Promise<void>((resolve) => (release = resolve))
    })
    expect(() => agent.model.select({ provider: 'def-1', model: 'smart' })).toThrow(/busy/)
    release?.()
    await task
  })

  it('a cancel observed during pending config writes closes the turn without submitting', async () => {
    const { appended, runtime, agent } = modelHarness({ configOptions: [...MODEL_CONFIG] })
    let release: (() => void) | undefined
    runtime.setConfigOption = (async (optionId: string, value: string) => {
      await new Promise<void>((resolve) => (release = resolve))
      runtime.configSet.push({ optionId, value })
      return runtime.configOptionsValue
    }) as never

    agent.model.select({ provider: 'def-1', model: 'smart' })
    agent.followup(textMessage('go'))
    await flush()
    agent.cancel({ kind: 'user' })
    // Stop must close the host turn even when the unrelated picker write
    // has not replied. Its eventual reply must never submit the stopped input.
    try {
      await flush(8)
      expect(turnEnds(appended).at(-1)?.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
      expect(agent.status).toBe('idle')
    } finally {
      release?.()
    }
    await flush(8)
    expect(turnEnds(appended)).toHaveLength(1)
    expect(runtime.submits).toHaveLength(0)
  })

  it('a failed config write rolls back inside the submit wait', async () => {
    const { appended, runtime, agent } = modelHarness({ configOptions: [...MODEL_CONFIG] })
    runtime.setConfigOption = (async (optionId: string, value: string) => {
      runtime.configSet.push({ optionId, value })
      if (value === 'smart') throw new Error('harness refused')
      return runtime.configOptionsValue
    }) as never

    agent.model.select({ provider: 'def-1', model: 'fast' })
    agent.model.select({ provider: 'def-1', model: 'smart' })
    agent.followup(textMessage('go'))
    await flush(8)

    // The failed 'smart' write rolled the seat back to 'fast' before submit.
    expect(runtime.submits).toHaveLength(1)
    expect(agent.model.current()).toEqual({ provider: 'def-1', model: 'fast' })
    const selections = appended.filter((input) => input[0] === 'model/selection')
    expect(selections.at(-1)?.[1]).toEqual({ provider: 'def-1', model: 'fast' })
    turnEndedEnvelope(runtime, 'rt-turn-1')
    await flush(6)
  })

  it('refuses input and maintenance while a cross-runtime handoff is in flight', async () => {
    let release: (() => void) | undefined
    const { agent } = modelHarness({
      handoff: async () => {
        await new Promise<void>((resolve) => (release = resolve))
        return 'session-2'
      },
    })
    agent.model.select({ provider: 'deepseek-official', model: 'deepseek-flash' })
    await flush()
    expect(() => agent.followup(textMessage('go'))).toThrow(/handing/)
    expect(() => agent.steer(textMessage('steer'))).toThrow(/handing/)
    expect(() => agent.runMaintenance(async () => {})).toThrow(/handoff/)
    release?.()
    await flush(6)
  })
})

describe('ExternalAgent teardown during a turn', () => {
  it('disposing mid-turn rejects the pending wait, closes the turn, and reaches idle', async () => {
    const { appended, runtime, agent } = harness()
    agent.followup(textMessage('slow turn'))
    await flush()
    expect(runtime.submits).toHaveLength(1)
    const disposing = agent.dispose()
    // The real runtime guarantees turn.ended before detach; the fake needs
    // the test to deliver the cancelled outcome the runtime would report.
    turnEndedEnvelope(runtime, 'rt-turn-1', { kind: 'cancelled' })
    await disposing
    // The native turn closes honestly instead of staying open.
    expect(turnEnds(appended).at(-1)?.reason.kind).toBe('aborted')
    expect(agent.status).toBe('idle')
  })

  it('survives a structural append failure while closing a failed turn', async () => {
    const { host, session, runtime, agent } = harness()
    runtime.submitError = new Error('submit refused')
    const originalAppend = session.append.bind(session)
    session.append = ((inputs: Parameters<typeof originalAppend>[0]) => {
      const result = originalAppend(inputs)
      if (inputs.some((input) => (input as unknown as [string])[0] === 'turn/end')) {
        throw new Error('log is gone')
      }
      return result
    }) as typeof session.append
    agent.followup(textMessage('fail the turn'))
    await flush()
    expect(
      host.logger.calls.some((call) => call.message.includes('driver failed')),
      'the driver failure is logged',
    ).toBe(true)
    await agent.dispose()
  })
})

describe('pull-only subagent inbound (ADR-0015 decision 7)', () => {
  function subagentHarness(
    hook: (childId: string, kind: string, text: string, stopReason?: string) => boolean,
  ) {
    const host = createFakeCordisContext()
    const { session, inboxState, appended } = createFakeSession('agent-test')
    const runtime = createFakeRuntimeHandle()
    const agent = new ExternalAgent({
      hostCtx: host.ctx,
      session,
      runtime,
      agentDefinitionId: 'def-1',
      lastTurn: 0,
      readInbox: () => inboxState,
      records: new SessionRecordWriter(session),
      onSubagentMessage: hook,
    })
    return { host, session, inboxState, appended, runtime, agent }
  }

  function childMessage(
    kind: 'agent-message' | 'subagent-settled',
    senderSessionId: string,
    text: string,
    stopReason?: string,
  ) {
    return {
      id: `child-msg-${senderSessionId}`,
      role: 'user',
      source: { kind, senderSessionId, ...(stopReason === undefined ? {} : { stopReason }) },
      content: [{ type: 'text', text }],
    } as never
  }

  it('an accepted agent-message never enters the inbox and starts no turn', async () => {
    const calls: { childId: string; kind: string; text: string }[] = []
    const { agent, inboxState, runtime } = subagentHarness((childId, kind, text) => {
      calls.push({ childId, kind, text })
      return true
    })
    agent.followup(childMessage('agent-message', 'child-1', 'note for you'))
    await flush()
    expect(calls).toEqual([{ childId: 'child-1', kind: 'agent-message', text: 'note for you' }])
    expect(inboxState.queues['next-turn']).toHaveLength(0)
    expect(inboxState.queues['next-step']).toHaveLength(0)
    expect(runtime.submits).toHaveLength(0)
    expect(agent.status).toBe('idle')
  })

  it('an accepted steer message is absorbed the same way', async () => {
    const { agent, inboxState } = subagentHarness(() => true)
    agent.steer(childMessage('agent-message', 'child-1', 'steering note'))
    await flush()
    expect(inboxState.queues['next-step']).toHaveLength(0)
    expect(inboxState.queues['next-turn']).toHaveLength(0)
  })

  it('a subagent-settled notice forwards its stop reason', async () => {
    const calls: { stopReason?: string }[] = []
    const { agent } = subagentHarness((_childId, _kind, _text, stopReason) => {
      calls.push({ stopReason })
      return true
    })
    agent.followup(childMessage('subagent-settled', 'child-1', 'final output', 'completed'))
    expect(calls).toEqual([{ stopReason: 'completed' }])
  })

  it('a refused agent-message falls through to the existing behaviour', async () => {
    const { agent, inboxState, runtime } = subagentHarness(() => false)
    agent.followup(childMessage('agent-message', 'stranger', 'unregistered'))
    await flush()
    expect(inboxState.queues['next-turn']).toHaveLength(0) // consumed into a turn
    expect(runtime.submits.length).toBeGreaterThan(0)
  })

  it('without a hook, agent-message input behaves exactly as before', async () => {
    const { agent, runtime } = harness()
    agent.followup(childMessage('agent-message', 'child-1', 'no hook'))
    await flush()
    expect(runtime.submits.length).toBeGreaterThan(0)
  })

  it('a user-source message never reaches the hook', async () => {
    let called = false
    const { agent, runtime } = subagentHarness(() => {
      called = true
      return true
    })
    agent.followup(textMessage('ordinary input'))
    await flush()
    expect(called).toBe(false)
    expect(runtime.submits.length).toBeGreaterThan(0)
  })

  it('an accepted inject message is absorbed instead of throwing', () => {
    const calls: { childId: string; text: string }[] = []
    const { agent } = subagentHarness((childId, _kind, text) => {
      calls.push({ childId, text })
      return true
    })
    // The manager delivers through `inject` while the tree is closing.
    agent.inject(childMessage('agent-message', 'child-1', 'closing note'))
    expect(calls).toEqual([{ childId: 'child-1', text: 'closing note' }])
  })

  it('a refused inject message still throws UNSUPPORTED', () => {
    const { agent } = subagentHarness(() => false)
    try {
      agent.inject(childMessage('agent-message', 'stranger', 'not ours'))
      expect.unreachable('inject must throw')
    } catch (error) {
      expect(isRuntimeError(error, 'UNSUPPORTED')).toBe(true)
    }
  })
})
