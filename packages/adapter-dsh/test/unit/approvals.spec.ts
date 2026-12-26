/**
 * Unit tests for the permission bridge (`src/agent/approvals.ts`):
 *
 * - `permissionOutcomeFor` — the honest mapping from the closed native
 *   `ApprovalOutcome` onto the ACP option kinds the harness offered. The
 *   native outcome carries no "always" semantic, so `allow-always` /
 *   `reject-always` must never be selected; a missing required kind answers
 *   `cancelled`, never a guess.
 * - `ExternalAgentApprovals` — pending-ask lifecycle: idempotent offers,
 *   fail-closed ask rejection, `permission.resolved` withdrawal suppressing
 *   the late answer, per-turn and total cancellation, and contained
 *   `respond` failures.
 */

import { describe, expect, it } from 'vitest'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import { brandId } from '@dsh-ear/contracts'
import type {
  ObservedToolCallId,
  PermissionOption,
  PermissionRequest,
  PermissionRequestId,
  TurnId,
} from '@dsh-ear/contracts'
import type { PermissionOutcome as RuntimePermissionOutcome } from '@dsh-ear/contracts'
import {
  ExternalAgentApprovals,
  permissionOutcomeFor,
  type ApprovalBridgeDeps,
} from '../../src/agent/approvals.ts'

const allowOnce: PermissionOption = { optionId: 'allow-1', name: 'Allow once', kind: 'allow-once' }
const allowAlways: PermissionOption = { optionId: 'always-1', name: 'Always', kind: 'allow-always' }
const rejectOnce: PermissionOption = { optionId: 'reject-1', name: 'Reject', kind: 'reject-once' }
const rejectAlways: PermissionOption = { optionId: 'rej-always', name: 'Never', kind: 'reject-always' }
const ALL_OPTIONS = [allowOnce, allowAlways, rejectOnce, rejectAlways]

function request(
  id: string,
  options: readonly PermissionOption[] = ALL_OPTIONS,
  turnId?: string,
): PermissionRequest {
  return {
    id: brandId<PermissionRequestId>(id),
    ...(turnId === undefined ? {} : { turnId: brandId<TurnId>(turnId) }),
    options,
  }
}

describe('permissionOutcomeFor', () => {
  it('maps allowed-once onto the offered allow-once option only', () => {
    expect(permissionOutcomeFor('allowed-once', ALL_OPTIONS)).toEqual({
      kind: 'selected',
      optionId: 'allow-1',
    })
    // allow-always is never chosen even when it is the only allow option.
    expect(permissionOutcomeFor('allowed-once', [allowAlways, rejectOnce])).toEqual({ kind: 'cancelled' })
    expect(permissionOutcomeFor('allowed-once', [rejectOnce])).toEqual({ kind: 'cancelled' })
  })

  it('maps rejected onto the offered reject-once option only', () => {
    expect(permissionOutcomeFor('rejected', ALL_OPTIONS)).toEqual({ kind: 'selected', optionId: 'reject-1' })
    expect(permissionOutcomeFor('rejected', [allowOnce, rejectAlways])).toEqual({ kind: 'cancelled' })
    expect(permissionOutcomeFor('rejected', [allowOnce])).toEqual({ kind: 'cancelled' })
  })

  it('answers cancelled for non-committal native outcomes', () => {
    for (const outcome of ['cancelled', 'unavailable'] as const) {
      expect(permissionOutcomeFor(outcome, ALL_OPTIONS)).toEqual({ kind: 'cancelled' })
    }
  })

  it('picks the first option of the required kind', () => {
    const second: PermissionOption = { optionId: 'allow-2', name: 'Allow once (2)', kind: 'allow-once' }
    expect(permissionOutcomeFor('allowed-once', [allowOnce, second])).toEqual({
      kind: 'selected',
      optionId: 'allow-1',
    })
  })
})

/** Deferred ask harness recording every bridge interaction. */
function harness(
  askImpl?: (request: { signal: AbortSignal }) => Promise<ApprovalOutcome>,
  childTitle?: (childSessionId: string) => string | undefined,
) {
  const asks: { toolName: string; reason: string; signal: AbortSignal }[] = []
  const responses: { requestId: string; outcome: RuntimePermissionOutcome }[] = []
  const warnings: string[] = []
  const pending: { resolve: (outcome: ApprovalOutcome) => void; reject: (error: unknown) => void }[] = []
  const deps: ApprovalBridgeDeps = {
    ask: (req) => {
      asks.push(req)
      if (askImpl !== undefined) return askImpl(req)
      return new Promise<ApprovalOutcome>((resolve, reject) => {
        pending.push({ resolve, reject })
      })
    },
    respond: (requestId, outcome) => {
      responses.push({ requestId: String(requestId), outcome })
    },
    label: 'agent-x',
    ...(childTitle === undefined ? {} : { childTitle }),
    warn: (message) => {
      warnings.push(message)
    },
  }
  const approvals = new ExternalAgentApprovals(deps)
  const settle = async (): Promise<void> => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
  }
  return { approvals, asks, responses, warnings, pending, settle }
}

