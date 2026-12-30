/**
 * Pure binding-transition helpers: how a {@link RuntimeBinding} evolves under
 * optimistic-concurrency persistence. No store access lives here.
 *
 * @module @dsh-ear/core/domain/bindings
 */

import type { RuntimeBinding } from '@dsh-ear/contracts'

/** Fields a transition may change; identity fields are never rewritten. */
export type BindingPatch = Partial<
  Pick<RuntimeBinding, 'externalSessionId' | 'resumeStrategy' | 'host' | 'status' | 'toolGuidanceSent'>
>

/**
 * Build the successor binding for one persisted transition: `revision` grows
 * by one and `updatedAt` is stamped, everything else carries over unless the
 * patch overrides it.
 * @param binding - the binding as last read or written.
 * @param patch - the fields this transition changes.
 * @param now - epoch milliseconds for `updatedAt`.
 * @returns the successor to persist with `expectedRevision = binding.revision`.
 */
export function nextBinding(binding: RuntimeBinding, patch: BindingPatch, now: number): RuntimeBinding {
  return {
    ...binding,
    ...patch,
    updatedAt: now,
    revision: binding.revision + 1,
  }
}

/**
 * Whether the binding may be re-attached at all. `closed` is terminal by
 * request; `unrecoverable` is terminal by failure; only `active` resumes.
 * @param binding - the persisted binding.
 */
export function bindingIsResumable(binding: RuntimeBinding): boolean {
  return binding.status === 'active'
}
