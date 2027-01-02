/**
 * Conversation node definitions for external-agent records.
 *
 * Each definition folds one family of `plugin:dsh-ear/*`
 * session records into a single chat Timeline node. The fold itself lives in
 * `./records.ts` as pure functions; this module only adapts those folds to the
 * `ConversationNodeDefinition` contract and declares the final Chat renderer
 * kinds through the `ChatNodeDataMap` merge (the same seam
 * `dsh-client-ui-goal` uses for `command-input`).
 *
 * Identity rules:
 *
 * - delta streams group by the writer's `stream` id (falling back to the
 *   record seq for degenerate single-record streams);
 * - tool calls group by the harness `call.id`;
 * - plans group by `turnId` (or `session` when the harness reports none);
 * - turn notices group by `turnId` and only non-`completed` outcomes match;
 * - runtime status folds into ONE `runtime-status` context whose latest
 *   `session.state` decides whether a notice node exists at all.
 *
 * Every matching record returns `role: 'start'`: the engine treats a later
 * `start` match on an initialized Context as an update, which is exactly the
 * semantics these append/snapshot folds need — and it keeps history replay,
 * live append, and window prepend on one code path.
 *
 * @module dsh-ear/client/nodes
 */

import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ConversationLocation,
  ConversationNodeContext,
  ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  ChatConversationViewNode,
  ChatGroupTree,
  ChatNodeDataMap,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import {
  deltaStreamId,
  externalRecordOf,
  foldDeltaStart,
  foldDeltaUpdate,
  foldPlan,
  foldPlanUpdate,
  foldSessionMessage,
  foldSessionState,
  foldToolCall,
  foldToolCallUpdate,
  foldTurnEnded,
  sessionMessageContextId,
  toolCallContextId,
  planContextId,
  type ExternalDeltaState,
  type ExternalCallState,
  type ExternalPlanState,
  type ExternalSessionMessageState,
  type ExternalStatusState,
  type ExternalTurnNoticeState,
  type PluginRecordView,
} from './records.ts'
import type { ObservedToolCall, PlanEntry, RuntimeFailure, SessionState, TurnOutcome } from './wire.ts'

/* ------------------------------------------------------------------------ */
/* Chat renderer payloads (merged into ChatNodeDataMap below).               */
/* ------------------------------------------------------------------------ */

/** One external assistant/user text stream as the chat row renders it. */
export interface ExternalMessageChatData {
  readonly text: string
  readonly role: 'assistant' | 'user'
  /** True while the owning runtime turn is still open. */
  readonly streaming: boolean
  readonly time: number
  readonly turnId?: string
  readonly messageId?: string
}

/** One harness-reported reasoning stream, labelled as such by the renderer. */
export interface ExternalReasoningChatData {
  readonly text: string
  readonly streaming: boolean
  readonly time: number
  readonly turnId?: string
  readonly messageId?: string
}

/** Latest merged snapshot of one observed tool call. */
export interface ExternalToolChatData {
  readonly call: ObservedToolCall
  /**
   * The owning turn closed while the call was still pending/in-progress:
   * nothing will settle it anymore, so the row renders stopped instead of
   * shimmering forever.
   */
  readonly stopped: boolean
  readonly time: number
}

/** Latest plan snapshot published by the harness. */
export interface ExternalPlanChatData {
  readonly turnId?: string
  readonly entries: readonly PlanEntry[]
  readonly time: number
}

/** Non-completed runtime turn outcome rendered as a timeline notice. */
export interface ExternalTurnNoticeChatData {
  readonly kind: 'turn'
  readonly turnId: string
  readonly outcome: Exclude<TurnOutcome, { readonly kind: 'completed' }>
  readonly time: number
}

/** Runtime-level failure notice (the `session.state` record's latest value). */
export interface ExternalRuntimeNoticeChatData {
  readonly kind: 'runtime'
  readonly state: SessionState
  readonly failure?: RuntimeFailure
  readonly time: number
}

/** Union payload of the `external-notice` chat kind. */
export type ExternalNoticeChatData = ExternalTurnNoticeChatData | ExternalRuntimeNoticeChatData

/** One inter-session message, compact and attributed (ADR-0016). */
export interface ExternalSessionMessageChatData {
  readonly text: string
  readonly senderId?: string
  readonly recipientId?: string
  readonly time: number
}

