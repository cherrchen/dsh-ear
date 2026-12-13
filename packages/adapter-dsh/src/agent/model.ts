/**
 * `Agent.model` for external sessions.
 *
 * Phase B changes the contract from "always refuse" to "virtual model routing
 * label": a session remembers the virtual `<runtime-id>/<model>` selection it
 * was created with (or last switched to within the same runtime), exposes it
 * through `current()`, and accepts same-runtime switches by mapping the
 * virtual model onto the harness's own model configuration option. Cross-
 * runtime and native↔external switches stay unsupported: the runtime is the
 * model authority and there is no verified bridge between harnesses.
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
  /** Append a durable `model/selection` event and apply the harness switch. */
  readonly apply: (selection: ModelSelection, option: { readonly id: string }) => void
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
      if (selection.provider !== hooks.providerId) {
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
      const option = hooks.configOptions().find((entry) => entry.category === 'model' || entry.id === 'model')
      if (option === undefined) {
        throw unsupported(
          'model.select',
          `external runtime "${hooks.providerId}" advertises no model configuration option`,
        )
      }
      if (!option.values.some((value) => value.value === selection.model)) {
        throw unsupported(
          'model.select',
          `external runtime "${hooks.providerId}" does not offer model "${selection.model}" in "${option.id}"`,
        )
      }
      hooks.apply(selection, option)
    },
  }
}
