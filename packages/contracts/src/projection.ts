/**
 * The client-visible projection value of one external-agent session.
 *
 * This is the WIRE shape of the `externalAgentRuntime` session projection:
 * a pure-JSON fold of the plugin's own `plugin:dsh-ear/*`
 * session records plus the native approval audit pair. It exists so the
 * browser can tell an external session apart from a native one and render
 * runtime-owned state (status, config options, pending asks) without any
 * fabricated native events.
 *
 * @module @dsh-ear/contracts/projection
 */

import type { AgentCapabilities } from './capabilities.ts'
import type { AvailableCommand, ConfigOption, ReportedUsage } from './events.ts'
import type { RuntimeFailure } from './errors.ts'
import type { SessionState, TurnOutcome } from './session.ts'

/** One harness permission request still awaiting a host answer. */
export interface ExternalPendingPermission {
  /** The harness-assigned request id (`permission.resolved` retires it). */
  readonly id: string
  /** Runtime turn the request belongs to, when the harness reported one. */
  readonly turnId?: string
  /** Display title of the tool call being approved, when reported. */
  readonly toolName?: string
}

/**
 * Whole current value of the `externalAgentRuntime` projection for one
 * session. `isExternal` is the ownership marker: it flips true when the
 * durable `plugin:.../binding` record is folded, which also makes native
 * forks of external sessions recognizable.
 */
export interface ExternalAgentRuntimeProjection {
  /** Whether this session is driven by an external harness. */
  readonly isExternal: boolean
  /** Configured agent definition id, once the binding record is known. */
  readonly agentDefinitionId?: string
  /** Durable binding lifecycle (`active` | `closed` | `unrecoverable`). */
  readonly bindingStatus?: string
  /** Latest `session.state` reported by the runtime, when attached. */
  readonly runtimeState?: SessionState
  /** Failure facts of the latest failed/closed runtime state. */
  readonly runtimeFailure?: RuntimeFailure
  /** Capabilities negotiated at the last attach, when reported. */
  readonly capabilities?: AgentCapabilities
  /** Latest `config.updated` option list (runtime-owned model/mode/effort). */
  readonly configOptions: readonly ConfigOption[]
  /** Latest `commands.updated` slash-command list. */
  readonly commands: readonly AvailableCommand[]
  /** Permission requests reported but not yet resolved. */
  readonly pendingPermissions: readonly ExternalPendingPermission[]
  /** `approval/asked` ids without their `approval/decided` yet. */
  readonly pendingApprovals: readonly string[]
  /** Outcome of the most recent runtime `turn.ended`. */
  readonly lastTurnOutcome?: TurnOutcome
  /** Latest `session.info` title, when the harness reported one. */
  readonly title?: string
  /** Latest `usage.reported` figures, exactly as the harness sent them. */
  readonly usage?: ReportedUsage
  /**
   * External session created for this native blank Session after the user
   * picked a virtual external-runtime model in the native picker. The browser
   * navigates to that session; the marker keeps the promotion idempotent.
   */
  readonly promotedSessionId?: string
  /**
   * Native (or other-harness) Session created for this EXTERNAL session after
   * the user picked a model outside the current harness. The browser navigates
   * to it; this external session stays in history, and the marker keeps the
   * handoff idempotent.
   */
  readonly handoffSessionId?: string
  /** Failure text when a handoff could not create its target Session. */
  readonly handoffError?: string
  /**
   * Failure text when a promotion (or a refused native-side switch) rolled
   * the virtual selection back. Cleared by the next model selection and by a
   * successful promotion.
   */
  readonly promotionError?: string
  /**
   * Native-subagent delegation access for this external session
   * (ADR-0015): present once the session's ledger holds any access record;
   * `enabled` mirrors the latest one.
   */
  readonly nativeSubagents?: { readonly enabled: boolean }
  /**
   * Harness-owned child projection identity (ADR-0016): present on sessions
   * whose own log carries the `plugin:dsh-ear/child` marker. `isExternal`
   * stays false for them — they are not runtime-driven sessions, and every
   * consumer of `isExternal` (promotion, composer ownership) must keep
   * treating them as foreign.
   */
  readonly harnessChild?: {
    readonly externalSessionId: string
    readonly agentDefinitionId: string
    readonly activity: 'running' | 'requires-action' | 'idle' | 'unknown' | 'unconfirmed' | 'disconnected'
    readonly stopReason?: string
    readonly error?: { readonly message: string; readonly code?: string }
    readonly description?: string
    readonly title?: string
    readonly cancellable: boolean
  }
}
