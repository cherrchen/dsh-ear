/**
 * ACP runtime connection: one `RuntimeConnection` per spawned harness
 * process. Owns the SDK `ClientConnection`, negotiated capabilities, the
 * session registry, agent→client request routing (`session/update`,
 * `session/request_permission`, opted-in `fs/*` and `terminal/*`) and
 * orderly shutdown.
 *
 * @module @dsh-ear/adapter-acp/session/connection
 */

import { methods, RequestError } from '@agentclientprotocol/sdk'
import type {
  ClientConnection,
  ClientContext,
  LoadSessionResponse,
  NewSessionResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionResponse,
  SessionConfigOption,
  SessionModeState,
  SessionNotification,
  SessionUpdate,
} from '@agentclientprotocol/sdk'
import type {
  AgentCapabilities,
  ConfigOption,
  ExternalSessionId,
  ResumeStrategy,
  RuntimeFailure,
  SessionInstructions,
} from '@dsh-ear/contracts'
import { RuntimeError, brandId } from '@dsh-ear/contracts'
import type {
  AgentSessionPort,
  CreateNativeSessionRequest,
  HostServices,
  ResumeNativeSessionRequest,
  RuntimeConnection,
  SessionEventSink,
} from '@dsh-ear/core'
import type { AcpProcess, AcpProcessExit } from '../transport/acp-process.ts'
import { toAcpError } from '../protocol/errors.ts'
import type { ErrorContext } from '../protocol/errors.ts'
import { toMcpServers } from '../protocol/mcp-servers.ts'
import { refineSessionCapabilities } from '../protocol/capabilities.ts'
import { hasSessionConfiguration, sessionConfigOptions } from '../projection/config-options.ts'
import type { AcpFlavor } from '../flavors/index.ts'
import { AcpSession } from './acp-session.ts'
import type { AcpSessionHost } from './acp-session.ts'

/** Auth methods as advertised at initialize (ids/names only). */
export interface AdvertisedAuthMethod {
  readonly id: string
  readonly name: string
}

const PERMISSION_KIND_MAP: Record<string, 'allow-once' | 'allow-always' | 'reject-once' | 'reject-always'> = {
  allow_once: 'allow-once',
  allow_always: 'allow-always',
  reject_once: 'reject-once',
  reject_always: 'reject-always',
}

/**
 * How long a transport-level request failure waits for the process `exit`
 * event before falling back to the generic disconnect classification. The
 * exit normally lands within milliseconds of the stream closing; the cap
 * only matters for an agent that closes ACP while staying alive.
 */
const EXIT_FAILURE_GRACE_MS = 250

/**
 * The `systemPrompt` request field for negotiated instructions: always
 * `append` mode with a single text block — never `override`, never a fallback
 * when the capability is absent (the core refuses earlier).
 */
function systemPromptParam(
  instructions: SessionInstructions | undefined,
  clear = false,
): {
  systemPrompt?: { mode: 'append'; content: [{ type: 'text'; text: string }] }
} {
  // ACP permits retaining the stored prompt on omission or null. An explicit
  // empty append still requires one text block, never an empty content array.
  if (instructions === undefined && !clear) return {}
  return { systemPrompt: { mode: 'append', content: [{ type: 'text', text: instructions?.text ?? '' }] } }
}

/**
 * Bound on `session/update` notifications buffered while a
 * `session/new`/`session/resume` request is in flight and the agent's
 * sessionId is not yet known (some agents, e.g. Devin, emit updates before
 * answering `session/new`).
 */
const MAX_PENDING_UPDATES = 256

function exitFailure(exit: AcpProcessExit, stderrTail: string): RuntimeFailure {
  return exit.spawnError !== undefined
    ? {
        code: 'RUNTIME_START_FAILED',
        message: `harness process could not start: ${exit.spawnError.message}`,
        details: { spawnError: exit.spawnError.message },
      }
    : {
        code: 'RUNTIME_EXITED',
        message: `harness process exited (code ${exit.code ?? 'null'}, signal ${exit.signal ?? 'null'})`,
        details: {
          exitCode: exit.code,
          signal: exit.signal,
          stderr: stderrTail,
        },
      }
}

