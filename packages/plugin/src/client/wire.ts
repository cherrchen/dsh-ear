/**
 * Wire-facing type mirrors for the browser half.
 *
 * These types duplicate the JSON shapes owned by `@dsh-ear/contracts` and the
 * `externalAgentRuntime` Remote namespace. They are declared locally because
 * the packed client program must not name workspace packages: `pack:check`
 * rejects any `@dsh-ear/*` specifier surviving into `lib/`, and the browser
 * bundle has no resolver for them anyway. Keep this file in sync with
 * `packages/contracts/src/*` and `packages/adapter-dsh/src/remote.ts` — the
 * host is the authority; drift shows up as a fold that ignores a field.
 *
 * @module dsh-ear/client/wire
 */

/** JSON value as it crosses the session log and the `/api` gateway. */
export type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue }

/** Stable failure codes shared by every port and adapter (mirror of contracts `RuntimeErrorCode`). */
export type RuntimeErrorCode =
  | 'UNSUPPORTED'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'INVALID_INPUT'
  | 'CONFLICT'
  | 'AUTH_REQUIRED'
  | 'PROTOCOL_ERROR'
  | 'RUNTIME_EXITED'
  | 'RUNTIME_START_FAILED'
  | 'RUNTIME_FAILED'
  | 'RESUME_UNAVAILABLE'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'UNAUTHORIZED'
  | 'INTERNAL'

/** Serializable failure facts (mirror of contracts `RuntimeFailure`). */
export interface RuntimeFailure {
  readonly code: RuntimeErrorCode
  readonly message: string
  readonly details?: Readonly<Record<string, unknown>>
}

/** Live lifecycle state of one runtime session (mirror of contracts `SessionState`). */
export type SessionState = 'starting' | 'idle' | 'running' | 'detached' | 'closing' | 'closed' | 'failed'

/** Why a turn ended (mirror of contracts `TurnOutcome`). */
export type TurnOutcome =
  | { readonly kind: 'completed' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'refused'; readonly reason?: string }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'max-turn-requests' }
  | { readonly kind: 'failed'; readonly failure: RuntimeFailure }

/** Plain text content. */
export interface TextContent {
  readonly type: 'text'
  readonly text: string
}

/** Content observed in harness output (mirror of contracts `OutputContent`). */
export type OutputContent =
  | TextContent
  | { readonly type: 'image'; readonly mimeType: string; readonly data?: string; readonly uri?: string }
  | { readonly type: 'audio'; readonly mimeType: string; readonly data: string }
  | {
      readonly type: 'resource-link'
      readonly uri: string
      readonly name: string
      readonly mimeType?: string
    }
  | {
      readonly type: 'resource'
      readonly uri: string
      readonly mimeType?: string
      readonly text?: string
      readonly blob?: string
    }

/** One file change the harness reported for a tool call. */
export interface DiffContent {
  readonly type: 'diff'
  readonly path: string
  readonly oldText?: string | null
  readonly newText: string
}

/** A reference to a host terminal the harness attached to a tool call. */
export interface TerminalContent {
  readonly type: 'terminal'
  readonly terminalId: string
}

/** A reference to a session a tool call operates on; display only. */
export interface SessionReferenceContent {
  readonly type: 'session'
  readonly sessionId: string
}

/** Content attached to an observed tool call. */
export type ToolCallContent =
  | { readonly type: 'content'; readonly content: OutputContent }
  | DiffContent
  | TerminalContent
  | SessionReferenceContent

/** Category hint for an observed tool call; drives presentation only. */
export type ObservedToolKind =
  'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch-mode' | 'other'

/** Lifecycle of an observed tool call as reported by the harness. */
export type ObservedToolStatus = 'pending' | 'in-progress' | 'completed' | 'failed'

/** Who executed an observed tool call. */
export type ObservedToolOrigin = 'harness-native' | 'contributed-tool'

/** The merged, current snapshot of one observed tool call. */
export interface ObservedToolCall {
  readonly id: string
  readonly title: string
  readonly kind: ObservedToolKind
  readonly status: ObservedToolStatus
  readonly origin: ObservedToolOrigin
  readonly contributedToolId?: string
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
  readonly id: string
  readonly turnId?: string
  readonly toolCall?: ObservedToolCall
  readonly options: readonly PermissionOption[]
}

/** The host's answer to a permission request. */
export type PermissionOutcome =
  { readonly kind: 'selected'; readonly optionId: string } | { readonly kind: 'cancelled' }

