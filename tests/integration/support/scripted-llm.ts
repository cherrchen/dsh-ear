/**
 * A scripted native model provider for real-host lanes: the genuine agent
 * loop runs against it, with no network access, credentials, or cost.
 */
import { service } from './host.ts'

export const SCRIPTED_PROVIDER = 'scripted'

/** One model request as the native loop issued it. */
export interface ScriptedCall {
  readonly model: string
  /** Every text block of the request, newest last. */
  readonly text: string
  readonly tools: readonly string[]
}

/** What the scripted model answers: text, or one tool call. */
export type ScriptedReply =
  { readonly text: string } | { readonly tool: string; readonly args: Record<string, unknown> }

export interface ScriptedLlm {
  readonly calls: ScriptedCall[]
}

/**
 * Register the scripted provider on a booted host.
 * @param ctx - booted host root context.
 * @param reply - produces the answer; it may wait, and should observe `signal`.
 * @param models - model ids to list in the native catalog.
 */
export function installScriptedLlm(
  ctx: unknown,
  reply: (call: ScriptedCall, signal: AbortSignal | undefined) => Promise<ScriptedReply> = async () => ({
    text: 'scripted reply',
  }),
  models: readonly string[] = ['plain', 'deep'],
): ScriptedLlm {
  const calls: ScriptedCall[] = []
  const info = (model: string) => ({ provider: SCRIPTED_PROVIDER, id: model, name: model })
  async function* stream(options: any) {
    const call: ScriptedCall = {
      model: String(options.model ?? ''),
      text: (options.messages ?? [])
        .flatMap((message: any) => (Array.isArray(message.content) ? message.content : []))
        .filter((block: any) => block?.type === 'text')
        .map((block: any) => String(block.text))
        .join('\n'),
      tools: (options.tools ?? []).map((tool: any) => String(tool.name)),
    }
    calls.push(call)
    const answer = await reply(call, options.signal)
    if ('text' in answer) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: answer.text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: answer.text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const id = `call-${calls.length}`
    const input = JSON.stringify(answer.args)
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id, name: answer.tool, argumentsDelta: input }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id, name: answer.tool, arguments: input },
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
  service<any>(ctx, 'llm').registerAdapter([SCRIPTED_PROVIDER], {
    providerInfo: () => ({ id: SCRIPTED_PROVIDER, name: 'Scripted' }),
    providerRetryPolicy: () => undefined,
    listModels: async () => models.map(info),
    resolveModel: async (_provider: string, model: string) => info(model),
    prepareCall: async (_provider: string, model: string) => ({ model: info(model), stream }),
  })
  return { calls }
}