/** The ChatNodeDataMap keys this plugin contributes. */
export type ExternalChatNodeKind =
  | 'external-message'
  | 'external-reasoning'
  | 'external-tool'
  | 'external-plan'
  | 'external-notice'
  | 'external-session-message'

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** Streamed external assistant/user text. */
    'external-message': ExternalMessageChatData
    /** Streamed harness-reported reasoning. */
    'external-reasoning': ExternalReasoningChatData
    /** One observed tool call with its merged content snapshot. */
    'external-tool': ExternalToolChatData
    /** Latest harness-published plan snapshot. */
    'external-plan': ExternalPlanChatData
    /** Turn-outcome or runtime-failure notice. */
    'external-notice': ExternalNoticeChatData
    /** Inter-session message (never a user message). */
    'external-session-message': ExternalSessionMessageChatData
  }
}

/* ------------------------------------------------------------------------ */
/* Shared node construction.                                                  */
/* ------------------------------------------------------------------------ */

/** Resolve the best currently loaded Location (latest match wins over start). */
function contextLocation(context: ConversationNodeContext): ConversationLocation {
  return context.matches.at(-1)?.location ?? context.start?.location ?? { kind: 'unresolved' }
}

/** Whether the Location's owning turn is still open (drives the streaming hint). */
function turnIsOpen(location: ConversationLocation): boolean {
  if (location.kind !== 'turn' && location.kind !== 'step') return false
  return location.turn.status === 'open'
}

/** The owning turn's durable end reason, when the Location resolves to a closed turn. */
function turnEndReason(location: ConversationLocation) {
  if (location.kind !== 'turn' && location.kind !== 'step') return undefined
  return location.turn.end?.data?.reason
}

/**
 * Outcome-notice suppression: the Host closes every runtime turn with a
 * native turn/end, whose own process row already carries error, max-tokens,
 * and interrupted reasons. While the turn is still open the native closing
 * reason is not decided yet, so the notice waits instead of duplicating it.
 */
function noticeCoveredNatively(location: ConversationLocation): boolean {
  if (location.kind !== 'turn' && location.kind !== 'step') return false
  if (location.turn.status === 'open') return true
  const reason = turnEndReason(location)
  return (
    reason !== undefined &&
    (reason.kind === 'error' || reason.kind === 'max-tokens' || reason.kind === 'interrupted')
  )
}

/**
 * Build one final chat node; mirrors the chat package's own `chatNode` helper.
 * The kind/data pair is checked against the merged `ChatNodeDataMap` union at
 * each call site; per-kind correlation is enforced again by the keyed slot's
 * `keyProps` typing on the renderer side.
 *
 * `groupTree` decides Turn-process folding exactly like the native
 * definitions: `'turn'` keeps the Node outside the process disclosure (the
 * position native turn-error/turn-max-tokens use), while `undefined` leaves
 * it a process member that folds into the collapsed "Completed" row — the
 * same treatment native reasoning and tool-call nodes get.
 */
function externalNode(
  context: ConversationNodeContext,
  kind: ExternalChatNodeKind,
  anchorSeq: number,
  data: ChatNodeDataMap[ExternalChatNodeKind],
  groupTree?: ChatGroupTree,
): ChatConversationViewNode & {
  readonly kind: ExternalChatNodeKind
  readonly data: ChatNodeDataMap[ExternalChatNodeKind]
} {
  return {
    key: context.key,
    kind,
    id: context.id,
    target: 'chat',
    anchorSeq,
    location: contextLocation(context),
    visibility: 'visible',
    groupTree,
    data,
  }
}

/* ------------------------------------------------------------------------ */
/* Match helpers.                                                             */
/* ------------------------------------------------------------------------ */

/** The narrowed record + stream id of one delta event, or undefined. */
function deltaRecord(
  event: SessionEventLike,
  type: 'message.delta' | 'reasoning.delta',
): { readonly record: PluginRecordView; readonly stream: string } | undefined {
  const record = externalRecordOf(event)
  if (record?.kind !== 'output' || record.event?.type !== type) return undefined
  const stream = deltaStreamId(record)
  return stream === undefined ? undefined : { record, stream }
}

/* ------------------------------------------------------------------------ */
/* Definitions.                                                               */
/* ------------------------------------------------------------------------ */