function toPermissionRequest(
  params: RequestPermissionRequest,
  session: AcpSession,
  childId: string | undefined,
): Parameters<SessionEventSink['requestPermission']>[0] {
  // The permission's toolCall is a ToolCallUpdate; merging it yields the
  // current ObservedToolCall snapshot for the request. Child sessions merge
  // through their own projection, never the root's (ADR-0016).
  const projector =
    childId === undefined ? session.projection.toolCalls : session.children.get(childId)?.projection.toolCalls
  const observed = (projector ?? session.projection.toolCalls).applyUpdate(params.toolCall)
  return {
    ...(session.projection.turnId === undefined || childId !== undefined
      ? {}
      : { turnId: session.projection.turnId }),
    ...(childId === undefined ? {} : { childSessionId: brandId<ExternalSessionId>(childId) }),
    toolCall: observed,
    options: params.options.map((option) => ({
      optionId: option.optionId,
      name: option.name,
      kind: PERMISSION_KIND_MAP[option.kind] ?? 'allow-once',
    })),
  }
}

/**
 * The live side of one ACP connection. Constructed by the runtime after a
 * successful `initialize`; not exported from the package index.
 */
export class AcpConnection implements RuntimeConnection, AcpSessionHost {
  readonly capabilities: AgentCapabilities
  readonly resumeStrategy: ResumeStrategy

  private readonly agentName: string | undefined
  private readonly conn: ClientConnection
  private readonly ctx: ClientContext
  private readonly proc: AcpProcess
  private readonly host: HostServices
  private readonly flavor: AcpFlavor | undefined
  private readonly shutdownGraceMs: number
  private readonly sessions = new Map<string, AcpSession>()
  /** Child session id → owning root session (ADR-0016 routing). */
  private readonly childOwners = new Map<string, AcpSession>()
  private readonly pendingUpdates: { sessionId: string; update: SessionUpdate }[] = []
  private inFlightCreates = 0
  private readonly closedListeners = new Set<(failure: RuntimeFailure | undefined) => void>()
  private closePromise: Promise<void> | undefined
  private selfClosed = false
  private exitedNotified = false

  constructor(init: {
    agentName?: string | undefined
    conn: ClientConnection
    proc: AcpProcess
    host: HostServices
    flavor: AcpFlavor | undefined
    capabilities: AgentCapabilities
    resumeStrategy: ResumeStrategy
    authMethods: readonly AdvertisedAuthMethod[]
    shutdownGraceMs: number
  }) {
    this.agentName = init.agentName
    this.conn = init.conn
    this.ctx = init.conn.agent
    this.proc = init.proc
    this.host = init.host
    this.flavor = init.flavor
    this.capabilities = init.capabilities
    this.resumeStrategy = init.resumeStrategy
    this.authMethods = init.authMethods
    this.shutdownGraceMs = init.shutdownGraceMs

    this.exitedFailure = init.proc.exited.then((exit) => exitFailure(exit, this.proc.stderrTail()))
    // Unexpected process exit → notify core once.
    void this.exitedFailure.then((failure) => {
      if (this.selfClosed || this.exitedNotified) return
      this.exitedNotified = true
      this.notifyClosed(failure)
    })
  }

  private readonly authMethods: readonly AdvertisedAuthMethod[]
  /** Resolves with the process-exit failure once the harness is gone. */
  readonly exitedFailure: Promise<RuntimeFailure>
  isClosed = false

  async request<T>(method: string, params: unknown, operation: string, signal?: AbortSignal): Promise<T> {
    const context: ErrorContext = { operation, authMethods: this.authMethods }
    try {
      return (await this.ctx.request(
        method,
        params,
        signal === undefined
          ? undefined
          : {
              cancellationSignal: signal,
              stopWaitingOnCancel: true,
            },
      )) as T
    } catch (error) {
      throw await this.mapRequestError(error, context)
    }
  }

