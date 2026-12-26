/**
 * The Runtime Event Contract: the protocol-neutral projection of what an
 * external harness reported. Events are OBSERVATIONS (AD-09): consuming a
 * `tool.observed` event never executes anything, and no event may be
 * synthesized for facts the harness did not report (model requests, token
 * usage, system prompts, unobservable reasoning steps).
 *
 * @module @dsh-ear/contracts/events
 */

import type { ToolCallContent, OutputContent } from './content.ts'
import type { RuntimeFailure } from './errors.ts'
import type {
  ContributedToolId,
  ExternalSessionId,
  InputId,
  ObservedToolCallId,
  PermissionRequestId,
  RuntimeSessionId,
  TurnId,
} from './ids.ts'
import type { JsonValue } from './json.ts'
import type { ExecutionBoundary, SessionState, TurnOutcome } from './session.ts'

/** Category hint for an observed tool call; drives presentation only. */
export type ObservedToolKind =
  'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch-mode' | 'other'

/** Lifecycle of an observed tool call as reported by the harness. */
export type ObservedToolStatus = 'pending' | 'in-progress' | 'completed' | 'failed'

/**
 * Who executed an observed tool call. The framework never executes
 * `harness-native` calls; `contributed-tool` calls are executed only through
 * the Tool Contribution authorization path, never because this event arrived.
 */
export type ObservedToolOrigin = 'harness-native' | 'contributed-tool'

/** The merged, current snapshot of one observed tool call. */
export interface ObservedToolCall {
  readonly id: ObservedToolCallId
  readonly title: string
  readonly kind: ObservedToolKind
  readonly status: ObservedToolStatus
  readonly origin: ObservedToolOrigin
  /** Set when `origin` is `contributed-tool` and the call targeted a known contributed tool. */
  readonly contributedToolId?: ContributedToolId
  readonly content: readonly ToolCallContent[]
  readonly locations: readonly { readonly path: string; readonly line?: number }[]
  readonly rawInput?: JsonValue
  readonly rawOutput?: JsonValue
}

/** One entry of a harness-published plan. */
export interface PlanEntry {
  readonly content: string
  readonly priority: 'high' | 'medium' | 'low'
  readonly status: 'pending' | 'in-progress' | 'completed'
}

/** One option the harness offers for a permission request. */
export interface PermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: 'allow-once' | 'allow-always' | 'reject-once' | 'reject-always'
}

/** A harness asking the host user to approve one of its own operations. */
export interface PermissionRequest {
  readonly id: PermissionRequestId
  readonly turnId?: TurnId
  readonly toolCall?: ObservedToolCall
  readonly options: readonly PermissionOption[]
  /**
   * The child session this request belongs to (ADR-0016). Present keeps the
   * request alive past the parent turn's end: it settles when THAT child is
   * cancelled or reports `idle`+`cancelled`, or when the whole session ends.
   */
  readonly childSessionId?: ExternalSessionId
}

/**
 * Snapshot of one harness-owned child session exactly as reported (ADR-0016).
 * The runtime never synthesizes activity: `unconfirmed` is the only
 * framework-assigned value, for replayed history that cannot confirm work.
 */
export interface ChildSessionSnapshot {
  readonly id: ExternalSessionId
  /** Immediate parent; absent means this runtime session itself is the parent. */
  readonly parentId?: ExternalSessionId
  readonly title?: string
  readonly description?: string
  readonly activity: 'running' | 'requires-action' | 'idle' | 'unknown' | 'unconfirmed'
  readonly stopReason?: string
  readonly error?: { readonly message: string; readonly code?: string }
  readonly cancellable: boolean
  readonly cwd?: string
  readonly additionalDirectories?: readonly string[]
  /** Protocol-specific facts worth keeping (e.g. `stateRaw` for unrecognized states). */
  readonly details?: { readonly stateRaw?: string }
}

/** The host's answer to a permission request. */
export type PermissionOutcome =
  { readonly kind: 'selected'; readonly optionId: string } | { readonly kind: 'cancelled' }

/** One runtime-owned configuration option (model, mode, reasoning effort, …). */
export interface ConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  /** Semantic category hint, e.g. `model`, `mode`, `thought-level`; unknown categories are opaque. */
  readonly category?: string
  readonly currentValue: string
  readonly values: readonly { readonly value: string; readonly name: string; readonly description?: string }[]
}

