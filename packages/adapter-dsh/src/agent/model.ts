/**
 * `Agent.model` for external sessions.
 *
 * Phase B changes the contract from "always refuse" to "virtual model routing
 * label": a session remembers the virtual `<runtime-id>/<model>` selection it
 * was created with (or last switched to within the same runtime), exposes it
 * through `current()`, and accepts same-runtime switches by mapping the
 * virtual model onto the harness's own model configuration option. Cross-
 * runtime and native selections are handed off to a new session when the
 * host integration supplies a handoff hook; without that hook they remain
 * unsupported because there is no verified bridge between harnesses.
 *
 * `current()` still never fabricates an inference route: the returned
 * provider is one of this plugin's virtual providers, registered through
 * `ctx.llm.registerAdapter`, whose `stream()` fails closed.
 */

import type { Model, ModelSelection } from '@deepseek-ai/dsh-agent'
import { unsupported } from '@dsh-ear/contracts'

/**
 * Provider tag on `Agent.options` only — honest metadata marking the agent
 * as externally driven. It is NEVER returned by `model.current()`.
 */
export const EXTERNAL_MODEL_PROVIDER = 'dsh-ear'

/** What the agent needs to know about DSH-side model routing for one session. */
export interface ExternalModelHooks {
  /** The virtual provider id this session is routable under (its agent definition id). */
  readonly providerId: string
  /** The selection currently recorded on the session, if any. */
  readonly current: () => Readonly<ModelSelection> | undefined
  /** Declared model ids for this provider, when the runtime declares any. */
  readonly declaredModels: () => readonly string[] | undefined
  /** Current harness config options, looked up at switch time. */
  readonly configOptions: () => readonly {
    readonly id: string
    readonly category?: string
    readonly currentValue: string
    readonly values: readonly { readonly value: string }[]
  }[]
  /** Record the durable `model/selection` and apply it to the harness. */
  readonly apply: (selection: ModelSelection) => void
  /**
   * Fail a pick while the session is busy — a turn is running or a
   * cross-runtime handoff is in flight. Checked before any routing
   * validation so a busy agent refuses every pick the same way.
   */
  readonly assertSelectable?: () => void
  /**
   * Open a Session for a model this harness does not serve (a native model or
   * another harness). Absent keeps cross-runtime selection unsupported.
   */
  readonly handoff?: (selection: ModelSelection) => void
}

/**
 * Build the `Model` facade for one external session.
 * @param hooks - routing hooks supplied by the agent.
 * @returns the `Model` the session controller and native picker read.
 */
export function createExternalModel(hooks: ExternalModelHooks): Model {
  return {
    current(): Readonly<ModelSelection> | undefined {
      return hooks.current()
    },
    select(selection: ModelSelection): void {
      hooks.assertSelectable?.()
      if (selection.provider !== hooks.providerId) {
        if (hooks.handoff !== undefined) {
          hooks.handoff(selection)
          return
        }
        throw unsupported(
          'model.select',
          `cross-runtime model switching is not supported: this external session is routed to "${hooks.providerId}"`,
        )
      }
      const declared = hooks.declaredModels()
      if (declared !== undefined && !declared.includes(selection.model)) {
        throw unsupported(
          'model.select',
          `model "${selection.model}" is not declared by external runtime "${hooks.providerId}"`,
        )
      }
      const options = hooks.configOptions()
      const option = options.find((entry) => entry.category === 'model' || entry.id === 'model')
      if (option === undefined) {
        // No options at all means the runtime is detached: record the pick now
        // and let the agent apply it when the attach advertises the harness
        // configuration. A harness that does advertise options but no model
        // option is a real "this harness cannot switch models" answer.
        if (options.length > 0) {
          throw unsupported(
            'model.select',
            `external runtime "${hooks.providerId}" advertises no model configuration option`,
          )
        }
        hooks.apply(selection)
        return
      }
      if (!option.values.some((value) => value.value === selection.model)) {
        throw unsupported(
          'model.select',
          `external runtime "${hooks.providerId}" does not offer model "${selection.model}" in "${option.id}"`,
        )
      }
      hooks.apply(selection)
    },
  }
}
