import { randomUUID } from 'node:crypto'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type {
  AgentDefinitionId,
  ExternalAgentRuntimeApi,
  InputId,
  RuntimeSessionHandle,
  TurnId,
} from '@dsh-ear/contracts'
import { brandId } from '@dsh-ear/contracts'
import { applyHarnessSelection, HarnessSelectionSupport } from '../agent/harness-selection.ts'

// DSH also uses the user role for runtime context, skills and time reminders.
// Only relay task messages, browser input and source-free request input.
function taskPrompt(messages: GenerateOptions['messages']): string {
  const parts: string[] = []
  for (const message of messages) {
    if (message.role !== 'user') continue
    const kind: string | undefined = message.source?.kind
    if (kind !== undefined && kind !== 'agent-message' && kind !== 'user') continue
    if (typeof message.content === 'string') {
      parts.push(message.content)
      continue
    }
    for (const block of message.content) {
      if (block.type !== 'text') throw new Error('External subagents require a text task')
      parts.push(block.text)
    }
  }
  const prompt = parts.join('\n')
  if (!prompt.trim()) throw new Error('Missing subagent task')
  return prompt
}

// The host owns the subagent's session, catalog and turn lifecycle. Keep a
// separate runtime identity so the host session never acquires an EAR binding.
export class SubagentRuntime {
  private readonly handles = new Map<
    string,
    { provider: string; cwd: string; handle: Promise<RuntimeSessionHandle>; support: HarnessSelectionSupport }
  >()

  async release(id: string): Promise<void> {
    const entry = this.handles.get(id)
    this.handles.delete(id)
    if (entry) await (await entry.handle).close()
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.handles.keys()].map((id) => this.release(id)))
  }

  async *run(
    api: Pick<ExternalAgentRuntimeApi, 'createSession'>,
    id: string,
    cwd: string,
    options: GenerateOptions,
  ): AsyncGenerator<StreamChunk> {
    const { provider, signal } = options
    signal?.throwIfAborted()
    const prompt = taskPrompt(options.messages)
    let entry = this.handles.get(id)
    if (entry && (entry.provider !== provider || entry.cwd !== cwd)) {
      await this.release(id)
      signal?.throwIfAborted()
      entry = undefined
    }
    if (!entry) {
      entry = {
        provider,
        cwd,
        support: new HarnessSelectionSupport(),
        handle: api.createSession({
          agentId: brandId<AgentDefinitionId>(provider),
          cwd,
          ...(signal ? { signal } : {}),
        }),
      }
      this.handles.set(id, entry)
    }
    const aborted = Promise.withResolvers<never>()
    const abortSetup = () => aborted.reject(signal?.reason)
    signal?.addEventListener('abort', abortSetup, { once: true })
    let runtime: RuntimeSessionHandle
    try {
      if (signal?.aborted) abortSetup()
      runtime = await Promise.race([entry.handle, aborted.promise])
      signal?.throwIfAborted()
      // DSH may already be driving the next step while the harness is
      // acknowledging the preceding cancellation. Don't reconfigure it yet.
      await Promise.race([runtime.whenIdle(), aborted.promise])
      signal?.throwIfAborted()
      if (runtime.snapshot().state === 'detached') {
        await Promise.race([runtime.attach(signal), aborted.promise])
        signal?.throwIfAborted()
      }
      await Promise.race([
        applyHarnessSelection(
          runtime,
          {
            provider,
            model: options.model,
            ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
          },
          { support: entry.support, ...(signal ? { signal } : {}) },
        ),
        aborted.promise,
      ])
      signal?.throwIfAborted()
      if (runtime.snapshot().state !== 'idle')
        throw new Error('External subagent disconnected before submission')
    } catch (error) {
      // Evict synchronously so a retry never inherits a cancelled launch.
      // A non-cooperative adapter can still return a handle after the abort.
      if (this.handles.get(id) === entry) void this.release(id).catch(() => {})
      throw error
    } finally {
      signal?.removeEventListener('abort', abortSetup)
    }
    const done = Promise.withResolvers<void>()
    const inputId = brandId<InputId>(randomUUID())
    let turnId: TurnId | undefined
    let text = ''
    const off = runtime.subscribe(({ event, replay }) => {
      if (replay) return
      if (event.type === 'session.state' && ['failed', 'closed', 'detached'].includes(event.state)) {
        done.reject(new Error(event.failure?.message ?? 'External subagent disconnected'))
      }
      // The start can precede the receipt, and queued receipts have no turn ID.
      if (event.type === 'turn.started' && event.inputIds.includes(inputId)) turnId = event.turnId
      if (event.type === 'permission.requested')
        runtime.respondToPermission(event.request.id, { kind: 'cancelled' })
      if (event.type !== 'message.delta' && event.type !== 'turn.ended') return
      if (turnId === undefined || (event.turnId !== undefined && event.turnId !== turnId)) return
      if (event.type === 'message.delta' && event.role === 'assistant' && event.content.type === 'text')
        text += event.content.text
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
      const submitted = runtime.submit([{ type: 'text', text: prompt }], { inputId }).then((receipt) => {
        turnId ??= receipt.turnId
      })
      await Promise.all([submitted, done.promise])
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
