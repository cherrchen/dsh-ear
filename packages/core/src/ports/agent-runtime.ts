/**
 * Agent Runtime Port and Agent Session Port: the driven ports every harness
 * adapter (Generic ACP, future Codex App Server, Claude Agent SDK, …)
 * implements. The core never learns which protocol sits behind them.
 *
 * Adapters translate; they do not orchestrate. Queueing, turn identity,
 * lifecycle, persistence and tool authority stay in the core.
 *
 * @module @dsh-ear/core/ports/agent-runtime
 */

import type {
  AgentCapabilities,
  AgentDefinition,
  AgentProbe,
  ConfigOption,
  ExternalSessionId,
  InputItem,
  PermissionOutcome,
  PermissionRequest,
  ResumeStrategy,
  RuntimeEvent,
  RuntimeFailure,
  RuntimeId,
  SessionInstructions,
  TurnId,
  TurnOutcome,
} from '@dsh-ear/contracts'
import type { HostServices } from './host-capability.ts'
import type { ToolEndpoint } from './tool-exposure.ts'

/** Where an adapter delivers what the harness reports for one native session. */
export interface SessionEventSink {
  /**
   * Deliver one observation. Adapters attach the `turnId` of the turn being
   * served when the protocol associates the event with it.
   * @param event - the observed event.
   * @param options - `replay` marks history the harness replays while re-attaching.
   */
  emit(event: RuntimeEvent, options?: { replay?: true }): void
  /**
   * Ask the host to answer a harness permission request. Resolves with
   * `cancelled` when the turn ends, the session closes, or the request is withdrawn.
   */
  requestPermission(request: Omit<PermissionRequest, 'id'>, signal: AbortSignal): Promise<PermissionOutcome>
}

/** Inputs for creating a native session. */
export interface CreateNativeSessionRequest {
  readonly cwd: string
  /** Host tool endpoints to hand to the harness; empty by default (AD-05). */
  readonly toolEndpoints: readonly ToolEndpoint[]
  /**
   * Session-level instructions negotiated for this session (append semantics
   * only); adapters wire them to their native instructions field when present.
   */
  readonly instructions?: SessionInstructions
  readonly sink: SessionEventSink
  readonly signal?: AbortSignal
}

/** Inputs for re-attaching to an existing native session. */
export interface ResumeNativeSessionRequest extends CreateNativeSessionRequest {
  /** Explicitly reset a previously sent tool-only append instead of omitting it. */
  readonly clearInstructions?: true
  readonly externalSessionId: ExternalSessionId
  /** The strategy recorded in the binding; adapters must not substitute a different one. */
  readonly strategy: Exclude<ResumeStrategy, 'none'>
}

/** One running turn handed to the adapter. */
export interface NativeTurn {
  readonly turnId: TurnId
  readonly items: readonly InputItem[]
  /** Aborted when the core cancels the turn; adapters translate it to their native cancel. */
  readonly signal: AbortSignal
}

/** Agent Session Port: control of one native session. */
export interface AgentSessionPort {
  readonly externalSessionId: ExternalSessionId
  /** Capabilities effective for this session (may refine the connection's). */
  readonly capabilities: AgentCapabilities
  /** Runtime-owned configuration advertised at creation/resume. */
  readonly configOptions: readonly ConfigOption[]
  /**
   * Run one turn to its end. Observations go to the session's sink tagged with
   * `turn.turnId`. Resolves with the harness-reported outcome; protocol or
   * transport failures resolve as `failed`, never throw, once the turn started.
   */
  prompt(turn: NativeTurn): Promise<TurnOutcome>
  /**
   * Deliver input into the running turn. Present only when steering is
   * supported; the core refuses `steer` with `UNSUPPORTED` otherwise.
   */
  steer?(turnId: TurnId, item: InputItem): Promise<void>
  /** @throws RuntimeError `UNSUPPORTED` or `INVALID_INPUT`. */
  setConfigOption(optionId: string, value: string, signal?: AbortSignal): Promise<readonly ConfigOption[]>
  /**
   * Replace the host tool endpoints of the live native session. Present only
   * when the harness supports live injection.
   */
  updateToolEndpoints?(endpoints: readonly ToolEndpoint[]): Promise<void>
  /**
   * Cancel one harness-owned child session's foreground work (ADR-0016).
   * Present only when the protocol has a child-cancel channel; the core
   * refuses with `UNSUPPORTED` otherwise.
   */
  cancelChildSession?(childId: ExternalSessionId): Promise<void>
  /**
   * Close the native session when supported, otherwise only release local resources.
   * Called only for an explicit session close (or to discard a just-created
   * session); detach and connection loss release the connection instead and
   * leave the native session intact.
   */
  close(): Promise<void>
}

/** A live connection to one harness instance (normally one child process). */
export interface RuntimeConnection {
  readonly capabilities: AgentCapabilities
  /** The best re-attach strategy this harness negotiated. */
  readonly resumeStrategy: ResumeStrategy
  createSession(request: CreateNativeSessionRequest): Promise<AgentSessionPort>
  /** @throws RuntimeError `RESUME_UNAVAILABLE` / `NOT_FOUND` / `AUTH_REQUIRED`. */
  resumeSession(request: ResumeNativeSessionRequest): Promise<AgentSessionPort>
  /**
   * Observe the end of the connection. `failure` is absent for an orderly close.
   * @returns unsubscribe.
   */
  onClosed(listener: (failure: RuntimeFailure | undefined) => void): () => void
  /**
   * Terminate the connection and every resource it owns, including local
   * handles of its native sessions, without closing those native sessions.
   * Idempotent.
   */
  close(): Promise<void>
}

/** Agent Runtime Port: one harness protocol implementation. */
export interface AgentRuntimePort {
  readonly id: RuntimeId
  /** Negotiate with the harness without creating a session; never throws for an unreachable harness. */
  probe(definition: AgentDefinition, host: HostServices, signal?: AbortSignal): Promise<AgentProbe>
  /** Start and negotiate one connection. @throws RuntimeError `RUNTIME_START_FAILED` / `PROTOCOL_ERROR` / `AUTH_REQUIRED`. */
  connect(definition: AgentDefinition, host: HostServices, signal?: AbortSignal): Promise<RuntimeConnection>
}
