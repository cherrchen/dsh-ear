/**
 * The `externalAgentRuntime` session projection: a pure fold of this
 * plugin's `plugin:dsh-ear/*` records (plus the native
 * approval audit pair) into the client-visible
 * {@link ExternalAgentRuntimeProjection} wire value.
 *
 * The fold is deliberately record-driven: it never invents native facts.
 * `output` records (deltas, tool observations, plans) are the chat timeline's
 * business and cost this unit nothing — `apply` returns the same state
 * reference for them and for every unrelated event.
 *
 * @module @dsh-ear/adapter-dsh/projection/external-runtime
 */

import type {} from '@deepseek-ai/dsh-user-approval/types'
import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {
  AgentCapabilities,
  AvailableCommand,
  ConfigOption,
  ExternalAgentRuntimeProjection,
  ExternalPendingPermission,
  PermissionRequest,
  ReportedUsage,
  RuntimeEvent,
  RuntimeFailure,
  TurnOutcome,
} from '@dsh-ear/contracts'
import type {} from './map.ts'

/** Prefix every record this plugin writes shares. */
const RECORD_PREFIX = 'plugin:dsh-ear/'

const SESSION_STATES = ['starting', 'idle', 'running', 'detached', 'closing', 'closed', 'failed'] as const

const pendingPermissionSchema = z.object({
  id: z.string(),
  turnId: z.string().optional(),
  toolName: z.string().optional(),
})

/**
 * State and wire share one shape: the fold state IS the wire value (plain
 * JSON by the unit contract). `z.custom` marks the nested contract payloads
 * the writer produced — the top-level shape is what checkpoint validation
 * needs to police.
 */
export const externalAgentRuntimeProjectionSchema = z.object({
  isExternal: z.boolean(),
  agentDefinitionId: z.string().optional(),
  bindingStatus: z.string().optional(),
  runtimeState: z.enum(SESSION_STATES).optional(),
  runtimeFailure: z.custom<RuntimeFailure>().optional(),
  capabilities: z.custom<AgentCapabilities>().optional(),
  configOptions: z.array(z.custom<ConfigOption>()),
  commands: z.array(z.custom<AvailableCommand>()),
  pendingPermissions: z.array(pendingPermissionSchema),
  pendingApprovals: z.array(z.string()),
  lastTurnOutcome: z.custom<TurnOutcome>().optional(),
  title: z.string().optional(),
  usage: z.custom<ReportedUsage>().optional(),
  promotedSessionId: z.string().optional(),
  handoffSessionId: z.string().optional(),
  handoffError: z.string().optional(),
  promotionError: z.string().optional(),
  nativeSubagents: z.object({ enabled: z.boolean() }).optional(),
  harnessChild: z
    .object({
      externalSessionId: z.string(),
      agentDefinitionId: z.string(),
      activity: z.enum(['running', 'requires-action', 'idle', 'unknown', 'unconfirmed', 'disconnected']),
      stopReason: z.string().optional(),
      error: z.custom<{ message: string; code?: string }>().optional(),
      description: z.string().optional(),
      title: z.string().optional(),
      cancellable: z.boolean(),
    })
    .optional(),
}) as unknown as z.ZodType<ExternalAgentRuntimeProjection>

const EMPTY: ExternalAgentRuntimeProjection = Object.freeze({
  isExternal: false,
  configOptions: [],
  commands: [],
  pendingPermissions: [],
  pendingApprovals: [],
})

/** Record suffixes this unit consumes; `output` and unknown kinds fold to nothing. */
type RecordKind =
  | 'binding'
  | 'capabilities'
  | 'status'
  | 'session'
  | 'turn'
  | 'permission'
  | 'output'
  | 'promotion'
  | 'handoff'
  | 'delegation'
  | 'child'

function recordKindOf(event: SessionEvent): RecordKind | undefined {
  if (event.ignorable !== true) return undefined
  const type = event.type as string
  if (!type.startsWith(RECORD_PREFIX)) return undefined
  const kind = type.slice(RECORD_PREFIX.length)
  switch (kind) {
    case 'binding':
    case 'capabilities':
    case 'status':
    case 'session':
    case 'turn':
    case 'permission':
    case 'output':
    case 'promotion':
    case 'handoff':
    case 'delegation':
    case 'child':
      return kind
    default:
      return undefined
  }
}

interface EventRecord {
  readonly event?: RuntimeEvent
  readonly binding?: {
    readonly agentDefinitionId?: string
    readonly status?: string
  }
  readonly capabilities?: AgentCapabilities
  /** Promotion/handoff marker: the session the client navigates to. */
  readonly sessionId?: string
  /** Handoff failure text, when the target session could not be created. */
  readonly error?: string
  /** Delegation record discriminants the fold consumes. */
  readonly kind?: string
  readonly enabled?: boolean
}

