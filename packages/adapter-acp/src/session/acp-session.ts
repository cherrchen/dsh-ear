/**
 * ACP session: one `AgentSessionPort` per ACP `sessionId`. Translates
 * `session/prompt`, `session/cancel`, `session/set_config_option`,
 * `session/set_mode` and `session/close` onto the wire and feeds
 * `session/update` notifications through the session projection.
 *
 * @module @dsh-ear/adapter-acp/session/acp-session
 */

import { methods } from '@agentclientprotocol/sdk'
import type {
  CancelNotification,
  PromptRequest,
  PromptResponse,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
} from '@agentclientprotocol/sdk'
import type {
  AgentCapabilities,
  ConfigOption,
  ExternalSessionId,
  RuntimeFailure,
  TurnOutcome,
} from '@dsh-ear/contracts'
import { RuntimeError, SUPPORTED, brandId, unsupported } from '@dsh-ear/contracts'
import type { AgentSessionPort, NativeTurn, SessionEventSink } from '@dsh-ear/core'
import { toPromptBlocks } from '../protocol/content.ts'
import { toAcpFailure } from '../protocol/errors.ts'
import { ACP_MODE_OPTION_ID } from '../projection/config-options.ts'
import { SessionProjection, projectSessionUpdate } from '../projection/session-update.ts'
import { ToolChildren } from '../projection/tool-children.ts'
import { ChildSessionRegistry, projectChildUpdate } from './child-sessions.ts'

/** What the session needs from its owning connection. */
export interface AcpSessionHost {
  /** Send an agent-side request; rejects with a classified RuntimeError. */
  request<T>(method: string, params: unknown, operation: string, signal?: AbortSignal): Promise<T>
  /** Send an agent-side notification (fire-and-forget safe). */
  notify(method: string, params: unknown): Promise<void>
  /** Whether the owning connection already closed. */
  readonly isClosed: boolean
  /** Log a non-fatal session/close failure. */
  reportCloseFailure?(failure: RuntimeFailure): void
  /**
   * Claim a child session id for connection-level routing (ADR-0016).
   * Returns false when the id collides with a known root session.
   */
  claimChildSession(childId: string, owner: object): boolean
  /** Release every child id claimed by this owner (teardown never routes stale ids). */
  releaseChildSessions?(owner: object): void
  /** Log a protocol-level anomaly (dropped/illegal child traffic). */
  warn(message: string, details: Record<string, unknown>): void
}

function stopReasonOutcome(stopReason: PromptResponse['stopReason']): TurnOutcome {
  switch (stopReason) {
    case 'end_turn':
      return { kind: 'completed' }
    case 'cancelled':
      return { kind: 'cancelled' }
    case 'refusal':
      return { kind: 'refused' }
    case 'max_tokens':
      return { kind: 'max-tokens' }
    case 'max_turn_requests':
      return { kind: 'max-turn-requests' }
  }
}

function failedOutcome(failure: RuntimeFailure): TurnOutcome {
  return { kind: 'failed', failure }
}

/**
 * One live ACP session. `closeSupported` comes from the negotiated
 * `sessionCapabilities.close`; without it `close()` only releases locally.
 */
export class AcpSession implements AgentSessionPort {
  readonly externalSessionId: ExternalSessionId
  readonly projection = new SessionProjection()

  private readonly host: AcpSessionHost
  private readonly sink: SessionEventSink
  private readonly closeSupported: boolean
  private currentCapabilities: AgentCapabilities
  private currentConfig: readonly ConfigOption[]
  private closed = false
  private cancelSent = false
  private replaying = false
  /** Harness-owned child sessions announced on this root session (ADR-0016). */
  readonly children: ChildSessionRegistry
  private readonly toolChildren: ToolChildren

  constructor(init: {
    agentName?: string | undefined
    host: AcpSessionHost
    sessionId: string
    sink: SessionEventSink
    capabilities: AgentCapabilities
    configOptions: readonly ConfigOption[]
    closeSupported: boolean
    modes?: SessionModeState | null
    configOptionList?: readonly SessionConfigOption[] | null
  }) {
    this.toolChildren = new ToolChildren(init.agentName)
    this.host = init.host
    this.externalSessionId = brandId<ExternalSessionId>(init.sessionId)
    this.sink = init.sink
    this.currentCapabilities = init.capabilities
    this.currentConfig = init.configOptions
    this.closeSupported = init.closeSupported
    this.projection.setConfigOptions(init.configOptionList)
    this.projection.setModes(init.modes)
    this.children = new ChildSessionRegistry(init.sessionId, {
      registerChild: (childId) => this.host.claimChildSession(childId, this),
      warn: (message, details) => this.host.warn(message, details),
    })
  }