/** One runtime-owned configuration option (model, mode, reasoning effort, …). */
export interface ConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: string
  readonly currentValue: string
  readonly values: readonly {
    readonly value: string
    readonly name: string
    readonly description?: string
  }[]
}

/** A slash command the harness advertises. */
export interface AvailableCommand {
  readonly name: string
  readonly description: string
  readonly inputHint?: string
}

/** Usage figures exactly as reported by the harness. */
export interface ReportedUsage {
  readonly contextUsed?: number
  readonly contextSize?: number
  readonly cost?: { readonly amount: number; readonly currency: string }
}

/** One runtime event (mirror of contracts `RuntimeEvent`). */
export type RuntimeEvent =
  | { readonly type: 'session.state'; readonly state: SessionState; readonly failure?: RuntimeFailure }
  | { readonly type: 'turn.started'; readonly turnId: string; readonly inputIds: readonly string[] }
  | { readonly type: 'turn.ended'; readonly turnId: string; readonly outcome: TurnOutcome }
  | {
      readonly type: 'message.delta'
      readonly turnId?: string
      readonly messageId?: string
      readonly role: 'assistant' | 'user'
      readonly content: OutputContent
    }
  | {
      readonly type: 'reasoning.delta'
      readonly turnId?: string
      readonly messageId?: string
      readonly content: OutputContent
    }
  | { readonly type: 'tool.observed'; readonly turnId?: string; readonly call: ObservedToolCall }
  | { readonly type: 'plan.updated'; readonly turnId?: string; readonly entries: readonly PlanEntry[] }
  | { readonly type: 'permission.requested'; readonly request: PermissionRequest }
  | {
      readonly type: 'permission.resolved'
      readonly requestId: string
      readonly outcome: PermissionOutcome
    }
  | { readonly type: 'config.updated'; readonly options: readonly ConfigOption[] }
  | { readonly type: 'commands.updated'; readonly commands: readonly AvailableCommand[] }
  | { readonly type: 'session.info'; readonly title?: string }
  | { readonly type: 'usage.reported'; readonly turnId?: string; readonly usage: ReportedUsage }
  | {
      readonly type: 'session.message'
      readonly messageId: string
      readonly senderId?: string
      readonly recipientId?: string
      readonly content: readonly OutputContent[]
      readonly update: 'replace' | 'append'
    }
  | {
      readonly type: 'extension'
      readonly namespace: string
      readonly name: string
      readonly turnId?: string
      readonly payload: JsonValue
    }

/** One capability answer (mirror of contracts `Capability`). */
export type Capability = { readonly supported: true } | { readonly supported: false; readonly reason: string }

/** Session-level operations and their availability. */
export interface SessionCapabilities {
  readonly resume: Capability
  readonly load: Capability
  readonly fork: Capability
  readonly list: Capability
  readonly close: Capability
  readonly steering: Capability
  readonly cancel: Capability
}

/** Capabilities of one connected external harness (mirror of contracts `AgentCapabilities`). */
export interface AgentCapabilities {
  readonly session: SessionCapabilities
  readonly input: {
    readonly text: true
    readonly image: Capability
    readonly audio: Capability
    readonly embeddedResource: Capability
    readonly resourceLink: Capability
  }
  readonly tools: {
    readonly injection: 'none' | 'session-start' | 'live'
    readonly transports: readonly ('stdio' | 'http' | 'sse')[]
  }
  readonly permissionRequests: Capability
  readonly plans: Capability
  readonly configuration: Capability
}

/** One pending harness permission request still awaiting a host answer. */
export interface ExternalPendingPermission {
  readonly id: string
  readonly turnId?: string
  readonly toolName?: string
}

/**
 * Whole current value of the `externalAgentRuntime` session projection
 * (mirror of contracts `ExternalAgentRuntimeProjection`). `isExternal` is the
 * ownership marker; `undefined`/absent-key reads mean "not an external
 * session or nothing reported yet".
 */
