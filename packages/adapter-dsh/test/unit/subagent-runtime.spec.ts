import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { brandId, type ExternalAgentRuntimeApi, type PermissionRequestId } from '@dsh-ear/contracts'
import { describe, expect, it, vi } from 'vitest'
import { SubagentRuntime } from '../../src/native/subagent-runtime.ts'
import { createFakeRuntimeHandle, flush, turnEndedEnvelope } from '../support/fakes.ts'

function fixture() {
  const children = new SubagentRuntime()
  const handle = createFakeRuntimeHandle()
  const createSession = vi.fn(async () => handle)
  const api = { createSession } as unknown as ExternalAgentRuntimeApi
  const run = async (patch: Partial<GenerateOptions> = {}) => {
    const chunks = []
    for await (const chunk of children.run(api, 'child', '/work', {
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
