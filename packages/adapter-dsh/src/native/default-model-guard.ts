/**
 * Deployment-default guard for virtual model routes.
 *
 * The native session controller saves every picker selection as the
 * deployment default right after `agent.model.select` returns — including a
 * virtual external-runtime label, which must never become the default new
 * native chats open with. Restoring the default after the fact races the
 * write chain and briefly leaves the virtual label persisted; refusing the
 * write up front removes the race entirely.
 *
 * The wrapper intercepts only selections whose provider is a currently
 * routable virtual provider at call time; every other save delegates to the
 * original method unchanged. Disposing restores the original descriptor,
 * mirroring the blank-reuse and preset guards.
 *
 * @module @dsh-ear/adapter-dsh/native/default-model-guard
 */

import type { ModelSelection } from '@deepseek-ai/dsh-agent'

/** The default-model service slice this guard intercepts. */
interface DefaultModelService {
  saveSelection(selection: ModelSelection): Promise<void>
}

/** Structural host context slice (only `get` is used). */
export interface DefaultModelGuardHost {
  get(name: 'agentDefaultModel'): unknown
}

/**
 * Install the guard on the live `agentDefaultModel` service.
 *
 * @param host - host context that may provide `agentDefaultModel`.
 * @param isVirtual - whether the selection names a currently routed virtual provider.
 * @returns disposer restoring the original service method.
 */
export function installDefaultModelGuard(
  host: DefaultModelGuardHost,
  isVirtual: (selection: ModelSelection) => boolean,
): () => void {
  const defaults = host.get('agentDefaultModel') as DefaultModelService | undefined
  if (defaults === undefined || typeof defaults.saveSelection !== 'function') return () => {}
  const original = defaults.saveSelection
  const own = Object.getOwnPropertyDescriptor(defaults, 'saveSelection')
  const guarded = function guardedSaveSelection(
    this: DefaultModelService,
    selection: ModelSelection,
  ): Promise<void> {
    // A virtual route is a promotion label, never an inference endpoint:
    // persisting it as the deployment default would open new native chats on
    // a provider that cannot serve them.
    if (isVirtual(selection)) return Promise.resolve()
    return original.call(this, selection)
  }
  defaults.saveSelection = guarded
  return () => {
    if (defaults.saveSelection !== guarded) return
    if (own) Object.defineProperty(defaults, 'saveSelection', own)
    else Reflect.deleteProperty(defaults, 'saveSelection')
  }
}
