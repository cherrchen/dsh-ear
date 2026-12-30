import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AgentDefinitionId, ExternalAgentRuntimeApi, RuntimeSessionHandle } from '@dsh-ear/contracts'
import { brandId } from '@dsh-ear/contracts'
import { applyHarnessSelection } from '../agent/harness-selection.ts'

// The host owns the subagent's session, catalog and turn lifecycle. Keep a
// separate runtime identity so the host session never acquires an EAR binding.
export class SubagentRuntime {
  private readonly handles = new Map<string, { provider: string; handle: Promise<RuntimeSessionHandle> }>()

  async release(id: string): Promise<void> {
    const entry = this.handles.get(id)
    this.handles.delete(id)
    if (entry) await (await entry.handle).close()
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.handles.keys()].map((id) => this.release(id)))
  }

  async *run(
    api: ExternalAgentRuntimeApi,
    id: string,
    cwd: string,
    options: GenerateOptions,
  ): AsyncGenerator<StreamChunk> {
    const { provider, model, signal } = options
    signal?.throwIfAborted()
    const last = options.messages.findLast((m) => m.role === 'user')
    if (!last || last.role !== 'user') throw new Error('Missing subagent task')
    const content = last.content
    const prompt =
      typeof content === 'string'
        ? content
        : content
            .map((block) => {
              if (block.type !== 'text') throw new Error('External subagents require a text task')
              return block.text
            })
            .join('\n')
    let entry = this.handles.get(id)
    if (entry && entry.provider !== provider) {
      await this.release(id)
      entry = undefined
    }
    if (!entry) {
      entry = { provider, handle: api.createSession({ agentId: brandId<AgentDefinitionId>(provider), cwd }) }
      this.handles.set(id, entry)
    }
    const runtime = await entry.handle.catch((error: unknown) => {
      if (this.handles.get(id) === entry) this.handles.delete(id)
      throw error
    })
    await applyHarnessSelection(runtime, {
      provider,
      model,
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    })
    signal?.throwIfAborted()
    const done = Promise.withResolvers<void>()
    let text = ''
    const off = runtime.subscribe(({ event, replay }) => {
      if (replay) return
      if (event.type === 'session.state' && ['failed', 'closed', 'detached'].includes(event.state)) {
        done.reject(new Error(event.failure?.message ?? 'External subagent disconnected'))
      }
      if (event.type === 'message.delta' && event.role === 'assistant' && event.content.type === 'text')
        text += event.content.text
      if (event.type === 'permission.requested')
        runtime.respondToPermission(event.request.id, { kind: 'cancelled' })
      if (event.type === 'turn.ended') {
        if (event.outcome.kind === 'completed') done.resolve()
        else
          done.reject(
            new Error(event.outcome.kind === 'failed' ? event.outcome.failure.message : event.outcome.kind),
          )
      }
    })
    const cancel = () => {
      runtime.requestCancel({ clearQueue: true })
      done.reject(new Error('Subagent cancelled'))
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      await Promise.all([runtime.submit([{ type: 'text', text: prompt }]), done.promise])
      signal?.throwIfAborted()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      off()
      signal?.removeEventListener('abort', cancel)
    }
  }
}