/** Harness-child record payload view (ADR-0016); the union is owned by the writer. */
interface ChildRecordData {
  readonly kind?: string
  readonly externalSessionId?: string
  readonly agentDefinitionId?: string
  readonly activity?: 'running' | 'requires-action' | 'idle' | 'unknown' | 'unconfirmed' | 'disconnected'
  readonly stopReason?: string
  readonly error?: { readonly message: string; readonly code?: string }
  readonly cancellable?: boolean
  readonly title?: string
  readonly description?: string
}

function pendingOf(request: PermissionRequest): ExternalPendingPermission {
  return {
    id: String(request.id),
    ...(request.turnId === undefined ? {} : { turnId: String(request.turnId) }),
    ...(request.toolCall === undefined ? {} : { toolName: request.toolCall.title }),
  }
}

function withPending(
  state: ExternalAgentRuntimeProjection,
  pending: readonly ExternalPendingPermission[],
): ExternalAgentRuntimeProjection {
  return pending.length === state.pendingPermissions.length &&
    pending.every((entry, index) => entry.id === state.pendingPermissions[index]?.id)
    ? state
    : { ...state, pendingPermissions: pending }
}

function foldRecord(
  state: ExternalAgentRuntimeProjection,
  kind: RecordKind,
  data: unknown,
): ExternalAgentRuntimeProjection {
  const record = (data ?? {}) as EventRecord
  switch (kind) {
    case 'binding': {
      const binding = record.binding
      if (binding === undefined) return state
      const agentDefinitionId = binding.agentDefinitionId
      const bindingStatus = binding.status
      if (
        state.isExternal &&
        state.agentDefinitionId === agentDefinitionId &&
        state.bindingStatus === bindingStatus
      ) {
        return state
      }
      return {
        ...state,
        isExternal: true,
        ...(agentDefinitionId === undefined ? {} : { agentDefinitionId }),
        ...(bindingStatus === undefined ? {} : { bindingStatus }),
      }
    }
    case 'capabilities': {
      const capabilities = record.capabilities
      if (capabilities === undefined || state.capabilities === capabilities) return state
      return { ...state, capabilities }
    }
    case 'status': {
      const event = record.event
      if (event?.type !== 'session.state') return state
      const failure = event.failure
      if (state.runtimeState === event.state && state.runtimeFailure === failure) return state
      // A healthy state report clears a previously recorded failure.
      const { runtimeFailure: _previous, ...rest } = state
      return failure === undefined
        ? { ...rest, runtimeState: event.state }
        : { ...rest, runtimeState: event.state, runtimeFailure: failure }
    }
    case 'session': {
      const event = record.event
      if (event === undefined) return state
      switch (event.type) {
        case 'config.updated':
          return state.configOptions === event.options ? state : { ...state, configOptions: event.options }
        case 'commands.updated':
          return state.commands === event.commands ? state : { ...state, commands: event.commands }
        case 'session.info':
          return event.title === undefined || state.title === event.title
            ? state
            : { ...state, title: event.title }
        case 'usage.reported':
          return state.usage === event.usage ? state : { ...state, usage: event.usage }
        default:
          return state
      }
    }
    case 'promotion': {
      if (record.error !== undefined && record.error !== '') {
        return state.promotionError === record.error ? state : { ...state, promotionError: record.error }
      }
      const promoted = record.sessionId
      if (promoted === undefined || promoted === '') return state
      // A successful promotion retires the failure text of an earlier attempt.
      const { promotionError: _cleared, ...rest } = state
      if (state.promotedSessionId === promoted && state.promotionError === undefined) return state
      return { ...rest, promotedSessionId: promoted }
    }
    case 'handoff': {
      if (record.error !== undefined && record.error !== '') {
        return state.handoffError === record.error ? state : { ...state, handoffError: record.error }
      }
      const target = record.sessionId
      if (target === undefined || target === '') return state
      // A successful handoff retires the failure text of an earlier attempt.
      const { handoffError: _cleared, ...rest } = state
      if (state.handoffSessionId === target && state.handoffError === undefined) return state
      return { ...rest, handoffSessionId: target }
    }
    case 'delegation': {
      // Only access records touch the wire view: the client needs the
      // session's current delegation state for the modal switch, nothing
      // more. Task traffic stays in the ledger and the child pages.
      if (record.kind !== 'access') return state
      const enabled = record.enabled === true
      if (state.nativeSubagents?.enabled === enabled) return state
      return { ...state, nativeSubagents: { enabled } }
    }
    case 'child': {
      // ADR-0016: the marker establishes identity; each snapshot refreshes
      // the activity view. `isExternal` deliberately stays false — a harness
      // child is a read-only projection, not a runtime-driven session.
      const child = data as ChildRecordData | undefined
      if (child?.kind === 'marker') {
        const externalSessionId = child.externalSessionId
        const agentDefinitionId = child.agentDefinitionId
        if (externalSessionId === undefined || agentDefinitionId === undefined) return state
        const existing = state.harnessChild
        if (existing !== undefined && existing.externalSessionId === externalSessionId) return state
        return {
          ...state,
          harnessChild: {
            externalSessionId,
            agentDefinitionId,
            activity: 'unconfirmed',
            cancellable: false,
          },
        }
      }
      if (child?.kind !== 'snapshot') return state
      const existing = state.harnessChild
      if (existing === undefined || child.activity === undefined) return state
      const next: NonNullable<ExternalAgentRuntimeProjection['harnessChild']> = {
        externalSessionId: existing.externalSessionId,
        agentDefinitionId: existing.agentDefinitionId,
        activity: child.activity,
        cancellable: child.cancellable === true,
        ...(child.stopReason === undefined ? {} : { stopReason: child.stopReason }),
        ...(child.error === undefined ? {} : { error: child.error }),
        ...(child.title === undefined ? {} : { title: child.title }),
        ...(child.description === undefined ? {} : { description: child.description }),
      }
      if (
        existing.activity === next.activity &&
        existing.cancellable === next.cancellable &&
        existing.stopReason === next.stopReason &&
        existing.title === next.title &&
        existing.description === next.description &&
        existing.error === next.error
      ) {
        return state
      }
      return { ...state, harnessChild: next }
    }
    case 'turn': {
      const event = record.event
      if (event?.type !== 'turn.ended' || state.lastTurnOutcome === event.outcome) return state
      return { ...state, lastTurnOutcome: event.outcome }
    }
    case 'permission': {
      const event = record.event
      if (event?.type === 'permission.requested') {
        const pending = pendingOf(event.request)
        if (state.pendingPermissions.some((entry) => entry.id === pending.id)) return state
        return withPending(state, [...state.pendingPermissions, pending])
      }
      if (event?.type === 'permission.resolved') {
        const id = String(event.requestId)
        const next = state.pendingPermissions.filter((entry) => entry.id !== id)
        return next.length === state.pendingPermissions.length ? state : withPending(state, next)
      }
      return state
    }
    default:
      return state
  }
}

