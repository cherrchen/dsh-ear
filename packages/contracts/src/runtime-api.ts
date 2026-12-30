/**
 * The Agent Application Port: the protocol-agnostic control surface the
 * runtime service offers to hosts (the DSH integration adapter) and to other
 * plugins (future Fusion Mode, Agent Teams, …).
 *
 * @module @dsh-ear/contracts/runtime-api
 */

import type { AgentDefinition, AgentProbe } from './agent-definition.ts'
import type { AgentCapabilities } from './capabilities.ts'
import type { ConfigOption, PermissionOutcome, RuntimeEventListener } from './events.ts'
import type {
  AgentDefinitionId,
  ExternalSessionId,
  InputId,
  PermissionRequestId,
  RuntimeSessionId,
  TurnId,
} from './ids.ts'
import type { InputContent } from './content.ts'
import type {
  DeliveryMode,
  HostSessionLink,
  RuntimeBinding,
  RuntimeSessionSnapshot,
  SessionInstructions,
} from './session.ts'
import type { ToolContributionApi } from './tools.ts'

/** Request to create a new native session. */
export interface CreateSessionRequest {
  readonly agentId: AgentDefinitionId
  /** Absolute working directory. */
  readonly cwd: string
  /** Caller-chosen identity (e.g. the host session id); minted when absent. */
  readonly sessionId?: RuntimeSessionId
  readonly host?: HostSessionLink
  /**
   * Session-level instructions to apply at native creation (append semantics).
   * Only `version` is persisted; the text is retained by the live session for
   * re-attachment. Refused with `UNSUPPORTED` when the harness did not
   * negotiate `session.systemPromptAppend`.
   */
  readonly instructions?: SessionInstructions
  /**
   * Runs after the provisional session is registered but before the native
   * session RPC — the point to attach contributed tools so they are exposed
   * at session creation. A rejection discards the session and voids its tools.
   */
  readonly prepareTools?: (sessionId: RuntimeSessionId) => Promise<void>
  /**
   * Install observers before eager attach. Only the subscription function is
   * exposed, never a provisional handle. The caller owns the unsubscribe.
   */
  readonly prepareEvents?: (subscribe: RuntimeSessionHandle['subscribe']) => void
  readonly signal?: AbortSignal
}

/** Receipt for one submitted input. */
export interface SubmitReceipt {
  readonly inputId: InputId
  /** `queued`: waits for its own turn; `started`: began a turn now; `steered`: delivered into the running turn. */
  readonly disposition: 'queued' | 'started' | 'steered'
  readonly turnId?: TurnId
}

/** Live handle on one runtime session. */
export interface RuntimeSessionHandle {
  readonly id: RuntimeSessionId
  snapshot(): RuntimeSessionSnapshot
  /** Negotiated capabilities; `undefined` while not attached. */
  capabilities(): AgentCapabilities | undefined
  /**
   * Admit one input.
   * @throws RuntimeError `UNSUPPORTED` for `steer` without steering support or for unsupported content kinds,
   *   `INVALID_STATE` when the session is closing, closed, or failed.
   */
  submit(
    content: readonly InputContent[],
    options?: { mode?: DeliveryMode; inputId?: InputId },
  ): Promise<SubmitReceipt>
  /** Remove a still-queued input. @returns whether it was still queued. */
  withdraw(inputId: InputId): boolean
  /**
   * Cancel the running turn. With `clearQueue`, queued inputs are discarded too.
   * A no-op when idle. Awaits the harness acknowledgement or the cancel grace.
   * @throws RuntimeError `UNSUPPORTED` when the harness cannot cancel.
   */
  cancel(options?: { clearQueue?: boolean }): Promise<void>
  /**
   * Initiate the same cancellation as {@link cancel} but return immediately;
   * the session snapshot and `turn.ended` events report the outcome. A no-op
   * when idle.
   * @throws RuntimeError `UNSUPPORTED` when the harness cannot cancel.
   */
  requestCancel(options?: { clearQueue?: boolean }): void
  /** Runtime-owned configuration currently advertised. */
  configOptions(): readonly ConfigOption[]
  /** @throws RuntimeError `UNSUPPORTED` when configuration is not supported, `INVALID_INPUT` for an unknown option/value. */
  setConfigOption(optionId: string, value: string, signal?: AbortSignal): Promise<readonly ConfigOption[]>
  /** @throws RuntimeError `NOT_FOUND` when the request is no longer pending. */
  respondToPermission(requestId: PermissionRequestId, outcome: PermissionOutcome): void
  /**
   * Cancel one harness-owned child session's foreground work (ADR-0016).
   * Also answers the child's pending permission requests `cancelled`.
   * @throws RuntimeError `NOT_FOUND` when no such child is known,
   *   `UNSUPPORTED` when the child did not advertise cancel or the harness
   *   cannot cancel children.
   */
  cancelChildSession(childId: ExternalSessionId): Promise<void>
  /** Subscribe to this session's events from now on. @returns the unsubscribe function. */
  subscribe(listener: RuntimeEventListener): () => void
  /** Resolve once no turn is running and nothing is queued. */
  whenIdle(): Promise<void>
  /** Re-attach this handle without submitting input, so the host can configure it first. */
  attach(signal?: AbortSignal): Promise<void>
  /** Replace a never-used native session with one advertising the current tools. */
  refreshBlankSession(options?: { allowEmpty?: boolean; signal?: AbortSignal }): Promise<void>
  /**
   * Release the live connection, keeping the binding `active` for a later resume.
   * The native session stays intact.
   */
  detach(): Promise<void>
  /** Close the native session (when supported) and mark the binding `closed`. Terminal. */
  close(): Promise<void>
}

/** The runtime service. */
export interface ExternalAgentRuntimeApi {
  /** Configured agent definitions. */
  listAgents(): readonly AgentDefinition[]
  /** Probe one definition (reachability, auth, protocol) without creating a session. */
  probeAgent(agentId: AgentDefinitionId, signal?: AbortSignal): Promise<AgentProbe>
  createSession(request: CreateSessionRequest): Promise<RuntimeSessionHandle>
  /**
   * Re-attach a persisted binding to its native session. Never replays host
   * history into a fresh native session. With `attach: 'lazy'` the handle is
   * returned `detached` after validating the binding, and the native session
   * is re-attached when the first input needs it.
   * @throws RuntimeError `RESUME_UNAVAILABLE` (fail-closed) when native resume is impossible,
   *   `NOT_FOUND` when no binding exists, `INVALID_STATE` for a closed binding.
   */
  resumeSession(
    sessionId: RuntimeSessionId,
    options?: {
      signal?: AbortSignal
      attach?: 'eager' | 'lazy'
      /**
       * Instructions for the re-attachment. Required when the binding records
       * an `instructionsVersion` (must match), refused with `CONFLICT` when the
       * binding has none.
       */
      instructions?: SessionInstructions
    },
  ): Promise<RuntimeSessionHandle>
  /** The live handle, if the session is currently held in memory. */
  getSession(sessionId: RuntimeSessionId): RuntimeSessionHandle | undefined
  /** The persisted binding, live or not. */
  getBinding(sessionId: RuntimeSessionId): Promise<RuntimeBinding | undefined>
  listBindings(): Promise<readonly RuntimeBinding[]>
  /** The Tool Contribution API. */
  readonly tools: ToolContributionApi
  /**
   * Harness cache-management seam. Reserved: always rejects `UNSUPPORTED`
   * until a harness's `cacheManagement` capability is actually observed.
   */
  manageCache(request: { readonly action: 'keep-alive' }): Promise<void>
}
