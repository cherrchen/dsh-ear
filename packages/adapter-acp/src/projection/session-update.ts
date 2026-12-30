/**
 * Session-update projection: one ACP `session/update` notification → zero or
 * more framework {@link RuntimeEvent}s. Pure functions plus per-session state
 * (tool-call merge, active modes flag); nothing is synthesized — update kinds
 * without a contract equivalent become `extension` events.
 *
 * @module @dsh-ear/adapter-acp/projection/session-update
 */

import type {
  PlanEntry as AcpPlanEntry,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  ToolCall,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk'
import type { ExternalSessionId, JsonValue, PlanEntry, RuntimeEvent, TurnId } from '@dsh-ear/contracts'
import { brandId } from '@dsh-ear/contracts'
import { contentBlockToOutput } from '../protocol/content.ts'
import { sanitizeDetails } from '../protocol/errors.ts'
import { sessionConfigOptions } from './config-options.ts'
import { ToolCallProjector } from './tool-calls.ts'

/** Mutable per-session projection state. */
export class SessionProjection {
  readonly toolCalls = new ToolCallProjector()
  /** `turnId` of the in-flight prompt, if any. */
  turnId: TurnId | undefined
  /** Latest `configOptions` reported by the agent for this session. */
  configOptions: readonly SessionConfigOption[] = []
  /** Latest `modes` state, when the agent uses legacy modes. */
  modes: SessionModeState | null = null

  get modesInUse(): boolean {
    return this.modes !== null
  }

  /** Replace the stored config options (session response or update). */
  setConfigOptions(options: readonly SessionConfigOption[] | null | undefined): void {
    this.configOptions = options ?? []
  }

  /** Replace the stored modes state. */
  setModes(modes: SessionModeState | null | undefined): void {
    this.modes = modes ?? null
  }

  /** Apply a `current_mode_update` to the stored modes state. */
  applyModeUpdate(modeId: string): void {
    if (this.modes !== null) {
      this.modes = { ...this.modes, currentModeId: modeId }
    }
  }

  /** The full current `ConfigOption[]` for `config.updated` events. */
  currentConfigOptions(): ReturnType<typeof sessionConfigOptions> {
    return sessionConfigOptions(this.configOptions, this.modes)
  }

  reset(): void {
    this.toolCalls.reset()
    this.turnId = undefined
    this.configOptions = []
    this.modes = null
  }
}

const PLAN_STATUS: Record<AcpPlanEntry['status'], PlanEntry['status']> = {
  pending: 'pending',
  in_progress: 'in-progress',
  completed: 'completed',
}

function mapPlanEntries(entries: readonly AcpPlanEntry[]): PlanEntry[] {
  return entries.map((entry) => ({
    content: entry.content,
    priority: entry.priority,
    status: PLAN_STATUS[entry.status] ?? 'pending',
  }))
}

function extensionEvent(update: SessionUpdate, turnId: TurnId | undefined): RuntimeEvent {
  const { sessionUpdate: tag, ...rest } = update as Record<string, unknown> & {
    sessionUpdate: string
  }
  const payload = (sanitizeDetails(rest) ?? null) as JsonValue
  return {
    type: 'extension',
    namespace: 'acp',
    name: tag,
    ...(turnId === undefined ? {} : { turnId }),
    payload,
  }
}

type TurnScopedEvent = Extract<RuntimeEvent, { readonly turnId?: TurnId }>

function withTurn(event: TurnScopedEvent, turnId: TurnId | undefined): TurnScopedEvent {
  return turnId === undefined ? event : ({ ...event, turnId } as TurnScopedEvent)
}

/**
 * Project one `session/update` notification. `ctx` carries the per-session
 * projection state; the returned events already carry `turnId` where the
 * protocol associates them with the running turn.
 */
export function projectSessionUpdate(update: SessionUpdate, ctx: SessionProjection): RuntimeEvent[] {
  const turnId = ctx.turnId
  switch (update.sessionUpdate) {
    case 'user_message_chunk':
      return [
        withTurn(
          {
            type: 'message.delta',
            ...(update.messageId === undefined || update.messageId === null
              ? {}
              : { messageId: update.messageId }),
            role: 'user',
            content: contentBlockToOutput(update.content),
          } as const,
          turnId,
        ),
      ]
    case 'agent_message_chunk':
      return [
        withTurn(
          {
            type: 'message.delta',
            ...(update.messageId === undefined || update.messageId === null
              ? {}
              : { messageId: update.messageId }),
            role: 'assistant',
            content: contentBlockToOutput(update.content),
          } as const,
          turnId,
        ),
      ]
    case 'agent_thought_chunk':
      return [
        withTurn(
          {
            type: 'reasoning.delta',
            ...(update.messageId === undefined || update.messageId === null
              ? {}
              : { messageId: update.messageId }),
            content: contentBlockToOutput(update.content),
          } as const,
          turnId,
        ),
      ]
    case 'tool_call':
      return [
        withTurn({ type: 'tool.observed', call: ctx.toolCalls.apply(update as ToolCall) } as const, turnId),
      ]
    case 'tool_call_update':
      return [
        withTurn(
          { type: 'tool.observed', call: ctx.toolCalls.applyUpdate(update as ToolCallUpdate) } as const,
          turnId,
        ),
      ]
    case 'plan':
      return [withTurn({ type: 'plan.updated', entries: mapPlanEntries(update.entries) } as const, turnId)]
    case 'plan_update':
      if (update.plan.type === 'items') {
        return [
          withTurn({ type: 'plan.updated', entries: mapPlanEntries(update.plan.entries) } as const, turnId),
        ]
      }
      return [extensionEvent(update, turnId)]
    case 'available_commands_update':
      return [
        {
          type: 'commands.updated',
          commands: update.availableCommands.map((command) => ({
            name: command.name,
            description: command.description,
            ...(command.input?.hint === undefined || command.input?.hint === null
              ? {}
              : { inputHint: command.input.hint }),
          })),
        },
      ]
    case 'current_mode_update': {
      if (!ctx.modesInUse) return [extensionEvent(update, turnId)]
      ctx.applyModeUpdate(update.currentModeId)
      return [{ type: 'config.updated', options: ctx.currentConfigOptions() }]
    }
    case 'config_option_update': {
      ctx.setConfigOptions(update.configOptions)
      return [{ type: 'config.updated', options: ctx.currentConfigOptions() }]
    }
    case 'session_info_update':
      return [
        {
          type: 'session.info',
          ...(update.title === undefined || update.title === null ? {} : { title: update.title }),
        },
      ]
    case 'usage_update':
      return [
        withTurn(
          {
            type: 'usage.reported',
            usage: {
              contextUsed: update.used,
              contextSize: update.size,
              ...(update.cost === undefined || update.cost === null
                ? {}
                : { cost: { amount: update.cost.amount, currency: update.cost.currency } }),
            },
          } as const,
          turnId,
        ),
      ]
    case 'session_message': {
      // Inter-session messages never surface as user messages (ADR-0016).
      const content = (update.content ?? []).map((block) => contentBlockToOutput(block))
      return [
        {
          type: 'session.message',
          messageId: update.messageId,
          ...(update.senderSessionId === undefined || update.senderSessionId === null
            ? {}
            : { senderId: brandId<ExternalSessionId>(update.senderSessionId) }),
          ...(update.recipientSessionId === undefined || update.recipientSessionId === null
            ? {}
            : { recipientId: brandId<ExternalSessionId>(update.recipientSessionId) }),
          content,
          update: 'replace',
        },
      ]
    }
    case 'session_message_chunk':
      return [
        {
          type: 'session.message',
          messageId: update.messageId,
          content: [contentBlockToOutput(update.content)],
          update: 'append',
        },
      ]
    case 'plan_removed':
    case 'notice':
    case 'compaction_update':
    case 'compaction_summary_chunk':
    case 'subagent_update':
      return [extensionEvent(update, turnId)]
  }
}