function approvalIdOf(data: unknown): string | undefined {
  const id = (data as { id?: unknown } | undefined)?.id
  return typeof id === 'string' ? id : undefined
}

/**
 * The registered projection unit. `apply` returns the same state reference
 * for every event it does not own — including all `output` records, so a
 * token stream costs zero projection work.
 */
export const externalAgentRuntimeProjectionDefinition = {
  key: 'externalAgentRuntime',
  stateSchema: externalAgentRuntimeProjectionSchema,
  init: (): ExternalAgentRuntimeProjection => EMPTY,
  apply(state: ExternalAgentRuntimeProjection, event: SessionEvent): ExternalAgentRuntimeProjection {
    const kind = recordKindOf(event)
    if (kind !== undefined) return foldRecord(state, kind, event.data)
    if (event.type === 'approval/asked') {
      const id = approvalIdOf(event.data)
      if (id === undefined || state.pendingApprovals.includes(id)) return state
      return { ...state, pendingApprovals: [...state.pendingApprovals, id] }
    }
    if (event.type === 'approval/decided') {
      const id = approvalIdOf(event.data)
      if (id === undefined) return state
      const next = state.pendingApprovals.filter((entry) => entry !== id)
      return next.length === state.pendingApprovals.length ? state : { ...state, pendingApprovals: next }
    }
    if (event.type === 'model/selection') {
      // A newer pick supersedes any switch failure: the rollback lands BEFORE
      // the failure record, so whatever selection arrives later than the
      // record is always a fresh user action.
      if (state.handoffError === undefined && state.promotionError === undefined) return state
      const { handoffError: _handoff, promotionError: _promotion, ...rest } = state
      return rest
    }
    return state
  },
  wire: {
    viewSchema: externalAgentRuntimeProjectionSchema,
    view: (state: ExternalAgentRuntimeProjection) => state,
  },
  stateVersion: 2,
} satisfies ProjectionDefinition<'externalAgentRuntime', ExternalAgentRuntimeProjection>
