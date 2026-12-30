/**
 * Pure fold from this plugin's `plugin:dsh-ear/*` session
 * records into chat-node state. No React, no cordis, no DSH imports beyond
 * the event type — every function is unit-testable without a browser.
 *
 * Record shapes are owned by `packages/adapter-dsh/src/persistence/
 * plugin-records.ts`; the wire mirrors live in `./wire.ts`. Readers must
 * tolerate missing fields and unknown payload shapes: the session log is the
 * authority only for ordering, never for semantics.
 *
 * @module dsh-ear/client/records
 */

import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import { RECORD_PREFIX, asRuntimeEvent, asString, isRecord, outputText } from './wire.ts'
import type {
  ObservedToolCall,
  PlanEntry,
  RecordKind,
  RuntimeEvent,
  RuntimeFailure,
  SessionEventEnvelope,
  SessionState,
  TurnOutcome,
} from './wire.ts'

/** One narrowed plugin record as the client event window delivers it. */
export interface PluginRecordView {
  readonly kind: RecordKind
  readonly seq: number
  readonly time: number
  /** The record payload, unvalidated. */
  readonly data: unknown
  /** `data.event` narrowed to a known RuntimeEvent discriminant, when present. */
  readonly event?: RuntimeEvent
  /** Delta-stream identity carried by `output` records. */
  readonly stream?: string
}

const RECORD_KINDS: ReadonlySet<string> = new Set<RecordKind>([
  'binding',
  'capabilities',
  'status',
  'session',
  'turn',
  'permission',
  'output',
])

/**
 * Narrow one window event to this plugin's record envelope. Returns
 * `undefined` for every native event and for `plugin:` records of other
 * owners. The static `SessionEvent` union does not model plugin records, so
 * the envelope is read through the wire mirror.
 */
export function externalRecordOf(event: SessionEventLike): PluginRecordView | undefined {
  const envelope = event as unknown as SessionEventEnvelope
  const type = envelope.type
  if (typeof type !== 'string' || !type.startsWith(RECORD_PREFIX)) return undefined
  const kind = type.slice(RECORD_PREFIX.length)
  if (!RECORD_KINDS.has(kind)) return undefined
  const data = envelope.data
  const view: PluginRecordView = {
    kind: kind as RecordKind,
    seq: envelope.seq,
    time: envelope.time,
    data,
  }
  if (!isRecord(data)) return view
  const runtimeEvent = asRuntimeEvent(data.event)
  const stream = asString(data.stream)
  return {
    ...view,
    ...(runtimeEvent === undefined ? {} : { event: runtimeEvent }),
    ...(stream === undefined ? {} : { stream }),
  }
}

/* ------------------------------------------------------------------------ */
/* Delta streams (message.delta / reasoning.delta).                          */
/* ------------------------------------------------------------------------ */

/** Accumulated text of one uninterrupted delta run. */
export interface ExternalDeltaState {
  /** Seq of the stream's first record; the node anchors here. */
  readonly firstSeq: number
  /** Seq of the latest folded record. */
  readonly lastSeq: number
  /** Time of the stream's first record. */
  readonly time: number
  readonly turnId?: string
  readonly messageId?: string
  /** Present on `message.delta` streams only. */
  readonly role?: 'assistant' | 'user'
  /** Concatenated text fragments in seq order. */
  readonly text: string
}

type DeltaRuntimeEvent = Extract<RuntimeEvent, { readonly type: 'message.delta' | 'reasoning.delta' }>

function deltaEventOf(
  event: SessionEventLike,
  type: DeltaRuntimeEvent['type'],
):
  | { readonly record: PluginRecordView; readonly delta: DeltaRuntimeEvent; readonly text: string }
  | undefined {
  const record = externalRecordOf(event)
  if (record?.kind !== 'output' || record.event?.type !== type) return undefined
  const text = outputText(record.event.content)
  if (text === undefined) return undefined
  return { record, delta: record.event as DeltaRuntimeEvent, text }
}

/**
 * Fold the first record of a delta stream. Returns `undefined` when the event
 * is not a text delta of the requested kind — the definition's `match` uses
 * the same predicate, so a `start` never sees a foreign event.
 */
