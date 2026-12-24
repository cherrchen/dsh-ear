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

/** What the session needs from its owning connection. */
export interface AcpSessionHost {
  /** Send an agent-side request; rejects with a classified RuntimeError. */
  request<T>(method: string, params: unknown, operation: string): Promise<T>
  /** Send an agent-side notification (fire-and-forget safe). */
  notify(method: string, params: unknown): Promise<void>
  /** Whether the owning connection already closed. */
  readonly isClosed: boolean
  /** Log a non-fatal session/close failure. */
  reportCloseFailure?(failure: RuntimeFailure): void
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

  constructor(init: {
    host: AcpSessionHost
    sessionId: string
    sink: SessionEventSink
    capabilities: AgentCapabilities
    configOptions: readonly ConfigOption[]
    closeSupported: boolean
    modes?: SessionModeState | null
    configOptionList?: readonly SessionConfigOption[] | null
  }) {
    this.host = init.host
    this.externalSessionId = brandId<ExternalSessionId>(init.sessionId)
    this.sink = init.sink
    this.currentCapabilities = init.capabilities
    this.currentConfig = init.configOptions
    this.closeSupported = init.closeSupported
    this.projection.setConfigOptions(init.configOptionList)
    this.projection.setModes(init.modes)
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
    for (const event of projectSessionUpdate(update, this.projection)) {
      // Usage is claimed only after real usage was observed — replays on the
      // load path are history, not evidence the live session reports usage.
      if (event.type === 'usage.reported' && !this.replaying) {
        this.currentCapabilities = { ...this.currentCapabilities, usageReporting: SUPPORTED }
      }
      this.sink.emit(event, this.replaying ? { replay: true } : undefined)
    }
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
  async setConfigOption(optionId: string, value: string): Promise<readonly ConfigOption[]> {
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
      await this.host.request(methods.agent.session.setMode, params, 'session/set_mode')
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
    )
    this.projection.setConfigOptions(response.configOptions)
    this.currentConfig = this.projection.currentConfigOptions()
    return this.currentConfig
  }

  /** Close the native session when the agent supports it; idempotent. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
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