  /**
   * Classify a failed request. Transport-level errors (plain `Error`, no RPC
   * code — e.g. the SDK's "connection closed") usually mean the harness
   * died; prefer the process-exit failure when it is already known or lands
   * within {@link EXIT_FAILURE_GRACE_MS} over the generic disconnect.
   */
  private async mapRequestError(error: unknown, context: ErrorContext): Promise<RuntimeError> {
    if (!(error instanceof RequestError)) {
      const exit = await Promise.race([
        this.exitedFailure,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), EXIT_FAILURE_GRACE_MS)),
      ])
      if (exit !== undefined) {
        return new RuntimeError(exit.code, exit.message, {
          ...(exit.details === undefined ? {} : { details: exit.details }),
          cause: error,
        })
      }
    }
    return this.mapError(error, context)
  }

  async notify(method: string, params: unknown): Promise<void> {
    try {
      await this.ctx.notify(method, params)
    } catch (error) {
      this.host.logger.warn('acp notification failed', {
        method,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  reportCloseFailure(failure: RuntimeFailure): void {
    this.host.logger.warn('acp session/close failed', { failure })
  }

  claimChildSession(childId: string, owner: object): boolean {
    if (this.sessions.has(childId)) return false
    const existing = this.childOwners.get(childId)
    if (existing !== undefined && existing !== owner) return false
    this.childOwners.set(childId, owner as AcpSession)
    return true
  }

  releaseChildSessions(owner: object): void {
    for (const [childId, entry] of [...this.childOwners]) {
      if (entry === owner) this.childOwners.delete(childId)
    }
  }

  warn(message: string, details: Record<string, unknown>): void {
    this.host.logger.warn(message, details)
  }

  private mapError(error: unknown, context: ErrorContext): RuntimeError {
    const mapped = this.flavor?.mapError?.(error, context)
    if (mapped !== undefined) {
      return new RuntimeError(mapped.code, mapped.message, {
        ...(mapped.details === undefined ? {} : { details: mapped.details }),
        cause: error,
      })
    }
    return toAcpError(error, context)
  }

  // -- Agent→client routing ----------------------------------------------

  /** Route one `session/update` notification. */
  handleSessionNotification(params: SessionNotification): void {
    const session = this.sessions.get(params.sessionId)
    if (session !== undefined) {
      session.emitUpdate(params.update)
      return
    }
    // Child-session traffic routes to the owning root session (ADR-0016).
    const owner = this.childOwners.get(params.sessionId)
    if (owner !== undefined) {
      owner.emitChildUpdate(params.sessionId, params.update)
      return
    }
    // The agent may emit updates before answering session/new|resume; the
    // sessionId only becomes known when the response lands. Buffer them
    // (bounded) while a create/attach is in flight and flush on register.
    if (this.inFlightCreates > 0 && this.bufferUpdate(params.sessionId, params.update)) {
      return
    }
    this.host.logger.warn('acp session/update for unknown session dropped', {
      sessionId: params.sessionId,
    })
  }

  private bufferUpdate(sessionId: string, update: SessionUpdate): boolean {
    if (this.pendingUpdates.length >= MAX_PENDING_UPDATES) return false
    this.pendingUpdates.push({ sessionId, update })
    return true
  }

  private flushPendingUpdates(sessionId: string, session: AcpSession): void {
    const rest: { sessionId: string; update: SessionUpdate }[] = []
    for (const entry of this.pendingUpdates) {
      if (entry.sessionId === sessionId) session.emitUpdate(entry.update)
      else if (this.childOwners.get(entry.sessionId) === session) {
        session.emitChildUpdate(entry.sessionId, entry.update)
      } else rest.push(entry)
    }
    this.pendingUpdates.length = 0
    this.pendingUpdates.push(...rest)
  }

  /**
   * Track an in-flight session create/attach so early `session/update`
   * notifications can be buffered; unclaimed leftovers are dropped once the
   * last in-flight request settles.
   */
  private async withPendingSessionTracking<T>(operation: () => Promise<T>): Promise<T> {
    this.inFlightCreates += 1
    try {
      return await operation()
    } finally {
      this.inFlightCreates -= 1
      if (this.inFlightCreates === 0 && this.pendingUpdates.length > 0) {
        this.host.logger.warn('acp session/update for unclaimed sessions dropped', {
          count: this.pendingUpdates.length,
          sessionIds: [...new Set(this.pendingUpdates.map((entry) => entry.sessionId))],
        })
        this.pendingUpdates.length = 0
      }
    }
  }

  /** Route one `session/request_permission` request. */
  async handlePermissionRequest(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    let session = this.sessions.get(params.sessionId)
    let childId: string | undefined
    if (session === undefined) {
      const owner = this.childOwners.get(params.sessionId)
      if (owner !== undefined) {
        session = owner
        childId = params.sessionId
      }
    }
    if (session === undefined) {
      this.host.logger.warn('acp permission request for unknown session cancelled', {
        sessionId: params.sessionId,
      })
      return { outcome: { outcome: 'cancelled' } }
    }
    const request = toPermissionRequest(params, session, childId)
    const outcome = await session.requestPermission(request, signal)
    return outcome.kind === 'selected'
      ? { outcome: { outcome: 'selected', optionId: outcome.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  // -- RuntimeConnection ---------------------------------------------------

  async createSession(request: CreateNativeSessionRequest): Promise<AgentSessionPort> {
    this.assertOpen()
    return this.withPendingSessionTracking(async () => {
      const mcpServers = toMcpServers(request.toolEndpoints)
      const response = await this.request<NewSessionResponse>(
        methods.agent.session.new,
        { cwd: request.cwd, mcpServers, ...systemPromptParam(request.instructions) },
        'session/new',
        request.signal,
      )

      return this.registerSession(response.sessionId, request.sink, {
        modes: response.modes ?? null,
        configOptionList: response.configOptions ?? null,
      })
    })
  }

  async resumeSession(request: ResumeNativeSessionRequest): Promise<AgentSessionPort> {
    this.assertOpen()
    const sessionId = request.externalSessionId as string
    const mcpServers = toMcpServers(request.toolEndpoints)

    return this.withPendingSessionTracking(async () => {
      if (request.strategy === 'resume') {
        const response = await this.request<ResumeSessionResponse>(
          methods.agent.session.resume,
          {
            sessionId,
            cwd: request.cwd,
            // Omission may keep the harness's previous servers after revocation.
            mcpServers,
            ...systemPromptParam(request.instructions, request.clearInstructions),
          },
          'session/resume',
          request.signal,
        )
        return this.registerSession(sessionId, request.sink, {
          modes: response.modes ?? null,
          configOptionList: response.configOptions ?? null,
        })
      }

      // strategy === 'load': updates arriving before the response resolve are
      // the harness replaying its own history. The session is registered
      // up-front so they flow straight through with replay: true.
      const session = this.registerSession(sessionId, request.sink, {
        modes: null,
        configOptionList: null,
        pendingLoad: true,
      })
      try {
        const response = await this.request<LoadSessionResponse | undefined>(
          methods.agent.session.load,
          {
            sessionId,
            cwd: request.cwd,
            mcpServers,
            ...systemPromptParam(request.instructions, request.clearInstructions),
          },
          'session/load',
          request.signal,
        )
        const negotiated = this.negotiatedFor(response ?? {})
        session.applySessionResponse({
          modes: response?.modes ?? null,
          configOptionList: response?.configOptions ?? null,
          capabilities: negotiated.capabilities,
          configOptionsList: negotiated.configOptions,
        })
        return session
      } catch (error) {
        session.markReleased()
        this.sessions.delete(sessionId)
        throw error
      } finally {
        session.setReplaying(false)
      }
    })
  }

  private registerSession(
    sessionId: string,
    sink: SessionEventSink,
    init: {
      modes?: SessionModeState | null
      configOptionList?: readonly SessionConfigOption[] | null
      pendingLoad?: boolean
    },
  ): AcpSession {
    const negotiated = this.negotiatedFor({
      modes: init.modes ?? null,
      configOptions: init.configOptionList ?? null,
    })
    const session = new AcpSession({
      agentName: this.agentName,
      host: this,
      sessionId,
      sink,
      capabilities: negotiated.capabilities,
      configOptions: negotiated.configOptions,
      closeSupported: this.capabilities.session.close.supported,
      modes: init.modes ?? null,
      configOptionList: init.configOptionList ?? null,
    })
    if (init.pendingLoad === true) session.setReplaying(true)
    this.sessions.set(sessionId, session)
    this.flushPendingUpdates(sessionId, session)
    return session
  }

  /** Per-session capability + config-option refinement for one session response. */
  private negotiatedFor(response: {
    modes?: SessionModeState | null
    configOptions?: readonly SessionConfigOption[] | null
  }): { capabilities: AgentCapabilities; configOptions: readonly ConfigOption[] } {
    const hasConfiguration = hasSessionConfiguration(response.configOptions, response.modes)
    return {
      capabilities: refineSessionCapabilities(this.capabilities, { hasConfiguration }),
      configOptions: sessionConfigOptions(response.configOptions, response.modes),
    }
  }

  onClosed(listener: (failure: RuntimeFailure | undefined) => void): () => void {
    this.closedListeners.add(listener)
    return () => this.closedListeners.delete(listener)
  }

  async close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.selfClosed = true
    this.closePromise = (async () => {
      this.isClosed = true
      // Release local session handles first; native sessions are NOT closed
      // (detach semantics — only explicit AgentSessionPort.close() does that).
      for (const session of this.sessions.values()) {
        session.markReleased()
      }
      this.sessions.clear()
      this.childOwners.clear()
      try {
        this.conn.close()
      } catch {
        // already closed
      }
      await this.proc.close(this.shutdownGraceMs)
    })()
    return this.closePromise
  }

  private notifyClosed(failure: RuntimeFailure | undefined): void {
    this.isClosed = true
    for (const listener of [...this.closedListeners]) {
      try {
        listener(failure)
      } catch {
        // subscriber isolation
      }
    }
    this.closedListeners.clear()
  }

  private assertOpen(): void {
    if (this.isClosed) {
      throw new RuntimeError('INVALID_STATE', 'acp connection is closed')
    }
  }
}
