/**
 * Fixture plugin for the B0 native-seams probe lane
 * (`tests/integration/dsh-host-native-seams.probe.spec.ts`).
 *
 * A plain cordis plugin (no build step, no upstream imports): the patch row
 * mounts this package and injects `llm` + `agentDefaultModel`. `apply`
 * registers a virtual provider `probe-ext` whose adapter advertises models
 * m1/m2, resolves them, and whose stream always throws — every dispatch is
 * counted so the spec can prove whether a model call was ever attempted.
 *
 * It also records, into the `earNativeSeams` service the spec reads:
 * - every `agent/pre-step` payload (agent id, turn, step, modelSelection),
 * - every `model/selection` session event,
 * - an optional default-restoration hook (P5): while `restoreDefault` is
 *   set, a `model/selection` event for `probe-ext` synchronously captures
 *   `agentDefaultModel.currentSelection()` and schedules
 *   `saveSelection(previous)` on a macrotask — reproducing the client's
 *   "restore the previous default" behavior against the real save pipeline.
 *
 * `preStepMode` flips the pre-step listener between pass-through (`next()`)
 * and `{ kind: 'reject' }` so the spec can observe interception (P4).
 */

export const name = 'ear-fixture-native-seams'

const PROVIDER = 'probe-ext'
const MODELS = [
  { provider: PROVIDER, id: 'm1', name: 'Probe M1' },
  { provider: PROVIDER, id: 'm2', name: 'Probe M2' },
]

export function apply(ctx) {
  const llm = ctx.get('llm')
  const defaults = ctx.get('agentDefaultModel')
  if (llm === undefined || defaults === undefined) {
    throw new Error('ear-fixture-native-seams requires the llm and agentDefaultModel services')
  }

  const state = {
    provider: PROVIDER,
    models: MODELS.map((model) => model.id),
    prepareCalls: 0,
    streamCalls: 0,
    preSteps: [],
    modelSelections: [],
    restores: [],
    restoreErrors: [],
    preStepMode: 'pass',
    restoreDefault: false,
  }

  async function* failingStream() {
    throw new Error('probe-ext adapter stream reached: the virtual provider has no backend')
  }

  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: 'Probe Provider' }
    },
    providerRetryPolicy() {
      return undefined
    },
    async listModels(provider) {
      return MODELS.filter((model) => model.provider === provider)
    },
    async resolveModel(provider, model) {
      const known = MODELS.find((entry) => entry.provider === provider && entry.id === model)
      return { provider, id: model, name: known?.name ?? `Probe ${model}` }
    },
    async prepareCall(provider, model, signal) {
      state.prepareCalls += 1
      return {
        model: await adapter.resolveModel(provider, model, signal),
        stream: () => {
          state.streamCalls += 1
          return failingStream()
        },
      }
    },
  }

  llm.registerAdapter([PROVIDER], adapter)

  ctx.on('agent/pre-step', async (payload, next) => {
    const selection = payload.modelSelection
    state.preSteps.push({
      agentId: payload.agent.id,
      turn: payload.turn,
      step: payload.step,
      provider: selection?.provider,
      model: selection?.model,
      reasoningEffort: selection?.reasoningEffort,
    })
    if (state.preStepMode === 'reject') return { kind: 'reject' }
    return next()
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection') return
    state.modelSelections.push({ sessionId: session.id, selection: event.data })
    if (!state.restoreDefault) return
    const selection = event.data
    if (selection === null || selection === undefined || selection.provider !== PROVIDER) return
    const prev = defaults.currentSelection()
    const snapshot = {
      provider: prev.provider,
      model: prev.model,
      ...(prev.reasoningEffort === undefined ? {} : { reasoningEffort: prev.reasoningEffort }),
    }
    state.restores.push({ sessionId: session.id, previous: snapshot })
    setTimeout(() => {
      defaults.saveSelection(snapshot).catch((error) => {
        state.restoreErrors.push(String(error))
      })
    }, 0)
  })

  ctx.provide('earNativeSeams', state)
}