export function foldDeltaStart(
  event: SessionEventLike,
  type: DeltaRuntimeEvent['type'],
): ExternalDeltaState | undefined {
  const parts = deltaEventOf(event, type)
  if (parts === undefined) return undefined
  const { record, delta, text } = parts
  return {
    firstSeq: record.seq,
    lastSeq: record.seq,
    time: record.time,
    ...(delta.turnId === undefined ? {} : { turnId: delta.turnId }),
    ...(delta.messageId === undefined ? {} : { messageId: delta.messageId }),
    ...(delta.type === 'message.delta' ? { role: delta.role } : {}),
    text,
  }
}

/** Append one later record of the same stream. */
export function foldDeltaUpdate(
  state: ExternalDeltaState,
  event: SessionEventLike,
  type: DeltaRuntimeEvent['type'],
): ExternalDeltaState {
  const parts = deltaEventOf(event, type)
  if (parts === undefined) return state
  const { record, text } = parts
  return { ...state, lastSeq: record.seq, text: state.text + text }
}

/** Stable context id for one delta stream: the writer's stream id, or the record seq as a degenerate fallback. */
export function deltaStreamId(record: PluginRecordView): string | undefined {
  if (record.kind !== 'output') return undefined
  if (record.event?.type !== 'message.delta' && record.event?.type !== 'reasoning.delta') return undefined
  return record.stream ?? `seq:${record.seq}`
}

/* ------------------------------------------------------------------------ */
/* Observed tool calls (latest-snapshot semantics).                          */
/* ------------------------------------------------------------------------ */

/** Latest merged snapshot of one observed tool call. */
export interface ExternalCallState {
  readonly firstSeq: number
  readonly lastSeq: number
  readonly time: number
  readonly call: ObservedToolCall
}

/**
 * Fold one `tool.observed` record. The event already carries the merged
 * current snapshot, so every fold REPLACES the call — position stays at the
 * first observation while content/status track the latest report.
 */
export function foldToolCall(event: SessionEventLike): ExternalCallState | undefined {
  const record = externalRecordOf(event)
  if (record?.kind !== 'output' || record.event?.type !== 'tool.observed') return undefined
  const call = record.event.call
  if (!isRecord(call) || typeof call.id !== 'string') return undefined
  return {
    firstSeq: record.seq,
    lastSeq: record.seq,
    time: record.time,
    call: call as unknown as ObservedToolCall,
  }
}

/** Replace the snapshot while keeping the first-observation anchor. */
export function foldToolCallUpdate(state: ExternalCallState, event: SessionEventLike): ExternalCallState {
  const next = foldToolCall(event)
  if (next === undefined) return state
  return { ...next, firstSeq: state.firstSeq, time: state.time }
}

/** Stable context id for one observed call. */
export function toolCallContextId(record: PluginRecordView): string | undefined {
  if (record.kind !== 'output' || record.event?.type !== 'tool.observed') return undefined
  const id = record.event.call.id
  return typeof id === 'string' && id !== '' ? `call:${id}` : undefined
}

/* ------------------------------------------------------------------------ */
/* Plan snapshots.                                                           */
/* ------------------------------------------------------------------------ */

/** Latest plan snapshot published by the harness. */
export interface ExternalPlanState {
  readonly firstSeq: number
  readonly lastSeq: number
  readonly time: number
  readonly turnId?: string
  readonly entries: readonly PlanEntry[]
}

/** Fold one `plan.updated` record (a full snapshot, not a delta). */
export function foldPlan(event: SessionEventLike): ExternalPlanState | undefined {
  const record = externalRecordOf(event)
  if (record?.kind !== 'output' || record.event?.type !== 'plan.updated') return undefined
  const entries = record.event.entries
  if (!Array.isArray(entries)) return undefined
  return {
    firstSeq: record.seq,
    lastSeq: record.seq,
    time: record.time,
    ...(record.event.turnId === undefined ? {} : { turnId: record.event.turnId }),
    entries: entries as unknown as readonly PlanEntry[],
  }
}

/** Replace the snapshot while keeping the first-publication anchor. */
export function foldPlanUpdate(state: ExternalPlanState, event: SessionEventLike): ExternalPlanState {
  const next = foldPlan(event)
  if (next === undefined) return state
  return { ...next, firstSeq: state.firstSeq, time: state.time }
}

/** Stable context id for one plan stream (per turn, or session-scoped). */
export function planContextId(record: PluginRecordView): string | undefined {
  if (record.kind !== 'output' || record.event?.type !== 'plan.updated') return undefined
  return `plan:${record.event.turnId ?? 'session'}`
}

/* ------------------------------------------------------------------------ */
/* Turn notices and runtime status.                                          */
/* ------------------------------------------------------------------------ */

