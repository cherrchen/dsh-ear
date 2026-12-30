/**
 * Preset-selection guard for external sessions.
 *
 * External sessions are preset-free by contract: their Agent composition is
 * fixed at creation and the recorded `agentPreset` is an unknown sentinel, so
 * no preset may ever be selected for them. The Agent scope is pre-bound to a
 * private parent, which makes the registry's `bindScopeParent` throw — but
 * that raw scope error is not one native callers understand.
 *
 * The native "New Session" path probes `agentPresets.select` on any *blank*
 * session before reusing it, which includes a freshly promoted external
 * session that has no turn yet. The registry reports a refused composition
 * switch as `agent-preset/locked`, and that probe deliberately treats the
 * code as "this blank is not reusable" (it mints a fresh session instead).
 * This guard translates the preset-free refusal into that contract code so
 * blank external sessions are declined cleanly instead of failing session
 * creation with a `dsh-scope` internal error.
 *
 * @module @dsh-ear/adapter-dsh/lifecycle/preset-guard
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { installServiceGuard } from './service-guard.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Composition of a blank session cannot be switched (external sessions). */
    'agent-preset/locked': { readonly sessionId: SessionId; readonly agentPreset: string }
  }
}

/** The preset service slice this guard intercepts. */
interface PresetSelectService {
  select(agent: unknown, agentPreset: string): Promise<string>
}

/** Structural host context slice (only `get` is used). */
export interface PresetGuardHost {
  get(name: 'agentPresets'): unknown
}

/** Whether the agent is one this guard protects (external, preset-free). */
export type PresetFreePredicate = (agent: unknown) => boolean

/** Session identity carried by an agent passed to the registry. */
function agentIdOf(agent: unknown): SessionId | undefined {
  const id = (agent as { id?: unknown } | undefined)?.id
  return typeof id === 'string' ? (id as SessionId) : undefined
}

/**
 * Install the guard on the live `agentPresets` service.
 *
 * The wrapper only intercepts agents accepted by `isPresetFree`; every other
 * call delegates to the original method unchanged. Disposing restores the
 * original when the wrapper is still installed.
 *
 * @param host - host context that may provide `agentPresets`.
 * @param isPresetFree - predicate selecting external, preset-free agents.
 * @returns disposer restoring the original service method.
 */
export function installPresetSelectGuard(
  host: PresetGuardHost,
  isPresetFree: PresetFreePredicate,
): () => void {
  const presets = host.get('agentPresets') as PresetSelectService | undefined
  if (presets === undefined || typeof presets.select !== 'function') return () => {}
  const original = presets.select
  const guard = function guardedSelect(
    this: PresetSelectService,
    agent: unknown,
    agentPreset: string,
  ): Promise<string> {
    if (isPresetFree(agent)) {
      const sessionId = agentIdOf(agent)
      return Promise.reject(
        new RemoteError(
          'agent-preset/locked',
          'external sessions are preset-free and cannot switch composition',
          { sessionId: sessionId as SessionId, agentPreset },
        ),
      )
    }
    return original.call(this, agent, agentPreset)
  }
  return installServiceGuard(presets, 'select', guard)
}