/** A slash command the harness advertises. */
export interface AvailableCommand {
  readonly name: string
  readonly description: string
  readonly inputHint?: string
}

/** Usage figures exactly as reported by the harness; never derived or estimated by the framework. */
export interface ReportedUsage {
  readonly contextUsed?: number
  readonly contextSize?: number
  readonly cost?: { readonly amount: number; readonly currency: string }
}

/** One runtime event. */
export type RuntimeEvent =
  | { readonly type: 'session.state'; readonly state: SessionState; readonly failure?: RuntimeFailure }
  | { readonly type: 'turn.started'; readonly turnId: TurnId; readonly inputIds: readonly InputId[] }
  | {
      readonly type: 'turn.ended'
      readonly turnId: TurnId
      readonly outcome: TurnOutcome
      /**
       * Execution boundary at turn end: `confirmed` only when the native
       * prompt actually completed/acknowledged; `unknown` for forced close,
       * detach, transport loss or a failed prompt — even when `outcome` reads
       * `cancelled`. Absent on envelopes replayed from before the field existed.
       */
      readonly execution?: ExecutionBoundary
    }
  | {
      readonly type: 'message.delta'
      readonly turnId?: TurnId
      /** Harness-assigned message identity, when the protocol provides one. */
      readonly messageId?: string
      readonly role: 'assistant' | 'user'
      readonly content: OutputContent
    }
  | {
      readonly type: 'reasoning.delta'
      readonly turnId?: TurnId
      readonly messageId?: string
      readonly content: OutputContent
    }
  | { readonly type: 'tool.observed'; readonly turnId?: TurnId; readonly call: ObservedToolCall }
  | { readonly type: 'plan.updated'; readonly turnId?: TurnId; readonly entries: readonly PlanEntry[] }
  | { readonly type: 'permission.requested'; readonly request: PermissionRequest }
  | {
      readonly type: 'permission.resolved'
      readonly requestId: PermissionRequestId
      readonly outcome: PermissionOutcome
    }
  | { readonly type: 'config.updated'; readonly options: readonly ConfigOption[] }
  | { readonly type: 'commands.updated'; readonly commands: readonly AvailableCommand[] }
  | { readonly type: 'session.info'; readonly title?: string }
  | { readonly type: 'usage.reported'; readonly turnId?: TurnId; readonly usage: ReportedUsage }
  | {
      /** One harness-owned child session announced or patched (ADR-0016). */
      readonly type: 'child-session.updated'
      readonly child: ChildSessionSnapshot
    }
  | {
      /**
       * One runtime event belonging to a child session, never to the parent.
       * Never nested: grandchildren carry their own child id in a sibling event.
       */
      readonly type: 'child-session.event'
      readonly childId: ExternalSessionId
      readonly event: RuntimeEvent
    }
  | {
      /**
       * A message between sessions (parent→child, child→parent, or other
       * known sessions) — never a user message. `replace` carries the whole
       * message; `append` continues a previously reported one.
       */
      readonly type: 'session.message'
      readonly messageId: string
      readonly senderId?: ExternalSessionId
      readonly recipientId?: ExternalSessionId
      readonly content: readonly OutputContent[]
      readonly update: 'replace' | 'append'
    }
  | {
      /** A harness event with no equivalent above; consumers that do not know `namespace` ignore it. */
      readonly type: 'extension'
      readonly namespace: string
      readonly name: string
      readonly turnId?: TurnId
      readonly payload: JsonValue
    }

/** The event type discriminants. */
export type RuntimeEventType = RuntimeEvent['type']

/** One event as delivered to subscribers. */
export interface RuntimeEventEnvelope {
  readonly sessionId: RuntimeSessionId
  /** Dense, per-session, monotonic delivery sequence starting at 0. */
  readonly seq: number
  /** Epoch milliseconds when the framework received the event. */
  readonly at: number
  /**
   * The harness replayed this event from its own history while re-attaching
   * (`load` strategy). Hosts that already hold that history must not record it again.
   */
  readonly replay?: true
  readonly event: RuntimeEvent
}

/** Subscriber callback; must not throw (failures are contained and logged). */
export type RuntimeEventListener = (envelope: RuntimeEventEnvelope) => void
