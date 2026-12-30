/**
 * The permission bridge: harness `permission.requested` events become native
 * approval asks through `ctx.approval`, and the closed {@link ApprovalOutcome}
 * maps back onto the ACP option kinds the harness actually offered.
 *
 * Policy honesty (ADR-0007/M5):
 * - The host's approval policy governs — `'never'` rejects, a missing
 *   answerer fails closed as `'unavailable'` → we answer `cancelled`.
 * - `allowed-once` selects the offered `allow-once` option ONLY. The native
 *   outcome carries no "always" semantic, so `allow-always` /
 *   `reject-always` are never chosen — when the required kind is not offered
 *   the request is answered `cancelled`, never guessed.
 * - Pending asks abort on their turn's end, on session failure/close, and on
 *   dispose; the aborted ask still resolves `'cancelled'` and answers the
 *   runtime (a stale answer is contained by `respondToPermission` throwing).
 * - A `permission.resolved` that beats our answer withdraws the ask and
 *   suppresses the late `respondToPermission`.
 */

import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import { brandId } from '@dsh-ear/contracts'
import type {
  PermissionOption,
  PermissionOutcome as RuntimePermissionOutcome,
  PermissionRequest,
  PermissionRequestId,
} from '@dsh-ear/contracts'

/** What the bridge needs from the outside world; injected for testability. */
export interface ApprovalBridgeDeps {
  /**
   * Ask the composed approval answerers. Rejects when no approval service is
   * mounted or the session has no open turn — the bridge treats that as
   * fail-closed.
   */
  readonly ask: (request: {
    readonly toolName: string
    readonly reason: string
    readonly signal: AbortSignal
  }) => Promise<ApprovalOutcome>
  /** Deliver the final outcome to the runtime; may throw for stale requests. */
  readonly respond: (requestId: PermissionRequestId, outcome: RuntimePermissionOutcome) => void
  /** Human-readable session/agent label used in ask reasons and logs. */
  readonly label: string
  readonly warn: (message: string) => void
  /** Resolve a child session's display title for attributed asks (ADR-0016). */
  readonly childTitle?: (childSessionId: string) => string | undefined
}

interface PendingAsk {
  readonly controller: AbortController
  readonly turnId: string | undefined
}

/**
 * Map one closed approval outcome onto the runtime's option vocabulary.
 * Returns `{kind:'cancelled'}` whenever the honest option is not on offer.
 */
export function permissionOutcomeFor(
  outcome: ApprovalOutcome,
  options: readonly PermissionOption[],
): RuntimePermissionOutcome {
  const wanted =
    outcome === 'allowed-once' ? 'allow-once' : outcome === 'rejected' ? 'reject-once' : undefined
  if (wanted === undefined) return { kind: 'cancelled' }
  const option = options.find((candidate) => candidate.kind === wanted)
  return option === undefined ? { kind: 'cancelled' } : { kind: 'selected', optionId: option.optionId }
}

/**
 * Per-agent pending-ask registry. One instance lives on each
 * {@link ExternalAgent}; all entry points are synchronous and the async ask
 * is contained — nothing here can break the runtime event pipeline.
 */
export class ExternalAgentApprovals {
  private readonly pending = new Map<string, PendingAsk>()

  constructor(private readonly deps: ApprovalBridgeDeps) {}

  /** Start the approval flow for one `permission.requested`; idempotent per request id. */
  offer(request: PermissionRequest): void {
    const id = String(request.id)
    if (this.pending.has(id)) return
    const controller = new AbortController()
    this.pending.set(id, {
      controller,
      turnId: request.turnId === undefined ? undefined : String(request.turnId),
    })
    const toolName = request.toolCall?.title ?? 'external-agent'
    const childTitle =
      request.childSessionId === undefined
        ? undefined
        : (this.deps.childTitle?.(String(request.childSessionId)) ?? String(request.childSessionId))
    const reason =
      childTitle === undefined
        ? `The external agent "${this.deps.label}" asks to run "${toolName}".`
        : `The child session "${childTitle}" of external agent "${this.deps.label}" asks to run "${toolName}".`
    void this.deps.ask({ toolName, reason, signal: controller.signal }).then(
      (outcome) => {
        if (!this.pending.delete(id)) return
        this.respond(id, permissionOutcomeFor(outcome, request.options))
      },
      (error: unknown) => {
        // No approval service, a closed turn, or a throwing answerer chain:
        // fail closed — the harness hears `cancelled`, never silence.
        if (!this.pending.delete(id)) return
        this.deps.warn(
          `external agent "${this.deps.label}": approval ask for "${id}" failed closed: ${String(error)}`,
        )
        this.respond(id, { kind: 'cancelled' })
      },
    )
  }

  /** The harness resolved the request itself; withdraw our ask and skip the late answer. */
  onResolved(requestId: PermissionRequestId): void {
    const ask = this.pending.get(String(requestId))
    if (ask === undefined) return
    this.pending.delete(String(requestId))
    ask.controller.abort()
  }

  /**
   * Abort every pending ask belonging to one runtime turn. The entries stay:
   * the aborted ask resolves `'cancelled'` and the continuation still
   * answers the runtime (a stale answer is contained by respond()).
   */
  cancelTurn(turnId: string): void {
    for (const ask of this.pending.values()) {
      if (ask.turnId === turnId) ask.controller.abort()
    }
  }

  /** Abort every pending ask (session failure/close/dispose). */
  cancelAll(): void {
    for (const ask of this.pending.values()) ask.controller.abort()
  }

  private respond(id: string, outcome: RuntimePermissionOutcome): void {
    try {
      this.deps.respond(brandId<PermissionRequestId>(id), outcome)
    } catch (error: unknown) {
      this.deps.warn(
        `external agent "${this.deps.label}": respondToPermission for "${id}" failed: ${String(error)}`,
      )
    }
  }
}