function createDeltaDefinition(options: {
  readonly kind: string
  readonly viewKind: 'external-message' | 'external-reasoning'
  readonly eventType: 'message.delta' | 'reasoning.delta'
  readonly idPrefix: string
}): ConversationNodeDefinition<ExternalDeltaState> {
  const { kind, viewKind, eventType, idPrefix } = options
  return {
    kind,
    target: 'chat',
    match: (event) => {
      const parts = deltaRecord(event, eventType)
      return parts === undefined ? null : { id: `${idPrefix}:${parts.stream}`, role: 'start' }
    },
    start: (_context, match) => {
      const state = foldDeltaStart(match.event, eventType)
      if (state === undefined) throw new Error(`${kind} start requires a ${eventType} record`)
      return state
    },
    update: (context, match) => foldDeltaUpdate(context.state, match.event, eventType),
    buildViewNode: (context) => {
      const state = context.state
      if (state === undefined) return null
      const streaming = turnIsOpen(contextLocation(context))
      const time = state.time
      if (viewKind === 'external-message') {
        // The harness's reply is the turn's visible answer: 'turn' keeps it
        // outside the foldable process disclosure, like a native reply row.
        return externalNode(
          context,
          'external-message',
          state.firstSeq - 0.1,
          {
            text: state.text,
            role: state.role ?? 'assistant',
            streaming,
            time,
            ...(state.turnId === undefined ? {} : { turnId: state.turnId }),
            ...(state.messageId === undefined ? {} : { messageId: state.messageId }),
          },
          'turn',
        )
      }
      // Reasoning folds into the process disclosure like native reasoning.
      return externalNode(context, 'external-reasoning', state.firstSeq - 0.1, {
        text: state.text,
        streaming,
        time,
        ...(state.turnId === undefined ? {} : { turnId: state.turnId }),
        ...(state.messageId === undefined ? {} : { messageId: state.messageId }),
      })
    },
  }
}

/** Streamed external assistant/user text. */
export const externalMessageDefinition = createDeltaDefinition({
  kind: 'external-agent/message',
  viewKind: 'external-message',
  eventType: 'message.delta',
  idPrefix: 'msg',
})

/** Streamed harness-reported reasoning. */
export const externalReasoningDefinition = createDeltaDefinition({
  kind: 'external-agent/reasoning',
  viewKind: 'external-reasoning',
  eventType: 'reasoning.delta',
  idPrefix: 'rsn',
})

/** One observed tool call; every report replaces the merged snapshot. */
export const externalToolDefinition: ConversationNodeDefinition<ExternalCallState> = {
  kind: 'external-agent/tool',
  target: 'chat',
  match: (event) => {
    const record = externalRecordOf(event)
    if (record?.kind !== 'output' || record.event?.type !== 'tool.observed') return null
    const id = toolCallContextId(record)
    return id === undefined ? null : { id, role: 'start' }
  },
  start: (_context, match) => {
    const state = foldToolCall(match.event)
    if (state === undefined) throw new Error('external-agent/tool start requires a tool.observed record')
    return state
  },
  update: (context, match) => foldToolCallUpdate(context.state, match.event),
  buildViewNode: (context) => {
    const state = context.state
    if (state === undefined) return null
    const location = contextLocation(context)
    const turnClosed =
      (location.kind === 'turn' || location.kind === 'step') && location.turn.status === 'closed'
    const unsettled = state.call.status === 'pending' || state.call.status === 'in-progress'
    return externalNode(context, 'external-tool', state.firstSeq - 0.1, {
      call: state.call,
      stopped: turnClosed && unsettled,
      time: state.time,
    })
  },
}

/** Latest harness-published plan snapshot. */
export const externalPlanDefinition: ConversationNodeDefinition<ExternalPlanState> = {
  kind: 'external-agent/plan',
  target: 'chat',
  match: (event) => {
    const record = externalRecordOf(event)
    if (record?.kind !== 'output' || record.event?.type !== 'plan.updated') return null
    const id = planContextId(record)
    return id === undefined ? null : { id, role: 'start' }
  },
  start: (_context, match) => {
    const state = foldPlan(match.event)
    if (state === undefined) throw new Error('external-agent/plan start requires a plan.updated record')
    return state
  },
  update: (context, match) => foldPlanUpdate(context.state, match.event),
  buildViewNode: (context) => {
    const state = context.state
    if (state === undefined) return null
    return externalNode(context, 'external-plan', state.firstSeq - 0.1, {
      ...(state.turnId === undefined ? {} : { turnId: state.turnId }),
      entries: state.entries,
      time: state.time,
    })
  },
}