  get capabilities(): AgentCapabilities {
    return this.currentCapabilities
  }

  get configOptions(): readonly ConfigOption[] {
    return this.currentConfig
  }

  get isClosed(): boolean {
    return this.closed || this.host.isClosed
  }

  /**
   * Apply a session response that arrived after registration (the `load`
   * path resolves late): refresh modes/config state and capabilities.
   */
  applySessionResponse(init: {
    modes?: SessionModeState | null
    configOptionList?: readonly SessionConfigOption[] | null
    capabilities: AgentCapabilities
    configOptionsList: readonly ConfigOption[]
  }): void {
    this.projection.setModes(init.modes ?? null)
    this.projection.setConfigOptions(init.configOptionList ?? null)
    this.currentCapabilities = init.capabilities
    this.currentConfig = init.configOptionsList
  }

  /** Release local resources without touching the native session. */
  markReleased(): void {
    this.closed = true
    this.children.clear()
    this.host.releaseChildSessions?.(this)
    this.projection.reset()
  }

  /** Whether updates should be emitted with `replay: true` (session/load). */
  get awaitingReplay(): boolean {
    return this.replaying
  }

  setReplaying(value: boolean): void {
    this.replaying = value
  }

  /** Route one `session/update` notification for this session. */
  emitUpdate(update: SessionUpdate): void {
    if (this.closed) return
    if (update.sessionUpdate === 'subagent_update') {
      // An accepted live announcement is the only evidence child sessions
      // exist — the protocol negotiates no agent capability for them, and
      // replayed or dropped announcements prove nothing (ADR-0016).
      const event = this.children.applySubagentUpdate(update, undefined, this.replaying)
      if (event !== undefined && !this.replaying) {
        this.currentCapabilities = {
          ...this.currentCapabilities,
          session: { ...this.currentCapabilities.session, childSessions: SUPPORTED },
        }
      }
      if (event !== undefined) this.sink.emit(event, this.replaying ? { replay: true } : undefined)
      return
    }
    for (const event of projectSessionUpdate(update, this.projection)) {
      // Usage is claimed only after real usage was observed — replays on the
      // load path are history, not evidence the live session reports usage.
      if (event.type === 'usage.reported' && !this.replaying) {
        this.currentCapabilities = { ...this.currentCapabilities, usageReporting: SUPPORTED }
      }
      const flags = this.replaying ? { replay: true as const } : undefined
      this.sink.emit(event, flags)
      if (event.type === 'tool.observed') {
        for (const child of this.toolChildren.project(event, this.replaying, this.children.hasChildren)) {
          this.sink.emit(child, flags)
        }
      }
    }
  }

  /**
   * Route one `session/update` notification that arrived on a child of this
   * root session (ADR-0016). Nested `subagent_update` announcements are
   * applied with the child as enclosing parent; everything else projects
   * through the child's own projection, wrapped as `child-session.event`.
   */
  emitChildUpdate(childId: string, update: SessionUpdate): void {
    if (this.closed) return
    const replay = this.replaying ? { replay: true as const } : undefined
    if (update.sessionUpdate === 'subagent_update') {
      const event = this.children.applySubagentUpdate(update, childId, this.replaying)
      if (event !== undefined && !this.replaying) {
        this.currentCapabilities = {
          ...this.currentCapabilities,
          session: { ...this.currentCapabilities.session, childSessions: SUPPORTED },
        }
      }
      if (event !== undefined) this.sink.emit(event, replay)
      return
    }
    const entry = this.children.get(childId)
    if (entry === undefined) {
      // Announce-before-use is a protocol MUST; violations drop with a warning.
      this.host.warn('acp session/update for unannounced child dropped', {
        childId,
        sessionUpdate: update.sessionUpdate,
      })
      return
    }
    for (const event of projectChildUpdate(entry, update)) {
      this.sink.emit(event, replay)
    }
  }

  /** Whether this root session owns the given child id. */
  ownsChild(childId: string): boolean {
    return this.children.get(childId) !== undefined
  }

  /**
   * Cancel one child session's foreground work: `session/cancel` carrying
   * the child id — the only client-initiated method ever sent with it.
   */
  async cancelChildSession(childId: ExternalSessionId): Promise<void> {
    if (this.closed || this.host.isClosed) {
      throw new RuntimeError('INVALID_STATE', 'session is closed')
    }
    // Cancel is only ever as advertised: replayed history never confers it,
    // and a child without the cancel capability object is not cancellable.
    if (this.replaying || this.children.get(String(childId))?.cancellable !== true) {
      throw new RuntimeError('UNSUPPORTED', 'child cancellation not advertised')
    }
    await this.host.notify(methods.agent.session.cancel, { sessionId: childId as string })
  }

