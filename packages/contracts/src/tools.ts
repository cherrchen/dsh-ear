/**
 * The Tool Contribution API (AD-06, AD-07): how another plugin offers a tool to
 * selected external sessions.
 *
 * Four separate acts, none implying the next:
 * 1. **register** — the contributor declares a tool and its handler;
 * 2. **attach** — the contributor injects that tool into one session;
 * 3. **grant** — the contributor authorizes that session to execute it, with
 *    a lifetime;
 * 4. **execute** — the harness calls it; the framework re-checks every
 *    condition at call time and only then runs the handler.
 *
 * Revoking a grant, detaching, disposing a registration, closing the session
 * or disposing the contributor makes later calls fail with `UNAUTHORIZED`,
 * even when the harness still caches the old tool definition.
 *
 * Session-scoped tool authority governs contributed tools only. It does not
 * restrict the harness's own native file, terminal, or network access, and it
 * is no substitute for an OS sandbox.
 *
 * @module @dsh-ear/contracts/tools
 */

import type { OutputContent } from './content.ts'
import type { RuntimeErrorCode } from './errors.ts'
import type {
  ContributedToolId,
  ContributedToolName,
  RuntimeSessionId,
  ToolContributorId,
  ToolExecutionId,
  ToolGrantId,
} from './ids.ts'
import type { JsonObject, JsonSchemaObject, JsonValue } from './json.ts'

/** Declaration of one contributed tool. */
export interface ContributedToolDefinition {
  /** Optional append-only guidance for compatible sessions exposing this tool. */
  readonly sessionInstructions?: string
  /** Contributor-scoped name: `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`. */
  readonly name: ContributedToolName
  readonly title?: string
  /** Model-facing description; the contributor owns its wording. */
  readonly description: string
  readonly inputSchema: JsonSchemaObject
  readonly outputSchema?: JsonSchemaObject
  readonly annotations?: {
    readonly readOnly?: boolean
    readonly destructive?: boolean
    readonly idempotent?: boolean
    readonly openWorld?: boolean
  }
  /** Execution deadline in milliseconds; the framework default applies when absent. */
  readonly timeoutMs?: number
}

/** Facts handed to a tool handler for one authorized execution. */
export interface ToolExecutionContext {
  readonly executionId: ToolExecutionId
  readonly sessionId: RuntimeSessionId
  readonly toolId: ContributedToolId
  readonly grantId: ToolGrantId
  /** Aborted on timeout, cancellation, revocation, session close, or contributor disposal. */
  readonly signal: AbortSignal
}

/** What a tool handler returns. */
export interface ToolExecutionResult {
  readonly content: readonly OutputContent[]
  readonly structuredContent?: JsonValue
  /** The tool ran and reports a tool-level failure to the harness. */
  readonly isError?: boolean
}

/** The contributor-owned implementation of one tool. */
export type ToolHandler = (args: JsonObject, context: ToolExecutionContext) => Promise<ToolExecutionResult>

/** A live registration. */
export interface ToolRegistration {
  readonly toolId: ContributedToolId
  /** Unregister the tool; revokes every grant and detaches it from every session. Idempotent. */
  dispose(): Promise<void>
}

/**
 * How an attached tool reaches the harness, reported honestly per session:
 * - `exposed`: the session's tool endpoint lists it now;
 * - `pending`: it will be exposed when the native session is next created or re-attached;
 * - `refresh-unverified`: added to a live endpoint, but whether the harness
 *   re-reads its tool list is not observable;
 * - `unavailable`: this session cannot receive it (see `reason`).
 */
export type ToolExposure =
  | { readonly state: 'exposed' }
  | { readonly state: 'pending' }
  | { readonly state: 'refresh-unverified' }
  | { readonly state: 'unavailable'; readonly reason: string }

/** One session-scoped execution grant. */
export interface ToolGrant {
  readonly grantId: ToolGrantId
  readonly sessionId: RuntimeSessionId
  readonly toolId: ContributedToolId
  readonly issuedAt: number
  /** Epoch milliseconds after which the grant is void. */
  readonly expiresAt?: number
  /** Maximum number of executions; absent means unlimited within the lifetime. */
  readonly maxCalls?: number
}

/** Options for {@link ToolContributor.grant}. */
export interface ToolGrantOptions {
  readonly expiresAt?: number
  readonly maxCalls?: number
}

/** One tool as seen from one session (discovery). */
export interface SessionToolView {
  readonly toolId: ContributedToolId
  readonly contributor: ToolContributorId
  readonly definition: ContributedToolDefinition
  readonly exposure: ToolExposure
  /** Whether an unexpired, unrevoked, unexhausted grant exists right now. */
  readonly authorized: boolean
}

/** Why an execution was refused or failed, as recorded in the audit trail. */
export type ToolDenialReason =
  | 'unknown-tool'
  | 'tool-disposed'
  | 'stale-tool-generation'
  | 'not-attached'
  | 'no-grant'
  | 'grant-revoked'
  | 'grant-expired'
  | 'grant-exhausted'
  | 'session-not-active'
  | 'session-cancelling'
  | 'contributor-disposed'
  | 'invalid-arguments'

/** One audit record of an execution attempt. */
export interface ToolAuditRecord {
  readonly executionId: ToolExecutionId
  readonly sessionId: RuntimeSessionId
  readonly toolId: ContributedToolId | undefined
  readonly at: number
  readonly outcome:
    | { readonly kind: 'denied'; readonly reason: ToolDenialReason }
    | { readonly kind: 'succeeded'; readonly isError: boolean }
    | { readonly kind: 'failed'; readonly code: RuntimeErrorCode }
}

/**
 * The contributor-scoped facade. A host derives `id` from the calling plugin's
 * identity; a contributor can only attach, grant, revoke, or inspect its own tools.
 */
export interface ToolContributor {
  readonly id: ToolContributorId
  /**
   * @throws RuntimeError `CONFLICT` when this contributor already has a live tool with that name,
   *   `INVALID_INPUT` for an invalid name or schema, `INVALID_STATE` after disposal.
   */
  register(definition: ContributedToolDefinition, handler: ToolHandler): ToolRegistration
  /** Inject one of this contributor's tools into one session. Does not authorize execution. */
  attach(sessionId: RuntimeSessionId, toolId: ContributedToolId): Promise<ToolExposure>
  detach(sessionId: RuntimeSessionId, toolId: ContributedToolId): Promise<void>
  /** Authorize one session to execute one attached tool. */
  grant(sessionId: RuntimeSessionId, toolId: ContributedToolId, options?: ToolGrantOptions): ToolGrant
  /** Revoke a grant; later calls under it are refused. Idempotent. */
  revoke(grantId: ToolGrantId): void
  /** Discovery of this contributor's tools in one session. */
  list(sessionId: RuntimeSessionId): readonly SessionToolView[]
  /** Dispose every registration, attachment and grant of this contributor (plugin unload). Idempotent. */
  dispose(): Promise<void>
}

/** Entry point of the Tool Contribution API. */
export interface ToolContributionApi {
  /**
   * @param id - contributor identity, assigned by the host.
   * @returns the facade for that contributor; the same live facade for repeated calls.
   */
  contributor(id: ToolContributorId): ToolContributor
}