export interface ExternalAgentRuntimeProjection {
  readonly isExternal: boolean
  readonly agentDefinitionId?: string
  readonly bindingStatus?: string
  readonly runtimeState?: SessionState
  readonly runtimeFailure?: RuntimeFailure
  readonly capabilities?: AgentCapabilities
  readonly configOptions: readonly ConfigOption[]
  readonly commands: readonly AvailableCommand[]
  readonly pendingPermissions: readonly ExternalPendingPermission[]
  readonly pendingApprovals: readonly string[]
  readonly lastTurnOutcome?: TurnOutcome
  readonly title?: string
  readonly usage?: ReportedUsage
  /**
   * External session created after this NATIVE session selected a virtual
   * external-runtime model. The dock navigates to it and archives the
   * promoted blank native session.
   */
  readonly promotedSessionId?: string
  /**
   * Session created after this EXTERNAL session's picker selected a model
   * outside the current harness. The dock navigates to it; the external
   * session stays in history.
   */
  readonly handoffSessionId?: string
  /** Failure text for a handoff that could not create its target session. */
  readonly handoffError?: string
  /** Failure text for a promotion or native-side switch that was rolled back. */
  readonly promotionError?: string
  /** Native-subagent delegation access of this external session (ADR-0015). */
  readonly nativeSubagents?: { readonly enabled: boolean }
  /** Harness-owned child projection identity (ADR-0016); `isExternal` stays false. */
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

/**
 * One reasoning level an external harness reports through its ACP
 * `thought_level` configuration option. Ids are the harness's own values, so
 * selecting one submits the exact value the harness accepts.
 */
export interface HarnessReasoningEffort {
  /** Harness-owned effort value (for example `high`). */
  readonly id: string
  /** Human-readable effort name reported by the harness. */
  readonly name: string
  /** Optional description reported by the harness. */
  readonly description?: string
}

/** Selectable reasoning levels one external harness reports, when it reports any. */
export interface HarnessReasoning {
  /** Supported levels, least to greatest effort. */
  readonly efforts: readonly HarnessReasoningEffort[]
  /** Level the harness reports as current/default. */
  readonly defaultEffort?: string
}

/** Picker metadata returned by the Remote listAgents method. */
export interface AgentDefinition {
  readonly id: string
  readonly displayName: string
  readonly runtimeId: string
  readonly flavor?: string
}

/** Result of probing one definition without creating a session. */
export interface AgentProbe {
  readonly definitionId: string
  readonly reachable: boolean
  readonly auth: 'authenticated' | 'required' | 'unknown'
  readonly agentInfo?: { readonly name: string; readonly version?: string; readonly title?: string }
  readonly protocolVersion?: string | number
  readonly problems: readonly string[]
}

/**
 * Browser-safe view of one external runtime (mirror of adapter-dsh
 * `RuntimeConfigView`): launch ARGUMENTS are visible, environment VALUES are
 * not — only their key names.
 */
export interface RuntimeConfigView {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly envKeys: readonly string[]
  readonly envPolicy: 'inherit' | 'minimal'
  readonly passEnv: readonly string[]
  readonly flavor?: string
  readonly enabled: boolean
  /** Whether new sessions start with native-subagent delegation granted (ADR-0015). */
  readonly nativeSubagents: boolean
  readonly models: readonly string[]
  /** Reasoning levels discovered from the harness, when it reports any. */
  readonly reasoning?: HarnessReasoning
  readonly source: 'config' | 'registry'
  readonly editable: boolean
  readonly revision?: number
}

/**
 * One known harness found on the Host PATH (mirror of adapter-dsh
 * `DetectedHarness`). Presence only: nothing was executed to detect it.
 */
export interface DetectedHarness {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly models?: readonly string[]
  /** Absolute path the command resolved to on the Host. */
  readonly path: string
  /** Whether the registry (or the read-only cordis config) already declares the id. */
  readonly registered: boolean
  /** ACP compatibility flavor the preset launches with. */
  readonly flavor?: string
  /** Environment variable names this preset normally needs values for. */
  readonly envKeys?: readonly string[]
}

/** User-authored runtime fields sent to the Host (env values travel only on write). */
export interface RuntimeConfigInput {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly envPolicy?: 'inherit' | 'minimal'
  readonly passEnv?: readonly string[]
  readonly flavor?: string
  readonly enabled?: boolean
  /** Whether new sessions start with native-subagent delegation granted. */
  readonly nativeSubagents?: boolean
  readonly models?: readonly string[]
  /** Reasoning levels captured by the last model discovery, when reported. */
  readonly reasoning?: HarnessReasoning
}

/** Partial update of a registered runtime: omitted fields keep their Host-side value. */
export interface RuntimeConfigPatch {
  readonly id: string
  readonly displayName?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly envPolicy?: 'inherit' | 'minimal'
  readonly passEnv?: readonly string[]
  readonly flavor?: string
  readonly enabled?: boolean
  /** Whether new sessions start with native-subagent delegation granted. */
  readonly nativeSubagents?: boolean
  readonly models?: readonly string[]
  /** Reasoning levels captured by the last model discovery, when reported. */
  readonly reasoning?: HarnessReasoning
}

/** Unsaved launch spec probed for models before the runtime is registered. */
export interface DraftRuntimeLaunch {
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly envPolicy?: 'inherit' | 'minimal'
  readonly passEnv?: readonly string[]
  readonly flavor?: string
}

/** Result of one model-discovery probe (mirror of adapter-dsh `ModelDiscoveryResult`). */
export interface ModelDiscoveryResult {
  readonly models: readonly string[]
  /** Reasoning levels the harness reports beside its model option, when any. */
  readonly reasoning?: HarnessReasoning
  readonly notes: readonly string[]
}

/** The durable identity of one runtime session (mirror of contracts `RuntimeBinding`). */
export interface RuntimeBinding {
  readonly sessionId: string
  readonly runtimeId: string
  readonly agentDefinitionId: string
  readonly externalSessionId?: string
  readonly cwd: string
  readonly resumeStrategy: 'resume' | 'load' | 'none'
  readonly toolGuidanceSent?: boolean
  readonly host?: { readonly kind: string; readonly ref: string }
  readonly status: 'active' | 'closed' | 'unrecoverable'
  readonly createdAt: number
  readonly updatedAt: number
  readonly revision: number
}

/* ------------------------------------------------------------------------ */
/* `externalAgentRuntime` Remote request/response shapes (mirror of          */
/* packages/adapter-dsh/src/remote.ts).                                     */
/* ------------------------------------------------------------------------ */

/** Reserved-empty request for parameterless Remote methods. */
export interface EmptyRequest {
  readonly reserved?: never
}

export interface ProbeAgentRequest {
  readonly agentId: string
}

export interface CreateExternalSessionRequest {
  readonly agentId: string
  readonly cwd: string
}

export interface CreateExternalSessionValue {
  readonly sessionId: string
}

export interface SessionRefRequest {
  readonly sessionId: string
}

export interface ConfigOptionRequest {
  readonly sessionId: string
}

export interface SetConfigOptionRequest {
  readonly sessionId: string
  readonly optionId: string
  readonly value: string
}

export interface RespondToPermissionRequest {
  readonly sessionId: string
  readonly requestId: string
  readonly outcome: PermissionOutcome
}

/* ------------------------------------------------------------------------ */
/* Plugin record envelope.                                                   */
/* ------------------------------------------------------------------------ */

/** Prefix every record this plugin writes shares (mirror of plugin-records.ts). */
export const RECORD_PREFIX = 'plugin:dsh-ear/'

/** Record suffixes the client consumes. */
export type RecordKind = 'binding' | 'capabilities' | 'status' | 'session' | 'turn' | 'permission' | 'output'

/** Payload of an `output`/`turn`/`permission`/`session`/`status` record. */
export interface EventRecord {
  readonly event?: RuntimeEvent
  readonly stream?: string
}

/** Payload of a `capabilities` record. */
export interface CapabilitiesRecord {
  readonly capabilities?: AgentCapabilities
}

/** Payload of a `binding` record. */
export interface BindingRecord {
  readonly binding?: {
    readonly sessionId?: string
    readonly runtimeId?: string
    readonly agentDefinitionId?: string
    readonly externalSessionId?: string
    readonly resumeStrategy?: string
    readonly status?: string
    readonly revision?: number
  }
}

/** The wire envelope of one committed session event, as the client receives it. */
export interface SessionEventEnvelope {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data?: unknown
  readonly ignorable?: true
}

/* ------------------------------------------------------------------------ */
/* Narrowing helpers (wire data is untrusted JSON).                          */
/* ------------------------------------------------------------------------ */

/** Whether `value` is a plain object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read a string field, `undefined` for anything else. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Read a finite number field, `undefined` for anything else. */
export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Read a boolean field, `undefined` for anything else. */
export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/** Narrow one wire value to a RuntimeEvent by its `type` discriminant. */
export function asRuntimeEvent(value: unknown): RuntimeEvent | undefined {
  if (!isRecord(value)) return undefined
  const type = asString(value.type)
  switch (type) {
    case 'session.state':
    case 'turn.started':
    case 'turn.ended':
    case 'message.delta':
    case 'reasoning.delta':
    case 'tool.observed':
    case 'plan.updated':
    case 'permission.requested':
    case 'permission.resolved':
    case 'config.updated':
    case 'commands.updated':
    case 'session.info':
    case 'usage.reported':
    case 'session.message':
    case 'extension':
      return value as unknown as RuntimeEvent
    default:
      return undefined
  }
}

/** Extract text from an OutputContent when it is a plain text block. */
export function outputText(content: OutputContent | undefined): string | undefined {
  return content !== undefined && content.type === 'text' ? content.text : undefined
}