  /** Ask the host to answer one `session/request_permission`. */
  async requestPermission(
    request: Parameters<SessionEventSink['requestPermission']>[0],
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<SessionEventSink['requestPermission']>>> {
    return this.sink.requestPermission(request, signal)
  }

  /** Run one prompt turn; resolves with the outcome, never throws. */
  async prompt(turn: NativeTurn): Promise<TurnOutcome> {
    if (this.closed || this.host.isClosed) {
      return failedOutcome({ code: 'INVALID_STATE', message: 'session is closed' })
    }
    let blocks: ReturnType<typeof toPromptBlocks>
    try {
      blocks = toPromptBlocks(turn.items)
    } catch (error) {
      return failedOutcome(toAcpFailure(error, { operation: 'session/prompt' }))
    }

    const params: PromptRequest = {
      sessionId: this.externalSessionId as string,
      prompt: blocks,
    }
    this.projection.turnId = turn.turnId
    this.cancelSent = false

    const onAbort = (): void => {
      if (this.cancelSent) return
      this.cancelSent = true
      const notification: CancelNotification = { sessionId: this.externalSessionId as string }
      void this.host.notify(methods.agent.session.cancel, notification).catch(() => {})
    }
    if (turn.signal.aborted) onAbort()
    else turn.signal.addEventListener('abort', onAbort, { once: true })

    try {
      const response = await this.host.request<PromptResponse>(
        methods.agent.session.prompt,
        params,
        'session/prompt',
      )
      return stopReasonOutcome(response.stopReason)
    } catch (error) {
      // A cancel that ends in a torn-down connection reports 'cancelled',
      // not 'failed': the turn ended because the user asked for it.
      if (turn.signal.aborted && this.host.isClosed) {
        return { kind: 'cancelled' }
      }
      return failedOutcome(toAcpFailure(error, { operation: 'session/prompt' }))
    } finally {
      turn.signal.removeEventListener('abort', onAbort)
      this.projection.turnId = undefined
    }
  }

  /** Set one runtime-owned config option. */
  async setConfigOption(
    optionId: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<readonly ConfigOption[]> {
    if (this.closed || this.host.isClosed) {
      throw new RuntimeError('INVALID_STATE', 'session is closed')
    }
    if (optionId === ACP_MODE_OPTION_ID) {
      if (this.projection.modes === null) {
        throw unsupported('session.setConfigOption', 'this session has no modes')
      }
      const params: SetSessionModeRequest = {
        sessionId: this.externalSessionId as string,
        modeId: value,
      }
      await this.host.request(methods.agent.session.setMode, params, 'session/set_mode', signal)
      this.projection.applyModeUpdate(value)
      this.currentConfig = this.projection.currentConfigOptions()
      return this.currentConfig
    }

    const known = this.currentConfig.find((option) => option.id === optionId)
    if (known === undefined) {
      throw new RuntimeError('NOT_FOUND', `unknown config option: ${optionId}`)
    }
    const isBoolean =
      known.values.length === 2 &&
      known.values.every((entry) => entry.value === 'true' || entry.value === 'false')
    const params: SetSessionConfigOptionRequest = isBoolean
      ? {
          sessionId: this.externalSessionId as string,
          configId: optionId,
          type: 'boolean',
          value: value === 'true',
        }
      : {
          sessionId: this.externalSessionId as string,
          configId: optionId,
          value,
        }
    const response = await this.host.request<SetSessionConfigOptionResponse>(
      methods.agent.session.setConfigOption,
      params,
      'session/set_config_option',
      signal,
    )
    this.projection.setConfigOptions(response.configOptions)
    this.currentConfig = this.projection.currentConfigOptions()
    return this.currentConfig
  }

  /** Close the native session when the agent supports it; idempotent. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.children.clear()
    this.host.releaseChildSessions?.(this)
    this.projection.reset()
    if (this.closeSupported && !this.host.isClosed) {
      try {
        await this.host.request(
          methods.agent.session.close,
          { sessionId: this.externalSessionId as string },
          'session/close',
        )
      } catch (error) {
        const failure = toAcpFailure(error, { operation: 'session/close' })
        // -32002 means the session is already gone — that IS closed.
        if (failure.code !== 'NOT_FOUND') {
          this.host.reportCloseFailure?.(failure)
        }
      }
    }
  }
}
