import { ReasoningEffortId, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { brandId, type ExternalAgentRuntimeApi, type PermissionRequestId } from '@dsh-ear/contracts'
import { describe, expect, it, vi } from 'vitest'
import { SubagentRuntime } from '../../src/native/subagent-runtime.ts'
import { createFakeRuntimeHandle, flush, textMessage, turnEndedEnvelope } from '../support/fakes.ts'

function fixture() {
  const children = new SubagentRuntime()
  const handle = createFakeRuntimeHandle()
  const createSession = vi.fn(async () => handle)
  const api = { createSession } as unknown as ExternalAgentRuntimeApi
  const run = async (patch: Partial<GenerateOptions> = {}, cwd = '/work') => {
    const chunks = []
    for await (const chunk of children.run(api, 'child', cwd, {
      provider: 'test',
      model: 'fast',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'inspect' }] }],
      ...patch,
    }))
      chunks.push(chunk)
    return chunks
  }
  return { children, handle, createSession, run }
}

describe('DSH subagent virtual runtime', () => {
  it('keeps all task inputs in order and ignores host reminders by source', async () => {
    const { run, handle } = fixture()
    const message = (kind: string, text: string) =>
      ({ ...textMessage(text), source: { kind } }) as ReturnType<typeof textMessage>
    const result = run({
      messages: [
        message('agent-message', 'inspect'),
        message('runtime-context', 'context'),
        textMessage('also check tests'),
        message('time-context', 'clock'),
      ],
    })
    await flush()
    turnEndedEnvelope(handle, 'rt-turn-1')
    await result
    expect(handle.submits[0]?.content).toEqual([{ type: 'text', text: 'inspect\nalso check tests' }])
    await expect(run({ messages: [message('skill-catalog', 'skills')] })).rejects.toThrow(
      'Missing subagent task',
    )
  })

  it('aborts a pending launch, closes its late handle and leaves the retry alone', async () => {
    const { run, createSession, handle, children } = fixture()
    const launch = Promise.withResolvers<typeof handle>()
    createSession.mockReturnValueOnce(launch.promise)
    const controller = new AbortController()
    const result = run({ signal: controller.signal })
    await flush()
    controller.abort()
    await expect(result).rejects.toBe(controller.signal.reason)
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }))
    const retry = run()
    await flush()
    const late = createFakeRuntimeHandle('late')
    launch.resolve(late)
    await flush()
    expect(late.closed).toBe(1)
    expect(late.submits).toHaveLength(0)
    expect(handle.submits).toHaveLength(1)
    turnEndedEnvelope(handle, 'rt-turn-1')
    await retry
    await children.dispose()
    expect(handle.closed).toBe(1)
  })

  it('blocks a follow-up if a detached child loses its model control', async () => {
    const { run, handle } = fixture()
    handle.configOptionsValue = [
      { id: 'model', name: 'Model', currentValue: 'fast', values: [{ value: 'fast', name: 'Fast' }] },
    ]
    const first = run()
    await flush()
    turnEndedEnvelope(handle, 'rt-turn-1')
    await first
    await handle.detach()
    handle.configOptionsValue = []
    await expect(run()).rejects.toMatchObject({ code: 'INVALID_STATE' })
    expect(handle.submits).toHaveLength(1)
    expect(handle.closed).toBe(1)
  })

  it('stops waiting for model configuration on abort without submitting', async () => {
    const { run, handle, children } = fixture()
    handle.configOptionsValue = [
      { id: 'model', name: 'Model', currentValue: 'slow', values: [{ value: 'fast', name: 'Fast' }] },
      { id: 'thought_level', name: 'Effort', currentValue: 'low', values: [{ value: 'high', name: 'High' }] },
    ]
    const write = Promise.withResolvers<typeof handle.configOptionsValue>()
    const configure = vi.spyOn(handle, 'setConfigOption').mockReturnValueOnce(write.promise)
    const controller = new AbortController()
    const result = run({ signal: controller.signal, reasoningEffort: ReasoningEffortId('high') })
    await flush()
    expect(configure).toHaveBeenCalledOnce()
    controller.abort()
    await expect(result).rejects.toBe(controller.signal.reason)
    write.resolve([])
    await flush()
    expect(configure).toHaveBeenCalledOnce()
    await children.dispose()
    expect(handle.closed).toBe(1)
    expect(handle.submits).toHaveLength(0)
  })

  it('forwards only new assistant text, rejects permission escalation and reuses the live child', async () => {
    const { run, handle, children, createSession } = fixture()
    const respond = vi.spyOn(handle, 'respondToPermission')
    const result = run()
    await flush()
    expect(createSession).toHaveBeenCalledWith({ agentId: 'test', cwd: '/work' })
    expect(handle.submits[0]?.content).toEqual([{ type: 'text', text: 'inspect' }])
    handle.emit({
      type: 'permission.requested',
      request: { id: brandId<PermissionRequestId>('ask'), options: [] },
    })
    expect(respond).toHaveBeenCalledWith('ask', { kind: 'cancelled' })
    handle.emit(
      { type: 'message.delta', role: 'assistant', content: { type: 'text', text: 'past' } },
      { replay: true },
    )
    for (const text of ['hello', ' world'])
      handle.emit({ type: 'message.delta', role: 'assistant', content: { type: 'text', text } })
    turnEndedEnvelope(handle, 'rt-turn-1')
    expect(await result).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'hello world' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'hello world' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const next = run()
    await flush()
    turnEndedEnvelope(handle, 'rt-turn-2')
    await next
    expect(createSession).toHaveBeenCalledTimes(1)
    await children.dispose()
    expect(handle.closed).toBe(1)
  })

  it('cancels a running turn and drops the abort listener', async () => {
    const { run, handle, children } = fixture()
    const controller = new AbortController()
    const result = run({ signal: controller.signal })
    await flush()
    controller.abort()
    await expect(result).rejects.toThrow('cancelled')
    expect(handle.cancelCalls).toBe(1)
    await children.release('child')
    await children.dispose()
    expect(handle.closed).toBe(1)
  })

  it('waits for cancellation acknowledgement and ignores stale output on immediate retry', async () => {
    const { run, handle } = fixture()
    const controller = new AbortController()
    const first = run({ signal: controller.signal })
    await flush()
    const idle = Promise.withResolvers<void>()
    vi.spyOn(handle, 'whenIdle').mockReturnValue(idle.promise)
    controller.abort()
    await expect(first).rejects.toThrow('cancelled')
    const retry = run()
    await flush()
    expect(handle.submits).toHaveLength(1)
    turnEndedEnvelope(handle, 'rt-turn-1', { kind: 'cancelled' })
    idle.resolve()
    await flush()
    expect(handle.submits).toHaveLength(2)
    handle.emit({
      type: 'message.delta',
      turnId: brandId('rt-turn-1'),
      role: 'assistant',
      content: { type: 'text', text: 'stale' },
    })
    handle.emit({ type: 'turn.ended', turnId: brandId('rt-turn-1'), outcome: { kind: 'cancelled' } })
    handle.emit({
      type: 'message.delta',
      turnId: brandId('rt-turn-2'),
      role: 'assistant',
      content: { type: 'text', text: 'current' },
    })
    turnEndedEnvelope(handle, 'rt-turn-2')
    expect((await retry)[1]).toMatchObject({ text: 'current' })
  })

  it('matches a queued input even when the entire turn arrives before its receipt', async () => {
    const { run, handle } = fixture()
    vi.spyOn(handle, 'submit').mockImplementationOnce(async (_, options) => {
      const inputId = options!.inputId!
      handle.emit({ type: 'turn.started', turnId: brandId('previous'), inputIds: [brandId('other')] })
      turnEndedEnvelope(handle, 'previous', { kind: 'refused' })
      handle.emit({ type: 'turn.started', turnId: brandId('current'), inputIds: [inputId] })
      handle.emit({ type: 'message.delta', role: 'assistant', content: { type: 'text', text: 'ready' } })
      turnEndedEnvelope(handle, 'current')
      return { disposition: 'queued', inputId }
    })
    expect((await run())[1]).toMatchObject({ text: 'ready' })
  })

  it('replaces the native session when the child working directory changes', async () => {
    const { run, handle, createSession } = fixture()
    const first = run()
    await flush()
    turnEndedEnvelope(handle, 'rt-turn-1')
    await first
    const replacement = createFakeRuntimeHandle('other')
    createSession.mockResolvedValueOnce(replacement)
    const next = run({}, '/work/worker')
    await flush()
    expect(handle.closed).toBe(1)
    expect(createSession).toHaveBeenLastCalledWith({ agentId: 'test', cwd: '/work/worker' })
    turnEndedEnvelope(replacement, 'rt-turn-1')
    await next
  })

  it('allows retry after a failed launch and replaces a different provider', async () => {
    const { run, handle, createSession, children } = fixture()
    createSession.mockRejectedValueOnce(new Error('launch'))
    await expect(run()).rejects.toThrow('launch')
    const retry = run()
    await flush()
    turnEndedEnvelope(handle, 'rt-turn-1', { kind: 'refused' })
    await expect(retry).rejects.toThrow('refused')
    const replacement = createFakeRuntimeHandle('other')
    createSession.mockResolvedValueOnce(replacement)
    const next = run({ provider: 'second' })
    await flush(10)
    expect(handle.closed).toBe(1)
    replacement.emit({ type: 'session.state', state: 'detached' })
    await expect(next).rejects.toThrow('disconnected')
    await children.dispose()
    expect(replacement.closed).toBe(1)
  })

  it('rejects missing tasks before starting an external process', async () => {
    const { run, createSession } = fixture()
    await expect(run({ messages: [] })).rejects.toThrow('Missing subagent task')
    expect(createSession).not.toHaveBeenCalled()
  })
})
