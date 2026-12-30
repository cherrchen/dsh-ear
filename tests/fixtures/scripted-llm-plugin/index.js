/**
 * Fixture plugin for the child-process host lanes
 * (`tests/integration/dsh-host-crash.spec.ts`).
 *
 * A plain cordis plugin (no build step, no upstream imports), mirroring the
 * in-process `tests/integration/support/scripted-llm.ts` helper for a host
 * the spec cannot reach into: it registers the `scripted` provider whose
 * stream logs every call as one JSON line to `SCRIPTED_CALLS_LOG` and then
 * hangs until the call's abort signal fires — exactly what a lane needs to
 * hold a native subagent mid-turn across a host SIGKILL. It also selects
 * `scripted/plain` as the deployment default model, so a delegated child
 * resolves a real (free) route without any client interaction.
 */

export const name = 'ear-fixture-scripted-llm'

const PROVIDER = 'scripted'
const MODELS = ['plain', 'deep']
const CALLS_LOG = process.env.SCRIPTED_CALLS_LOG

export function apply(ctx) {
  const llm = ctx.get('llm')
  const defaults = ctx.get('agentDefaultModel')
  if (llm === undefined || defaults === undefined) {
    throw new Error('ear-fixture-scripted-llm requires the llm and agentDefaultModel services')
  }

  const info = (model) => ({ provider: PROVIDER, id: model, name: model })

  async function appendCall(options) {
    if (CALLS_LOG === undefined || CALLS_LOG === '') return
    const text = (options.messages ?? [])
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => block?.type === 'text')
      .map((block) => String(block.text))
      .join('\n')
    const line = JSON.stringify({ ts: Date.now(), model: String(options.model ?? ''), text }) + '\n'
    const { appendFile } = await import('node:fs/promises')
    await appendFile(CALLS_LOG, line).catch(() => {})
  }

  async function* stream(options) {
    await appendCall(options)
    // Hang until the call is aborted: the caller either dies with its host
    // (SIGKILL lane) or is cancelled during a graceful drain.
    await new Promise((resolve, reject) => {
      if (options.signal?.aborted === true) {
        reject(new Error('aborted'))
        return
      }
      options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }

  llm.registerAdapter([PROVIDER], {
    providerInfo: () => ({ id: PROVIDER, name: 'Scripted' }),
    providerRetryPolicy: () => undefined,
    listModels: async () => MODELS.map(info),
    resolveModel: async (_provider, model) => info(model),
    prepareCall: async (_provider, model) => ({ model: info(model), stream }),
  })

  // The deployment default: delegation route resolution falls back to it.
  Promise.resolve(defaults.saveSelection({ provider: PROVIDER, model: 'plain' })).catch(() => {})
}