describe('ExternalAgentApprovals.offer', () => {
  it('asks with the tool name, a labelled reason, and a live signal', async () => {
    const { approvals, asks, pending, settle } = harness()
    approvals.offer(request('r1', ALL_OPTIONS, 't1'))
    expect(asks).toHaveLength(1)
    expect(asks[0]!.toolName).toBe('external-agent')
    expect(asks[0]!.reason).toContain('agent-x')
    expect(asks[0]!.signal.aborted).toBe(false)
    pending[0]!.resolve('allowed-once')
    await settle()
    expect(asks[0]!.signal.aborted).toBe(false)
  })

  it('uses the tool call title when the request carries one', async () => {
    const { approvals, asks, pending, settle, responses } = harness()
    const withTool = {
      ...request('r2'),
      toolCall: {
        id: brandId<ObservedToolCallId>('c1'),
        title: 'Run tests',
        kind: 'execute',
        status: 'pending',
        origin: 'harness-native',
        content: [],
        locations: [],
      },
    } as PermissionRequest
    approvals.offer(withTool)
    expect(asks[0]!.toolName).toBe('Run tests')
    pending[0]!.resolve('rejected')
    await settle()
    expect(responses).toEqual([{ requestId: 'r2', outcome: { kind: 'selected', optionId: 'reject-1' } }])
  })

  it('names the child title in the reason for child permission requests', async () => {
    const { approvals, asks, pending, settle } = harness(undefined, (id) =>
      id === 'c1' ? 'Researcher' : undefined,
    )
    approvals.offer({ ...request('rc1'), childSessionId: brandId('c1') } as PermissionRequest)
    expect(asks[0]!.reason).toContain('child session "Researcher"')
    expect(asks[0]!.reason).toContain('agent-x')
    pending[0]!.resolve('allowed-once')
    await settle()
  })

  it('falls back to the raw child id when the title lookup misses or is absent', async () => {
    const withLookup = harness(undefined, () => undefined)
    withLookup.approvals.offer({ ...request('rc2'), childSessionId: brandId('c2') } as PermissionRequest)
    expect(withLookup.asks[0]!.reason).toContain('child session "c2"')
    withLookup.pending[0]!.resolve('allowed-once')
    const withoutLookup = harness()
    withoutLookup.approvals.offer({ ...request('rc3'), childSessionId: brandId('c3') } as PermissionRequest)
    expect(withoutLookup.asks[0]!.reason).toContain('child session "c3"')
    withoutLookup.pending[0]!.resolve('allowed-once')
  })

  it('is idempotent per request id', () => {
    const { approvals, asks } = harness()
    approvals.offer(request('dup'))
    approvals.offer(request('dup'))
    approvals.offer(request('other'))
    expect(asks).toHaveLength(2)
  })

  it('answers the mapped outcome once the ask resolves', async () => {
    const { approvals, pending, responses, settle } = harness()
    approvals.offer(request('r3'))
    pending[0]!.resolve('allowed-once')
    await settle()
    expect(responses).toEqual([{ requestId: 'r3', outcome: { kind: 'selected', optionId: 'allow-1' } }])
  })

  it('fails closed when the ask rejects: warns and answers cancelled', async () => {
    const { approvals, pending, responses, warnings, settle } = harness()
    approvals.offer(request('r4'))
    pending[0]!.reject(new Error('no answerer'))
    await settle()
    expect(responses).toEqual([{ requestId: 'r4', outcome: { kind: 'cancelled' } }])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('agent-x')
    expect(warnings[0]).toContain('no answerer')
  })

  it('suppresses the late answer after permission.resolved withdraws the ask', async () => {
    const { approvals, pending, responses, asks, settle } = harness()
    approvals.offer(request('r5'))
    approvals.onResolved(brandId<PermissionRequestId>('r5'))
    expect(asks[0]!.signal.aborted).toBe(true)
    pending[0]!.resolve('allowed-once')
    await settle()
    expect(responses).toHaveLength(0)
  })

  it('ignores onResolved for unknown or already-answered ids', async () => {
    const { approvals, pending, responses, settle } = harness()
    approvals.onResolved(brandId<PermissionRequestId>('never-offered'))
    approvals.offer(request('r6'))
    pending[0]!.resolve('allowed-once')
    await settle()
    approvals.onResolved(brandId<PermissionRequestId>('r6'))
    await settle()
    expect(responses).toHaveLength(1)
  })
})

describe('ExternalAgentApprovals cancellation', () => {
  it('cancelTurn aborts only asks of that turn; the aborted ask still answers cancelled', async () => {
    const { approvals, asks, pending, responses, settle } = harness()
    approvals.offer(request('a1', ALL_OPTIONS, 'turn-1'))
    approvals.offer(request('a2', ALL_OPTIONS, 'turn-2'))
    approvals.offer(request('a3')) // no turnId — never matched
    approvals.cancelTurn('turn-1')
    expect(asks[0]!.signal.aborted).toBe(true)
    expect(asks[1]!.signal.aborted).toBe(false)
    expect(asks[2]!.signal.aborted).toBe(false)
    // The runtime resolves the withdrawn ask as cancelled; the bridge still
    // delivers that outcome (a stale answer is contained downstream).
    pending[0]!.resolve('cancelled')
    await settle()
    expect(responses).toEqual([{ requestId: 'a1', outcome: { kind: 'cancelled' } }])
  })

  it('cancelAll aborts every pending ask', () => {
    const { approvals, asks } = harness()
    approvals.offer(request('b1', ALL_OPTIONS, 't1'))
    approvals.offer(request('b2', ALL_OPTIONS, 't2'))
    approvals.cancelAll()
    expect(asks.every((ask) => ask.signal.aborted)).toBe(true)
  })
})

describe('ExternalAgentApprovals failure containment', () => {
  it('warns instead of throwing when respond fails for a stale request', async () => {
    const warnings: string[] = []
    const deps: ApprovalBridgeDeps = {
      ask: () => Promise.resolve('allowed-once' as ApprovalOutcome),
      respond: () => {
        throw new Error('request already resolved')
      },
      label: 'agent-y',
      warn: (message) => {
        warnings.push(message)
      },
    }
    const approvals = new ExternalAgentApprovals(deps)
    expect(() => {
      approvals.offer(request('r7'))
    }).not.toThrow()
    await new Promise((resolve) => {
      setTimeout(resolve, 0)
    })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('respondToPermission')
  })
})
