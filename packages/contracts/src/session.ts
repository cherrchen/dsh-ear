/**
 * Session lifecycle, runtime binding and turn vocabulary.
 *
 * A runtime session is the framework's handle on exactly one native session
 * of one external harness. Its {@link RuntimeBinding} is the durable identity
 * that lets the framework re-attach to that same native session later; it is
 * never re-created by replaying host history into a new harness session.
 *
 * @module @dsh-ear/contracts/session
 */

import type { AgentCapabilities } from './capabilities.ts'
import type { InputContent } from './content.ts'
import type { RuntimeFailure } from './errors.ts'
import type {
  AgentDefinitionId,
  ExternalSessionId,
  InputId,
  RuntimeId,
  RuntimeSessionId,
  TurnId,
} from './ids.ts'

/**
 * Live lifecycle state of one runtime session.
 *
 * - `starting`: the runtime connection or native session is being created/re-attached.
 * - `idle`: attached; no turn is running.
 * - `running`: a turn is running.
 * - `detached`: the runtime connection is gone but the binding is intact; the
 *   next operation re-attaches through the native resume path.
 * - `closing` / `closed`: explicit close in progress / done; terminal.
 * - `failed`: the session can no longer be served (e.g. native resume
 *   unavailable); terminal and fail-closed.
 */
export type SessionState = 'starting' | 'idle' | 'running' | 'detached' | 'closing' | 'closed' | 'failed'

/**
 * Negotiated session-level instructions the host asked the harness to apply
 * (ACP `systemPrompt` append). `version` is the durable identity — only it is
 * persisted in the binding; `text` is retained privately by the live session
 * for re-attachment.
 */
export interface SessionInstructions {
  /** Caller-chosen, non-empty version marker; persisted on the binding. */
  readonly version: string
  /** Non-empty instruction text; applied with `append` semantics only. */
  readonly text: string
}

/**
 * How far a running turn's end can be confirmed at an execution boundary.
 *
 * - `idle`: no turn is executing.
 * - `running`: a turn is executing.
 * - `cancel-requested`: cancellation was initiated but the harness has not
 *   acknowledged it; new tool executions are denied.
 * - `confirmed`: the native prompt actually completed/acknowledged the end
 *   (including a cancelled stop reason).
 * - `unknown`: the turn's end could not be confirmed — forced close, detach,
 *   transport loss or a failed prompt; the native session may still be working.
 */
export type ExecutionBoundary = 'idle' | 'running' | 'cancel-requested' | 'confirmed' | 'unknown'

/** How a persisted binding re-attaches to its native session. */
export type ResumeStrategy =
  /** Re-attach without history replay (ACP `session/resume`). */
  | 'resume'
  /** Re-attach with harness-side history replay (ACP `session/load`); replayed events are marked `replay`. */
  | 'load'
  /** The harness cannot re-attach; a cold binding fails closed. */
  | 'none'

/** Optional link from a runtime session to the host session it serves. */
export interface HostSessionLink {
  /** Host kind, e.g. `dsh`. */
  readonly kind: string
  /** Host-owned session reference. */
  readonly ref: string
}

/** The durable identity of one runtime session. */
export interface RuntimeBinding {
  readonly sessionId: RuntimeSessionId
  readonly runtimeId: RuntimeId
  readonly agentDefinitionId: AgentDefinitionId
  /** Absent only while the native session is still being created. */
  readonly externalSessionId?: ExternalSessionId
  /** Absolute working directory the native session was created in. */
  readonly cwd: string
  readonly resumeStrategy: ResumeStrategy
  readonly host?: HostSessionLink
  /** Version of the {@link SessionInstructions} negotiated at creation, when any. */
  readonly instructionsVersion?: string
  /** This native session may retain tool guidance without a base prompt. */
  readonly toolGuidanceSent?: boolean
  /** `active`: may be re-attached; `closed`: explicitly closed; `unrecoverable`: fail-closed forever. */
  readonly status: 'active' | 'closed' | 'unrecoverable'
  /** Epoch milliseconds. */
  readonly createdAt: number
  readonly updatedAt: number
  /** Monotonic binding revision; each persisted change increments it. */
  readonly revision: number
}

/** How a submitted input is delivered relative to a running turn. */
export type DeliveryMode =
  /** Queue behind the running turn; starts its own turn. */
  | 'queue'
  /** Deliver into the running turn; refused with `UNSUPPORTED` when steering is not supported. */
  | 'steer'

/** One admitted input item. */
export interface InputItem {
  readonly id: InputId
  readonly content: readonly InputContent[]
}

/** Why a turn ended. */
export type TurnOutcome =
  | { readonly kind: 'completed' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'refused'; readonly reason?: string }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'max-turn-requests' }
  | { readonly kind: 'failed'; readonly failure: RuntimeFailure }

/** Read-only snapshot of one runtime session. */
export interface RuntimeSessionSnapshot {
  readonly binding: RuntimeBinding
  readonly state: SessionState
  /** Whether a blank refresh can replace the native session without losing work or children. */
  readonly canRefreshBlankSession: boolean
  /** Capabilities negotiated by the current connection; absent while not attached. */
  readonly capabilities?: AgentCapabilities
  readonly activeTurnId?: TurnId
  /** Execution boundary of the running/last turn; `idle` before the first turn. */
  readonly execution?: ExecutionBoundary
  /** Inputs admitted but not yet started, in delivery order. */
  readonly queued: readonly InputItem[]
  /** Present when `state` is `failed` or the last operation failed. */
  readonly failure?: RuntimeFailure
}
