/**
 * The delegation ledger (ADR-0015): one external session's durable account
 * of the native subagents it started. Folded from the session's own
 * `plugin:dsh-ear/delegation` records, so a host restart rebuilds the exact
 * task table without trusting memory.
 *
 * Fold rules:
 * - `requested` opens a ticket in `starting`; `started` moves it to
 *   `running`; `settled`/`failed` close it.
 * - A ticket still open when the fold ends (or when the live owner is gone)
 *   is reported `interrupted`: the host died before the outcome landed.
 * - A later `settled` for the same child (a native-UI follow-up run)
 *   updates the latest result instead of opening a new task.
 * - `failed` after `started` never reopens: the start failure channel is
 *   only for activations that never published.
 *
 * Text caps are enforced at WRITE time by the delegation owner; the fold
 * tolerates oversize historical records and re-flags them on read.
 *
 * @module @dsh-ear/adapter-dsh/subagents/ledger
 */

import { createHash } from 'node:crypto'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ExternalDelegationRecord } from '../persistence/plugin-records.ts'

/** Terminal output text cap; longer output is truncated and flagged. */
export const DELEGATION_OUTPUT_CAP = 32_000
/** Child message text cap; longer text is truncated and flagged. */
export const DELEGATION_MESSAGE_CAP = 8_000

/** Lifecycle states one delegated task can be in. */
export type DelegationTaskState =
  'starting' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

/** One child message delivered to the parent through the ledger. */
export interface DelegationMessage {
  readonly text: string
  readonly truncated: boolean
  /**
   * In-memory read marker: undelivered messages are reported once by the
   * status tool, then marked read. Never persisted — the full history is
   * the child page's business, this flag only spans the live session.
   */
  read: boolean
}

/** One delegation task as the ledger knows it. */
export interface DelegationTask {
  readonly childId: string
  readonly requestId?: string
  readonly label: string
  name?: string
  readonly promptHash: string
  state: DelegationTaskState
  /** Terminal outcome detail, present once settled/failed/interrupted. */
  stopReason?: string
  output?: string
  truncated?: boolean
  diagnostic?: string
  error?: string
  code?: string
  /** Child messages addressed to the parent, in arrival order. */
  readonly messages: DelegationMessage[]
}

/** Stable hash of one start request's distinguishing payload. */
export function delegationPromptHash(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex').slice(0, 32)
}

/** Cap text at `cap` characters, flagging truncation. */
export function capDelegationText(text: string, cap: number): { text: string; truncated: boolean } {
  return text.length <= cap ? { text, truncated: false } : { text: text.slice(0, cap), truncated: true }
}

/**
 * The fold engine. Records arrive through {@link DelegationLedger.apply}
 * (live writes) or {@link DelegationLedger.fold} (rebuild from the durable
 * log). The access flag answers whether the session currently holds the
 * delegation grant; the ticket lookup feeds the creation veto.
 */
export class DelegationLedger {
  private readonly tasks = new Map<string, DelegationTask>()
  private readonly order: string[] = []
  private accessEnabled = false

  /** Whether the latest access record enabled the delegation tools. */
  get enabled(): boolean {
    return this.accessEnabled
  }

  /** Every task in first-request order. */
  list(): readonly DelegationTask[] {
    return this.order.map((childId) => this.tasks.get(childId) as DelegationTask)
  }

  /** One task by child id. */
  get(childId: string): DelegationTask | undefined {
    return this.tasks.get(childId)
  }

  /**
   * Whether a childId has a live ticket: requested and never failed.
   * The creation veto admits exactly these children. A ticket whose start
   * failed is permanently closed — the same childId can never be reused
   * because ids are reserved per start.
   */
  isRegisteredChild(childId: string): boolean {
    const task = this.tasks.get(childId)
    return task !== undefined && task.error === undefined
  }

  /** Fold one record into the ledger. Unknown shapes are ignored. */
  apply(record: ExternalDelegationRecord): void {
    switch (record.kind) {
      case 'access':
        this.accessEnabled = record.enabled === true
        return
      case 'requested': {
        const existing = this.tasks.get(record.childId)
        if (existing !== undefined) return
        const task: DelegationTask = {
          childId: record.childId,
          ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
          label: record.label,
          ...(record.name === undefined ? {} : { name: record.name }),
          promptHash: record.promptHash,
          state: 'starting',
          messages: [],
        }
        this.tasks.set(record.childId, task)
        this.order.push(record.childId)
        return
      }
      case 'started': {
        const task = this.tasks.get(record.childId)
        if (task === undefined || task.state === 'failed') return
        if (task.state === 'starting' || task.state === 'running') {
          task.state = 'running'
          task.name = record.name
        }
        return
      }
      case 'settled': {
        const task = this.tasks.get(record.childId)
        if (task === undefined) return
        // A follow-up run's settlement updates the latest result: the child
        // finished again with fresh output. A start-failure stays failed.
        if (task.error !== undefined) return
        task.output = record.output
        task.stopReason = record.stopReason
        task.truncated = record.truncated === true || record.output.length > DELEGATION_OUTPUT_CAP
        if (record.diagnostic !== undefined) task.diagnostic = record.diagnostic
        else delete task.diagnostic
        task.state = stateOfStopReason(record.stopReason)
        return
      }
      case 'failed': {
        const task = this.tasks.get(record.childId)
        if (task === undefined) return
        // Only a never-published start fails this way; a settled or running
        // child reports its ending through `settled`/`interrupted`.
        if (task.state !== 'starting') return
        task.state = 'failed'
        task.error = record.error
        if (record.code !== undefined) task.code = record.code
        return
      }
      case 'message': {
        const task = this.tasks.get(record.childId)
        if (task === undefined) return
        const capped = capDelegationText(record.text, DELEGATION_MESSAGE_CAP)
        task.messages.push({
          text: capped.text,
          truncated: record.truncated === true || capped.truncated,
          read: false,
        })
        return
      }
    }
  }

  /**
   * Rebuild the ledger from the session's durable records. Tickets still
   * open at the end of the log are marked `interrupted`: the previous host
   * incarnation died before their outcome landed. The rebuild REPLACES the
   * in-memory content — call it once when the agent materializes, before
   * any live record is applied.
   */
  static fold(session: Session): DelegationLedger {
    const ledger = new DelegationLedger()
    try {
      for (const event of session.ownEvents()) {
        const record = pluginRecordOf(event)
        if (record?.type !== 'plugin:dsh-ear/delegation') continue
        ledger.apply(record.data as ExternalDelegationRecord)
      }
    } catch {
      // An unreadable log must surface NOTHING — a partially folded ledger
      // could carry a stale access-enabled fact without the later records
      // that would have constrained it.
      return new DelegationLedger()
    }
    ledger.closeInterrupted()
    return ledger
  }

  /**
   * Mark every still-open ticket `interrupted`. Used by the cold fold and
   * by host shutdown, where the in-flight outcomes will never land.
   */
  closeInterrupted(): void {
    for (const task of this.tasks.values()) {
      if (task.state === 'starting' || task.state === 'running') {
        task.state = 'interrupted'
      }
    }
  }
}

/** Map an upstream stop reason onto the ledger's task-state vocabulary. */
function stateOfStopReason(stopReason: string): DelegationTaskState {
  switch (stopReason) {
    case 'completed':
      return 'completed'
    case 'aborted':
      return 'cancelled'
    default:
      return 'failed'
  }
}