/** Non-`completed` turn outcomes as timeline notices. */
export const externalTurnNoticeDefinition: ConversationNodeDefinition<ExternalTurnNoticeState> = {
  kind: 'external-agent/turn-notice',
  target: 'chat',
  match: (event) => {
    const record = externalRecordOf(event)
    if (record?.kind !== 'turn' || record.event?.type !== 'turn.ended') return null
    const outcome = record.event.outcome
    if (typeof outcome !== 'object' || outcome === null || outcome.kind === 'completed') return null
    const turnId = record.event.turnId
    return typeof turnId === 'string' && turnId !== '' ? { id: `turn-end:${turnId}`, role: 'start' } : null
  },
  start: (_context, match) => {
    const state = foldTurnEnded(match.event)
    if (state === undefined)
      throw new Error('external-agent/turn-notice start requires a non-completed turn.ended record')
    return state
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    const state = context.state
    if (state === undefined) return null
    // Cancelled turns always render: their row is only the quiet stopped tag.
    // Every other outcome defers to the native turn-end process row, which the
    // Host closes with the matching error/max-tokens/interrupted reason.
    if (state.outcome.kind !== 'cancelled' && noticeCoveredNatively(contextLocation(context))) {
      return null
    }
    return externalNode(
      context,
      'external-notice',
      state.seq - 0.1,
      {
        kind: 'turn',
        turnId: state.turnId,
        outcome: state.outcome,
        time: state.time,
      },
      'turn',
    )
  },
}

/** Runtime-level failure notices; every `session.state` folds into one context. */
export const externalStatusDefinition: ConversationNodeDefinition<ExternalStatusState> = {
  kind: 'external-agent/status',
  target: 'chat',
  match: (event) => {
    const record = externalRecordOf(event)
    if (record?.kind !== 'status' || record.event?.type !== 'session.state') return null
    return { id: 'runtime-status', role: 'start' }
  },
  start: (_context, match) => {
    const state = foldSessionState(match.event)
    if (state === undefined) throw new Error('external-agent/status start requires a session.state record')
    return state
  },
  update: (context, match) => foldSessionState(match.event) ?? context.state,
  buildViewNode: (context) => {
    const state = context.state
    if (state === undefined) return null
    // Only failures earn a timeline row; healthy transitions live in the
    // header badge through the session projection instead.
    if (state.state !== 'failed' && state.failure === undefined) return null
    // While the owning turn is still open the native turn-error row has not
    // decided yet — the plugin row would only flash red ahead of it. Once
    // closed, the native row already carries this failure verbatim when the
    // Host closed the turn with the same message.
    const location = contextLocation(context)
    if ((location.kind === 'turn' || location.kind === 'step') && location.turn.status === 'open') {
      return null
    }
    const reason = turnEndReason(location)
    if (
      state.failure !== undefined &&
      reason?.kind === 'error' &&
      reason.error?.message === state.failure.message
    ) {
      return null
    }
    return externalNode(
      context,
      'external-notice',
      state.seq - 0.1,
      {
        kind: 'runtime',
        state: state.state,
        ...(state.failure === undefined ? {} : { failure: state.failure }),
        time: state.time,
      },
      'turn',
    )
  },
}

/** Inter-session messages (ADR-0016): compact, attributed, never user text. */
export const externalSessionMessageDefinition: ConversationNodeDefinition<ExternalSessionMessageState> = {
  kind: 'external-agent/session-message',
  target: 'chat',
  match: (event) => {
    const id = sessionMessageContextId(event)
    return id === undefined ? null : { id, role: 'start' }
  },
  start: (_context, match) => {
    const state = foldSessionMessage(undefined, match.event)
    if (state === undefined) {
      throw new Error('external-agent/session-message start requires a session.message record')
    }
    return state
  },
  update: (context, match) => foldSessionMessage(context.state, match.event) ?? context.state,
  buildViewNode: (context) => {
    const state = context.state
    if (state === undefined) return null
    // Keep inter-agent instructions visible after the tool process folds.
    return externalNode(
      context,
      'external-session-message',
      state.firstSeq - 0.1,
      {
        text: state.text,
        ...(state.senderId === undefined ? {} : { senderId: state.senderId }),
        ...(state.recipientId === undefined ? {} : { recipientId: state.recipientId }),
        time: state.time,
      },
      'turn',
    )
  },
}

/** Every definition this plugin registers, in stable order. */
export const EXTERNAL_NODE_DEFINITIONS: readonly ConversationNodeDefinition[] = [
  externalMessageDefinition,
  externalReasoningDefinition,
  externalToolDefinition,
  externalPlanDefinition,
  externalTurnNoticeDefinition,
  externalStatusDefinition,
  externalSessionMessageDefinition,
]