/** A non-`completed` turn outcome worth a timeline notice. */
export interface ExternalTurnNoticeState {
  readonly seq: number
  readonly time: number
  readonly turnId: string
  readonly outcome: Exclude<TurnOutcome, { readonly kind: 'completed' }>
}

/**
 * Fold one `turn.ended` record. `completed` outcomes produce no node — the
 * assistant text already carries the turn — every other outcome becomes a
 * notice. Returns `undefined` for completed turns and foreign events.
 */
export function foldTurnEnded(event: SessionEventLike): ExternalTurnNoticeState | undefined {
  const record = externalRecordOf(event)
  if (record?.kind !== 'turn' || record.event?.type !== 'turn.ended') return undefined
  const outcome = record.event.outcome
  if (!isRecord(outcome) || outcome.kind === 'completed') return undefined
  const turnId = record.event.turnId
  if (typeof turnId !== 'string') return undefined
  return {
    seq: record.seq,
    time: record.time,
    turnId,
    outcome: outcome as unknown as ExternalTurnNoticeState['outcome'],
  }
}

/** Latest reported runtime state plus its failure facts, when any. */
export interface ExternalStatusState {
  readonly seq: number
  readonly time: number
  readonly state: SessionState
  readonly failure?: RuntimeFailure
}

/**
 * Fold one `session.state` record. Every state lands in the single
 * `runtime-status` context so a later healthy report clears an earlier
 * failure notice; the view node decides what is worth showing.
 */
export function foldSessionState(event: SessionEventLike): ExternalStatusState | undefined {
  const record = externalRecordOf(event)
  if (record?.kind !== 'status' || record.event?.type !== 'session.state') return undefined
  const state = record.event.state
  if (
    state !== 'starting' &&
    state !== 'idle' &&
    state !== 'running' &&
    state !== 'detached' &&
    state !== 'closing' &&
    state !== 'closed' &&
    state !== 'failed'
  ) {
    return undefined
  }
  const failure = record.event.failure
  return {
    seq: record.seq,
    time: record.time,
    state,
    ...(failure === undefined ? {} : { failure: failure as RuntimeFailure }),
  }
}

/* ------------------------------------------------------------------------ */
/* Inter-session messages (session.message, ADR-0016).                        */
/* ------------------------------------------------------------------------ */

/** Folded state of one inter-session message. */
export interface ExternalSessionMessageState {
  readonly firstSeq: number
  readonly lastSeq: number
  readonly time: number
  readonly messageId: string
  readonly senderId?: string
  readonly recipientId?: string
  /** Concatenated plain-text content in arrival order. */
  readonly text: string
}

type SessionMessageEvent = Extract<RuntimeEvent, { readonly type: 'session.message' }>

function sessionMessageOf(
  event: SessionEventLike,
): { readonly record: PluginRecordView; readonly message: SessionMessageEvent } | undefined {
  const record = externalRecordOf(event)
  if (record?.kind !== 'output' || record.event?.type !== 'session.message') return undefined
  return { record, message: record.event as SessionMessageEvent }
}

/** Identity key grouping one inter-session message's upsert+chunks. */
export function sessionMessageContextId(event: SessionEventLike): string | undefined {
  const parts = sessionMessageOf(event)
  if (parts === undefined || parts.message.messageId === '') return undefined
  return `sesmsg:${parts.message.messageId}`
}

/** Fold one session.message record into the running state. */
export function foldSessionMessage(
  state: ExternalSessionMessageState | undefined,
  event: SessionEventLike,
): ExternalSessionMessageState | undefined {
  const parts = sessionMessageOf(event)
  if (parts === undefined) return state
  const { record, message } = parts
  const text = message.content
    .map((block) => outputText(block))
    .filter((fragment): fragment is string => fragment !== undefined)
    .join('')
  if (state === undefined) {
    return {
      firstSeq: record.seq,
      lastSeq: record.seq,
      time: record.time,
      messageId: message.messageId,
      ...(message.senderId === undefined ? {} : { senderId: message.senderId }),
      ...(message.recipientId === undefined ? {} : { recipientId: message.recipientId }),
      text,
    }
  }
  // `replace` carries the whole message; `append` continues it. Attribution
  // fields arrive on the upsert and persist across chunks.
  return {
    ...state,
    lastSeq: record.seq,
    ...(message.senderId === undefined ? {} : { senderId: message.senderId }),
    ...(message.recipientId === undefined ? {} : { recipientId: message.recipientId }),
    text: message.update === 'replace' ? text : state.text + text,
  }
}
