/**
 * RuntimeSession: one live handle on one runtime session — the state machine,
 * FIFO input queue, serial turn loop, permission mediation, event fan-out and
 * tool-endpoint lifecycle described in `docs/architecture/session-lifecycle.md`.
 *
 * One {@link RuntimeConnection} backs one session at a time (decision recorded
 * in the spec): isolation and crash containment over connection pooling.
 *
 * @module @dsh-ear/core/application/runtime-session
 */

import { RuntimeError, brandId, toRuntimeFailure, unsupported } from '@dsh-ear/contracts'
import type {
  AgentCapabilities,
  AgentDefinition,
  ConfigOption,
  CreateSessionRequest,
  DeliveryMode,
  ExecutionBoundary,
  ExternalSessionId,
  InputContent,
  InputId,
  InputItem,
  PermissionOutcome,
  PermissionRequest,
  PermissionRequestId,
  RuntimeBinding,
  RuntimeEvent,
  RuntimeEventEnvelope,
  RuntimeEventListener,
  RuntimeFailure,
  RuntimeSessionHandle,
  RuntimeSessionId,
  RuntimeSessionSnapshot,
  SessionInstructions,
  SessionState,
  SubmitReceipt,
  TurnId,
  TurnOutcome,
} from '@dsh-ear/contracts'
import {
  canSubmitIn,
  isAttachedState,
  isTerminalState,
  nextBinding,
  toolExposureBlocker,
  unsupportedContentReason,
} from '../domain/index.ts'
import type { BindingPatch } from '../domain/bindings.ts'
import type {
  AgentRuntimePort,
  AgentSessionPort,
  RuntimeConnection,
  SessionEventSink,
} from '../ports/agent-runtime.ts'
import type { HostServices } from '../ports/host-capability.ts'
import type { BindingStore } from '../ports/persistence.ts'
import type { ToolEndpoint, ToolExposureHandle, ToolExposurePort } from '../ports/tool-exposure.ts'
import type { AgentRegistry } from './agent-registry.ts'
import type { RuntimeRegistry } from './runtime-registry.ts'
import type {
  EndpointContent,
  SessionEndpointRecord,
  SessionToolContext,
  ToolAuthority,
} from './tool-authority.ts'

/** Everything a session needs from the composition root. */
export interface RuntimeSessionDeps {
  readonly host: HostServices
  readonly bindings: BindingStore
  readonly agents: AgentRegistry
  readonly runtimes: RuntimeRegistry
  readonly toolAuthority: ToolAuthority
  readonly toolExposure?: ToolExposurePort
  readonly cancelGraceMs: number
  /** Stop new connections and input while existing handles are still needed for cleanup. */
  readonly serviceStopping: () => boolean
  readonly serviceDisposed: () => boolean
}

interface ActiveTurn {
  readonly turnId: TurnId
  readonly item: InputItem
  readonly abort: AbortController
  settled: boolean
  cancelRequested: boolean
  readonly settledPromise: Promise<void>
  readonly resolveSettled: () => void
  /** Single awaited cancellation (settle or grace-expired force close). */
  cancelPromise?: Promise<void>
}

interface PendingPermission {
  readonly id: PermissionRequestId
  readonly resolve: (outcome: PermissionOutcome) => void
  readonly signal: AbortSignal
  readonly onAbort: () => void
  /** ADR-0016: survives the parent turn's end; settles with its child instead. */
  readonly childSessionId?: string
}

interface EndpointPublish {
  readonly endpoints: readonly ToolEndpoint[]
  readonly handle?: ToolExposureHandle
  readonly content?: EndpointContent
}

export interface RuntimeSessionInit {
  readonly id: RuntimeSessionId
  readonly binding: RuntimeBinding
  readonly definition: AgentDefinition
  readonly runtime: AgentRuntimePort
  /** `create` sessions attach through `createSession`; `resume` through `resumeSession`. */
  readonly mode: 'create' | 'resume'
  /**
   * Instructions negotiated for this session, already validated by the
   * service. Retained privately; re-sent verbatim on every re-attachment.
   */
  readonly instructions?: SessionInstructions
  readonly deps: RuntimeSessionDeps
}

export class RuntimeSession implements RuntimeSessionHandle, SessionToolContext {
  readonly id: RuntimeSessionId

  private readonly deps: RuntimeSessionDeps
  private readonly definition: AgentDefinition
  private readonly runtime: AgentRuntimePort

  private sessionState: SessionState
  private binding: RuntimeBinding
  private bindingPersisted: boolean
  private failure: RuntimeFailure | undefined
  private connection: RuntimeConnection | undefined
  private unsubscribeClosed: (() => void) | undefined
  private nativeSession: AgentSessionPort | undefined
  private advertisedConfigOptions: readonly ConfigOption[] = []
  private endpointHandle: ToolExposureHandle | undefined
  private endpointRec: SessionEndpointRecord | undefined
  private readonly queue: InputItem[] = []
  private activeTurn: ActiveTurn | undefined
  private readonly subscribers = new Set<RuntimeEventListener>()
  private readonly pendingPermissions = new Map<PermissionRequestId, PendingPermission>()
  /** Harness-owned children observed on this session (keyed by external id). */
  private readonly children = new Map<string, { cancellable: boolean }>()
  private readonly idleWaiters: (() => void)[] = []
  private seq = 0
  private attachPromise: Promise<void> | undefined
  private execution: ExecutionBoundary = 'idle'
  private readonly instructions: SessionInstructions | undefined
  private pristine: boolean
  private refreshing = false
  private draining = false
  private detaching = false
  /**
   * How many times the session was detached by an external settle (crash,
   * `detach()`, force-close). `kickPendingSeq` compares against it to tell a
   * kick swallowed *before* the settle (stale — the queued input waits for
   * the next `submit`) from one issued *after* (live demand — replayed).
   */
  private externalSettles = 0
  /** `externalSettles` at the moment a kick was swallowed, or -1 when none. */
  private kickPendingSeq = -1
  // Transport loss and cancellation settle immediately outside lifecycleTail.
  // Keep their resource cleanup joinable even after connection fields are cleared.
  private cleanup: Promise<void> | undefined
  private lifecycleTail: Promise<unknown> = Promise.resolve()

  constructor(init: RuntimeSessionInit) {
    this.id = init.id
    this.deps = init.deps
    this.definition = init.definition
    this.runtime = init.runtime
    this.pristine = init.mode === 'create'
    this.binding = init.binding
    this.instructions = init.instructions
    this.bindingPersisted = init.mode === 'resume'
    this.sessionState = init.mode === 'create' ? 'starting' : 'detached'
    this.emitEvent({ type: 'session.state', state: this.sessionState })
  }

  // ------------------------------------------------------------------
  // RuntimeSessionHandle — observation
  // ------------------------------------------------------------------

  snapshot(): RuntimeSessionSnapshot {
    this.assertServiceAlive()
    return {
      binding: { ...this.binding },
      state: this.sessionState,
      canRefreshBlankSession: this.canRefreshBlankSession(),
      ...(this.nativeSession !== undefined ? { capabilities: this.nativeSession.capabilities } : {}),
      ...(this.activeTurn !== undefined ? { activeTurnId: this.activeTurn.turnId } : {}),
      execution: this.execution,
      queued: this.queue.map((item) => ({ id: item.id, content: [...item.content] })),
      ...(this.failure !== undefined ? { failure: { ...this.failure } } : {}),
    }
  }

  capabilities(): AgentCapabilities | undefined {
    this.assertServiceAlive()
    return this.nativeSession?.capabilities
  }

  configOptions(): readonly ConfigOption[] {
    this.assertServiceAlive()
    return [...this.advertisedConfigOptions]
  }

  subscribe(listener: RuntimeEventListener): () => void {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }

  whenIdle(): Promise<void> {
    this.assertServiceAlive()
    if (this.queue.length === 0 && this.activeTurn === undefined) return Promise.resolve()
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve)
    })
  }

  // ------------------------------------------------------------------
  // RuntimeSessionHandle — input
  // ------------------------------------------------------------------

  async submit(
    content: readonly InputContent[],
    options?: { mode?: DeliveryMode; inputId?: InputId },
  ): Promise<SubmitReceipt> {
    this.assertAcceptingWork()
    this.assertUsable()
    const mode = options?.mode ?? 'queue'
    const inputId = options?.inputId ?? brandId<InputId>(this.deps.host.ids.mint('input'))

    if (mode === 'steer' && this.isTurnRunning()) {
      const native = this.nativeSession
      const capabilities = native?.capabilities
      const steering = capabilities?.session.steering
      if (
        native === undefined ||
        capabilities === undefined ||
        native.steer === undefined ||
        steering === undefined ||
        !steering.supported
      ) {
        const reason = steering?.supported === false ? steering.reason : 'steering was not negotiated'
        throw unsupported('session.steer', reason)
      }
      const bad = unsupportedContentReason(capabilities, content)
      if (bad !== undefined) throw unsupported('input.content', bad)
      await native.steer(this.activeTurn!.turnId, { id: inputId, content: [...content] })
      return { inputId, disposition: 'steered' }
    }

    if (isAttachedState(this.sessionState)) {
      const capabilities = this.nativeSession?.capabilities
      const bad = capabilities === undefined ? undefined : unsupportedContentReason(capabilities, content)
      if (bad !== undefined) throw unsupported('input.content', bad)
    }

    const item = { id: inputId, content: [...content] }
    if (this.refreshing) throw this.invalidState('blank session is being refreshed')
    this.pristine = false
    this.queue.push(item)
    this.kick()
    // Let an in-flight drain finalize (its `finally` may restart for this
    // item) before deciding whether this input started a turn.
    await Promise.resolve()
    const turn = this.activeTurn
    if (this.sessionState === 'running' && turn !== undefined && !turn.settled && turn.item === item) {
      return { inputId, disposition: 'started', turnId: turn.turnId }
    }
    return { inputId, disposition: 'queued' }
  }

  withdraw(inputId: InputId): boolean {
    this.assertUsable()
    const index = this.queue.findIndex((item) => item.id === inputId)
    if (index === -1) return false
    this.queue.splice(index, 1)
    this.checkIdle()
    return true
  }

  async cancel(options?: { clearQueue?: boolean }): Promise<void> {
    this.assertUsable()
    const turn = this.initiateCancel(options)
    if (turn === undefined) return
    await turn.cancelPromise
  }

  requestCancel(options?: { clearQueue?: boolean }): void {
    this.assertUsable()
    this.initiateCancel(options)
  }

  /**
   * Synchronous cancellation initiation shared by `cancel` (which awaits) and
   * `requestCancel` (which returns): drops queued inputs on request, marks the
   * turn, signals the adapter's abort, aborts in-flight contributed tool
   * executions and arms the single awaited cancellation promise (native
   * acknowledgement, or force-close after the grace).
   * @returns the turn being cancelled, or `undefined` when nothing is running.
   */
  private initiateCancel(options?: { clearQueue?: boolean }): ActiveTurn | undefined {
    if (options?.clearQueue === true) {
      this.queue.length = 0
      this.checkIdle()
    }
    const turn = this.activeTurn
    if (this.sessionState !== 'running' || turn === undefined || turn.settled) return undefined
    if (turn.cancelPromise !== undefined) return turn
    const cancelCapability = this.nativeSession?.capabilities.session.cancel
    if (cancelCapability === undefined || !cancelCapability.supported) {
      const reason = cancelCapability?.supported === false ? cancelCapability.reason : 'no attached session'
      throw unsupported('session.cancel', reason)
    }
    turn.cancelRequested = true
    this.execution = 'cancel-requested'
    // Swallow internally: `requestCancel` callers never await this promise, so
    // a force-close failure must not surface as an unhandled rejection.
    turn.cancelPromise = Promise.race([
      turn.settledPromise,
      this.delay(this.deps.cancelGraceMs).then(() => this.forceCloseForCancel(turn)),
    ]).then(
      () => undefined,
      () => undefined,
    )
    turn.abort.abort()
    this.deps.toolAuthority.abortExecutionsForSession(this.id)
    this.settleAllPermissions({ kind: 'cancelled' })
    return turn
  }

  async setConfigOption(
    optionId: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<readonly ConfigOption[]> {
    this.assertUsable()
    const native = this.nativeSession
    if (native === undefined || !isAttachedState(this.sessionState)) {
      throw this.invalidState(`session ${this.id} has no attached native session`)
    }
    if (this.refreshing) throw this.invalidState('blank session is being refreshed')
    const capability = native.capabilities.configuration
    if (capability.supported === false) {
      throw unsupported('session.setConfigOption', capability.reason)
    }
    signal?.throwIfAborted()
    const options = await native.setConfigOption(optionId, value, signal)
    if (this.nativeSession !== native || !isAttachedState(this.sessionState)) {
      throw this.invalidState('session detached while updating configuration')
    }
    this.advertisedConfigOptions = [...options]
    this.emitEvent({ type: 'config.updated', options: [...options] })
    return [...options]
  }

  respondToPermission(requestId: PermissionRequestId, outcome: PermissionOutcome): void {
    this.assertUsable()
    const pending = this.pendingPermissions.get(requestId)
    if (pending === undefined) {
      throw new RuntimeError('NOT_FOUND', `no pending permission request: ${requestId}`, {
        details: { requestId },
      })
    }
    this.settlePermission(requestId, pending.signal.aborted ? { kind: 'cancelled' } : outcome)
  }

  // ------------------------------------------------------------------
  // RuntimeSessionHandle — lifecycle
  // ------------------------------------------------------------------

  /** Attach now (used by eager `resumeSession`); resolves once `idle` or throws. */
  async attach(signal?: AbortSignal): Promise<void> {
    this.assertServiceAlive()
    signal?.throwIfAborted()
    await this.ensureAttached(signal)
  }

  private canRefreshBlankSession(): boolean {
    return this.pristine && this.sessionState === 'idle' && this.children.size === 0 && !this.refreshing
  }

  // A zero-turn ACP session may not exist in the harness's load store.
  // Stage session/new on a separate connection so a failed launch, option
  // replay or binding CAS leaves the original blank session usable.
  async refreshBlankSession(options?: { allowEmpty?: boolean; signal?: AbortSignal }): Promise<void> {
    await this.serialized(async () => {
      this.assertAcceptingWork()
      if (!this.canRefreshBlankSession()) {
        throw this.invalidState('only a new, idle session can be replaced')
      }
      this.refreshing = true
      try {
        await this.replaceBlankNative(options?.allowEmpty === true, options?.signal)
      } finally {
        this.refreshing = false
      }
    })
  }

  private async replaceBlankNative(allowEmpty: boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const options = this.advertisedConfigOptions
    const connection = await this.runtime.connect(this.definition, this.deps.host, signal)
    let lost = false
    const unsubscribe = connection.onClosed((failure) => {
      lost = true
      if (this.connection === connection) this.handleConnectionClosed(failure)
    })
    let publish: EndpointPublish | undefined
    let native: AgentSessionPort | undefined
    // session/new can publish children before it returns. Preserve their
    // ordering and replay flags, but never publish a rolled-back session.
    const sink = this.connectionSink(connection)
    const staged: Parameters<SessionEventSink['emit']>[] = []
    let staging = true
    let overflow = false
    try {
      this.assertInstructionsNegotiated(connection.capabilities)
      publish = await this.prepareEndpointForAttach(connection.capabilities)
      if (
        publish.handle === undefined &&
        (!allowEmpty || this.deps.toolAuthority.attachedTools(this.id).length > 0)
      )
        throw unsupported('tools.exposure', 'no compatible tool endpoint')
      const prompt = this.attachInstructions(publish, connection.capabilities)
      native = await connection.createSession({
        cwd: this.binding.cwd,
        toolEndpoints: publish.endpoints,
        ...prompt,
        ...(signal ? { signal } : {}),
        sink: {
          ...sink,
          emit: (...args) => {
            if (!staging) sink.emit(...args)
            else if (staged.length < 1024) staged.push(args)
            else overflow = true
          },
        },
      })
      let current = native.configOptions
      for (const option of options) {
        if (current.find((item) => item.id === option.id)?.currentValue !== option.currentValue) {
          current = await native.setConfigOption(option.id, option.currentValue, signal)
        }
      }
      signal?.throwIfAborted()
      if (lost) throw this.lostAttachError()
      if (overflow) throw new RuntimeError('RUNTIME_FAILED', 'session event buffer overflow during refresh')
      if (this.children.size) throw this.invalidState('a child was announced during session refresh')
      if (
        options.some(
          (option) => current.find((item) => item.id === option.id)?.currentValue !== option.currentValue,
        )
      )
        throw this.invalidState('replacement session did not confirm its configuration')
      this.assertAcceptingWork()
      await this.persistBinding({
        externalSessionId: native.externalSessionId,
        resumeStrategy: connection.resumeStrategy,
        toolGuidanceSent: !this.instructions && !!prompt.instructions,
      })
    } catch (error) {
      unsubscribe()
      await native?.close().catch(() => {})
      await connection.close().catch(() => {})
      await this.closeLeakedEndpoint(publish?.handle)
      throw error
    }
    await this.teardownConnection({ closeNative: true })
    this.connection = connection
    this.unsubscribeClosed = unsubscribe
    staging = false
    if (lost || overflow) {
      this.adoptSession(native, publish)
      this.handleConnectionClosed(undefined)
      throw this.lostAttachError()
    }
    for (const args of staged) sink.emit(...args)
    staged.length = 0
    this.adoptSession(native, publish)
    this.setState('idle')
  }

  async detach(): Promise<void> {
    this.assertServiceAlive()
    await this.serialized(async () => {
      if (this.sessionState === 'closed' || this.sessionState === 'failed') return
      if (this.sessionState === 'detached' && this.connection === undefined) return
      // Invalidate older kicks before abort or event listeners can submit again.
      this.externalSettles++
      this.detaching = true
      const turn = this.activeTurn
      if (turn !== undefined && !turn.settled) {
        turn.cancelRequested = true
        // Settle BEFORE the transport dies: an adapter synthesizing
        // `cancelled` from abort+close must not retroactively look confirmed.
        turn.settled = true
        turn.resolveSettled()
        this.activeTurn = undefined
        turn.abort.abort()
        this.settleAllPermissions({ kind: 'cancelled' })
        this.setExecution('unknown')
        this.emitEvent({
          type: 'turn.ended',
          turnId: turn.turnId,
          outcome: { kind: 'cancelled' },
          execution: 'unknown',
        })
      } else {
        this.settleAllPermissions({ kind: 'cancelled' })
      }
      await this.teardownConnection()
      this.setState('detached')
      this.detaching = false
      this.replayPendingKick()
      this.checkIdle()
    })
  }

  async close(): Promise<void> {
    this.assertServiceAlive()
    await this.serialized(async () => {
      if (this.sessionState === 'closed') return
      this.setState('closing')
      const turn = this.activeTurn
      if (turn !== undefined && !turn.settled) {
        turn.cancelRequested = true
        turn.abort.abort()
        await Promise.race([turn.settledPromise, this.delay(this.deps.cancelGraceMs)])
      }
      this.queue.length = 0
      this.checkIdle()
      if (turn !== undefined && !turn.settled) {
        // Settle BEFORE closing the native session — same reasoning as detach.
        turn.settled = true
        turn.resolveSettled()
        if (this.activeTurn === turn) this.activeTurn = undefined
        this.setExecution('unknown')
        this.emitEvent({
          type: 'turn.ended',
          turnId: turn.turnId,
          outcome: { kind: 'cancelled' },
          execution: 'unknown',
        })
      }
      await this.teardownConnection({ closeNative: true })
      this.settleAllPermissions({ kind: 'cancelled' })
      this.deps.toolAuthority.sessionEnded(this.id)
      await this.persistBindingClosed()
      this.setState('closed')
      this.checkIdle()
    })
  }

  /** First attach for a `create`-mode session; the service drives this once. */
  async createAndAttach(request: CreateSessionRequest): Promise<void> {
    this.assertServiceAlive()
    await this.serialized(() => this.createNative(request))
  }

  // ------------------------------------------------------------------
  // SessionToolContext (tool authority seam)
  // ------------------------------------------------------------------

  state(): SessionState {
    return this.sessionState
  }

  executionBoundary(): ExecutionBoundary {
    return this.execution ?? 'idle'
  }

  endpointRecord(): SessionEndpointRecord | undefined {
    return this.endpointRec
  }

  endpointOpen(): boolean {
    return this.endpointHandle !== undefined
  }

  syncToolEndpoint(): Promise<void> {
    return this.serialized(() => this.publishLiveTools())
  }

  private async publishLiveTools(): Promise<void> {
    if (this.deps.serviceDisposed()) return
    const native = this.nativeSession
    const capabilities = native?.capabilities
    const port = this.deps.toolExposure
    if (
      native === undefined ||
      capabilities === undefined ||
      port === undefined ||
      capabilities.tools.injection !== 'live' ||
      !isAttachedState(this.sessionState)
    ) {
      return
    }
    if (this.deps.toolAuthority.attachedTools(this.id).length === 0) {
      const stale = this.endpointHandle
      this.endpointHandle = undefined
      if (stale !== undefined) await stale.close()
      if (native.updateToolEndpoints !== undefined) await native.updateToolEndpoints([])
      return
    }
    const blocker = toolExposureBlocker(capabilities, port.transports)
    if (blocker !== undefined) return
    const content = this.deps.toolAuthority.endpointContent(this.id)
    if (this.endpointHandle === undefined) {
      const handle = await port.open({
        sessionId: this.id,
        transports: capabilities.tools.transports,
        gateway: this.deps.toolAuthority,
      })
      try {
        await handle.setTools(content.descriptors)
        if (this.nativeSession === native) await native.updateToolEndpoints?.([handle.endpoint])
      } catch (error) {
        await this.closeLeakedEndpoint(handle)
        throw error
      }
      if (this.nativeSession !== native) return this.closeLeakedEndpoint(handle)
      this.endpointHandle = handle
      this.endpointRec = { generation: handle.generation, names: content.names }
    } else {
      await this.endpointHandle.setTools(content.descriptors)
      if (this.nativeSession !== native) return
      this.endpointRec = {
        generation: this.endpointHandle.generation,
        names: content.names,
      }
    }
    this.deps.toolAuthority.markLivePublished(this.id, this.endpointRec.generation)
  }

  // ------------------------------------------------------------------
  // Attach paths
  // ------------------------------------------------------------------

  private ensureAttached(signal?: AbortSignal): Promise<void> {
    this.assertAcceptingWork()
    if (!this.detaching && isAttachedState(this.sessionState)) return Promise.resolve()
    this.assertServiceAlive()
    if (this.attachPromise !== undefined) return this.attachPromise
    const promise = this.serialized(() => this.attachGuarded(signal))
    this.attachPromise = promise
    const clear = (): void => {
      if (this.attachPromise === promise) this.attachPromise = undefined
    }
    promise.then(clear, clear)
    return promise
  }

  private async attachGuarded(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    this.assertAcceptingWork()
    this.assertUsable()
    if (isAttachedState(this.sessionState)) return
    const binding = this.binding
    if (binding.status === 'closed') {
      throw this.invalidState(`binding for ${this.id} is closed`)
    }
    if (binding.status === 'unrecoverable') {
      const error = new RuntimeError('RESUME_UNAVAILABLE', `binding for ${this.id} is unrecoverable`, {
        details: { sessionId: this.id },
      })
      this.failure = error.toFailure()
      this.setState('failed', this.failure)
      throw error
    }
    if (binding.resumeStrategy === 'none') {
      const error = new RuntimeError(
        'RESUME_UNAVAILABLE',
        `binding for ${this.id} declares resumeStrategy 'none'`,
        { details: { sessionId: this.id } },
      )
      try {
        await this.persistBinding({ status: 'unrecoverable' })
      } catch (persistError) {
        this.warn('failed to persist unrecoverable binding', persistError)
      }
      this.failure = error.toFailure()
      this.setState('failed', this.failure)
      throw error
    }
    await this.resumeNative(signal)
  }

  private async createNative(request: CreateSessionRequest): Promise<void> {
    this.setState('starting')
    let publish: EndpointPublish | undefined
    try {
      const connection = await this.runtime.connect(this.definition, this.deps.host, request.signal)
      this.connection = connection
      this.unsubscribeClosed = connection.onClosed((failure) => {
        if (this.connection === connection) this.handleConnectionClosed(failure)
      })
      publish = await this.prepareEndpointForAttach(connection.capabilities)
      this.assertInstructionsNegotiated(connection.capabilities)
      // Tools requested for this session but impossible to expose fail the
      // create instead of silently vanishing.
      const port = this.deps.toolExposure
      if (port !== undefined && this.deps.toolAuthority.attachedTools(this.id).length > 0) {
        const blocker = toolExposureBlocker(connection.capabilities, port.transports)
        if (blocker !== undefined) throw unsupported('tools.exposure', blocker)
      }
      const prompt = this.attachInstructions(publish, connection.capabilities)
      const native = await connection.createSession({
        cwd: request.cwd,
        toolEndpoints: publish.endpoints,
        ...prompt,
        sink: this.connectionSink(connection),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      })
      const now = this.deps.host.clock.now()
      this.binding = {
        sessionId: this.id,
        runtimeId: this.definition.runtimeId,
        agentDefinitionId: this.definition.id,
        externalSessionId: native.externalSessionId,
        cwd: request.cwd,
        resumeStrategy: connection.resumeStrategy,
        ...(request.host !== undefined ? { host: request.host } : {}),
        ...(this.instructions !== undefined ? { instructionsVersion: this.instructions.version } : {}),
        ...(!this.instructions && prompt.instructions ? { toolGuidanceSent: true } : {}),
        status: 'active',
        createdAt: now,
        updatedAt: now,
        revision: 0,
      }
      // A failed binding write must discard the newly created native session.
      this.nativeSession = native
      await this.deps.bindings.put(this.binding, undefined)
      this.bindingPersisted = true
      if (this.connection !== connection) await this.rejectLostAttach(native)
      this.adoptSession(native, publish)
      publish = undefined
      if (this.connection !== connection) throw this.lostAttachError()
      this.setState('idle')
      this.kick()
    } catch (error) {
      await this.closeLeakedEndpoint(publish?.handle)
      this.failure = toRuntimeFailure(error)
      // The just-created native session is discarded with the failed attach.
      await this.teardownConnection({ closeNative: true })
      this.setState('failed', this.failure)
      throw error
    }
  }

  private async resumeNative(signal?: AbortSignal): Promise<void> {
    this.setState('starting')
    let publish: EndpointPublish | undefined
    try {
      const connection = await this.runtime.connect(this.definition, this.deps.host, signal)
      this.connection = connection
      this.unsubscribeClosed = connection.onClosed((failure) => {
        if (this.connection === connection) this.handleConnectionClosed(failure)
      })
      const externalSessionId = this.binding.externalSessionId
      if (externalSessionId === undefined) {
        throw new RuntimeError('RESUME_UNAVAILABLE', `binding for ${this.id} has no native session id`)
      }
      const strategy = this.binding.resumeStrategy
      if (strategy === 'none') {
        throw new RuntimeError('RESUME_UNAVAILABLE', `binding for ${this.id} cannot resume`)
      }
      publish = await this.prepareEndpointForAttach(connection.capabilities)
      this.assertInstructionsNegotiated(connection.capabilities)
      const prompt = this.attachInstructions(publish, connection.capabilities)
      // Record the first tool-only append before the RPC. Even a lost reply
      // can leave the harness storing it across process and host restarts.
      if (!this.instructions && prompt.instructions && !this.binding.toolGuidanceSent)
        await this.persistBinding({ toolGuidanceSent: true })
      const clear =
        this.binding.toolGuidanceSent &&
        !prompt.instructions &&
        connection.capabilities.session.systemPromptAppend?.supported
      const native = await connection.resumeSession({
        externalSessionId,
        strategy,
        cwd: this.binding.cwd,
        toolEndpoints: publish.endpoints,
        ...prompt,
        ...(clear ? { clearInstructions: true } : {}),
        ...(signal ? { signal } : {}),
        sink: this.connectionSink(connection),
      })
      if (this.connection !== connection) await this.rejectLostAttach(native)
      this.adoptSession(native, publish)
      publish = undefined
      if (this.connection !== connection) throw this.lostAttachError()
      this.failure = undefined
      this.setState('idle')
      this.kick()
    } catch (error) {
      await this.closeLeakedEndpoint(publish?.handle)
      await this.handleAttachFailure(error)
      throw error
    }
  }

  // Derive each attachment from the retained base, never from the last RPC.
  private attachInstructions(
    publish: EndpointPublish,
    capabilities: AgentCapabilities,
  ): { instructions?: SessionInstructions } {
    const guidance = publish.content?.guidance
    if (!guidance || !capabilities.session.systemPromptAppend?.supported)
      return this.instructions ? { instructions: this.instructions } : {}
    return {
      instructions: {
        version: this.instructions?.version ?? 'tools-v1',
        text: [this.instructions?.text, guidance].filter(Boolean).join('\n'),
      },
    }
  }

  /**
   * Fail closed before the session RPC when instructions were negotiated for
   * this session but the fresh connection cannot apply them: never create or
   * re-attach a native session missing its negotiated instructions.
   */
  private assertInstructionsNegotiated(capabilities: AgentCapabilities): void {
    if (this.instructions === undefined) return
    const capability = capabilities.session.systemPromptAppend
    if (capability !== undefined && capability.supported) return
    const reason =
      capability?.supported === false ? capability.reason : 'the harness does not accept session instructions'
    throw unsupported('session.instructions', reason)
  }

  /** The retained instructions copy for live re-attachment checks. */
  instructionsSnapshot(): SessionInstructions | undefined {
    return this.instructions === undefined
      ? undefined
      : { version: this.instructions.version, text: this.instructions.text }
  }

  /**
   * Fail the attach when the connection died while it was in flight.
   * `handleConnectionClosed` runs outside the lifecycle queue and has already
   * released the connection fields, so without this check the attach would
   * adopt an orphaned native session and report `idle` on a dead transport.
   */
  private async rejectLostAttach(native: AgentSessionPort): Promise<never> {
    this.nativeSession = undefined
    try {
      await native.close()
    } catch (error) {
      this.warn('native session close after connection loss failed', error)
    }
    throw this.lostAttachError()
  }

  private lostAttachError(): RuntimeError {
    return new RuntimeError('RUNTIME_EXITED', 'runtime connection closed during attach', {
      details: { sessionId: this.id },
    })
  }

  /** Close an endpoint opened for an attach that failed before it was published. */
  private async closeLeakedEndpoint(handle: ToolExposureHandle | undefined): Promise<void> {
    if (handle === undefined) return
    try {
      await handle.close()
    } catch (error) {
      this.warn('tool endpoint close failed', error)
    }
  }

  /** Classify an attach failure: unrecoverable → `failed` + binding `unrecoverable`; else stay `detached`. */
  private async handleAttachFailure(error: unknown): Promise<void> {
    await this.teardownConnection()
    const failure = toRuntimeFailure(error)
    this.failure = failure
    if (failure.code === 'RESUME_UNAVAILABLE' || failure.code === 'NOT_FOUND') {
      try {
        await this.persistBinding({ status: 'unrecoverable' })
      } catch (persistError) {
        this.warn('failed to persist unrecoverable binding', persistError)
      }
      this.setState('failed', failure)
    } else {
      this.externalSettles++
      // A detached listener may immediately request a new attach.
      this.attachPromise = undefined
      this.setState('detached')
    }
  }

  private async prepareEndpointForAttach(capabilities: AgentCapabilities): Promise<EndpointPublish> {
    const port = this.deps.toolExposure
    if (port === undefined) return { endpoints: [] }
    if (this.deps.toolAuthority.attachedTools(this.id).length === 0) {
      return { endpoints: [] }
    }
    const blocker = toolExposureBlocker(capabilities, port.transports)
    if (blocker !== undefined) return { endpoints: [] }
    const content = this.deps.toolAuthority.endpointContent(this.id)
    const handle = await port.open({
      sessionId: this.id,
      transports: capabilities.tools.transports,
      gateway: this.deps.toolAuthority,
    })
    // Publish the tool list BEFORE the endpoint descriptor reaches the
    // harness: a client that connects inside session/new|resume|load must
    // already see the full list, not an empty one. A failed attach still
    // tears the handle down via closeLeakedEndpoint.
    try {
      await handle.setTools(content.descriptors)
    } catch (error) {
      await this.closeLeakedEndpoint(handle)
      throw error
    }
    return { endpoints: [handle.endpoint], handle, content }
  }

  private adoptSession(native: AgentSessionPort, publish: EndpointPublish): void {
    this.nativeSession = native
    this.advertisedConfigOptions = [...native.configOptions]
    this.finishEndpointPublish(publish)
    this.emitAdvertisedConfigOptions()
  }

  private finishEndpointPublish(publish: EndpointPublish): void {
    if (publish.handle === undefined || publish.content === undefined) return
    this.endpointHandle = publish.handle
    this.endpointRec = { generation: publish.handle.generation, names: publish.content.names }
    this.deps.toolAuthority.markEndpointExposed(this.id, publish.handle.generation)
  }

  // ------------------------------------------------------------------
  // Turn loop
  // ------------------------------------------------------------------

  private isTurnRunning(): boolean {
    return (
      this.sessionState === 'running' &&
      this.activeTurn !== undefined &&
      !this.activeTurn.settled &&
      this.nativeSession !== undefined
    )
  }

  private kick(): void {
    if (this.deps.serviceStopping()) return
    if (this.draining || this.detaching) {
      // Remember demand until both drain and teardown finish. Another
      // external settle invalidates the request to restart the queue.
      this.kickPendingSeq = this.externalSettles
      return
    }
    if (this.queue.length === 0) return
    if (this.sessionState === 'detached' || this.sessionState === 'idle') {
      void this.drainQueue()
    }
  }

  /** Only the last of drain and detach to finish can restart the queue. */
  private replayPendingKick(): void {
    if (this.draining || this.detaching) return
    const requested = this.kickPendingSeq === this.externalSettles
    this.kickPendingSeq = -1
    if (requested || (this.queue.length > 0 && isAttachedState(this.sessionState))) this.kick()
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      // A native result may win Promise.race even after an external settle.
      // Never let that stale drain start another turn on its own.
      const epoch = this.externalSettles
      while (
        !this.detaching &&
        !this.deps.serviceStopping() &&
        epoch === this.externalSettles &&
        this.queue.length > 0
      ) {
        if (!isAttachedState(this.sessionState)) {
          if (this.sessionState === 'detached' || this.sessionState === 'starting') {
            const pending = this.queue[0]
            try {
              await this.ensureAttached()
            } catch (error) {
              if (this.queue[0] === pending) this.failHeadForAttachError(error)
              break
            }
            continue
          }
          break
        }
        const head = this.queue[0]
        if (head === undefined) break
        const capabilities = this.nativeSession?.capabilities
        const bad =
          capabilities === undefined ? undefined : unsupportedContentReason(capabilities, head.content)
        if (bad !== undefined) {
          this.queue.shift()
          this.emitGhostTurn(head, {
            kind: 'failed',
            failure: { code: 'UNSUPPORTED', message: bad },
          })
          continue
        }
        const keepDraining = await this.runNextTurn()
        if (!keepDraining) break
      }
    } finally {
      this.draining = false
      this.replayPendingKick()
      this.checkIdle()
    }
  }

  private failHeadForAttachError(error: unknown): void {
    if (this.sessionState === 'failed') return
    const head = this.queue.shift()
    if (head === undefined) return
    this.emitGhostTurn(head, { kind: 'failed', failure: toRuntimeFailure(error) })
  }

  private emitGhostTurn(item: InputItem, outcome: TurnOutcome): void {
    const turnId = brandId<TurnId>(this.deps.host.ids.mint('turn'))
    this.emitEvent({ type: 'turn.started', turnId, inputIds: [item.id] })
    // The input never reached the harness: nothing executed.
    this.emitEvent({ type: 'turn.ended', turnId, outcome, execution: 'idle' })
  }

  /**
   * Run one turn. Returns `false` when the turn was settled externally
   * (connection loss, detach, close) — the adapter's prompt promise may never
   * settle in that case, and the settler already emitted `turn.ended`, so the
   * drain loop must stop instead of awaiting the dead prompt or re-attaching
   * on its own (re-attach is demand-driven by the next `submit`).
   */
  private async runNextTurn(): Promise<boolean> {
    const item = this.queue.shift()
    const native = this.nativeSession
    if (item === undefined || native === undefined) return true
    const turnId = brandId<TurnId>(this.deps.host.ids.mint('turn'))
    let resolveSettled!: () => void
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve
    })
    const turn: ActiveTurn = {
      turnId,
      item,
      abort: new AbortController(),
      settled: false,
      cancelRequested: false,
      settledPromise,
      resolveSettled,
    }
    this.activeTurn = turn
    // Boundary first: a reentrant listener observing `session.state: running`
    // must already see `running` in the snapshot.
    this.setExecution('running')
    this.setState('running')
    this.emitEvent({ type: 'turn.started', turnId, inputIds: [item.id] })
    if (turn.settled) return false
    let outcome: TurnOutcome | 'external'
    try {
      outcome = await Promise.race<TurnOutcome | 'external'>([
        native.prompt({ turnId, items: [item], signal: turn.abort.signal }),
        turn.settledPromise.then(() => 'external' as const),
      ])
    } catch (error) {
      outcome = { kind: 'failed', failure: toRuntimeFailure(error) }
    }
    if (outcome === 'external') return false
    this.finishTurn(turn, outcome)
    return true
  }

  private finishTurn(turn: ActiveTurn, outcome: TurnOutcome): void {
    if (turn.settled) return
    turn.settled = true
    turn.resolveSettled()
    // Only the still-current turn may move the execution boundary: a stale
    // prompt settling after an external settle must not clobber the next turn.
    if (this.activeTurn === turn) {
      this.activeTurn = undefined
      // 'confirmed' on every actual native prompt completion — including a
      // cancelled stop reason the harness itself acknowledged; 'unknown' only
      // when the prompt itself failed.
      this.setExecution(outcome.kind === 'failed' ? 'unknown' : 'confirmed')
    }
    // Child permission requests survive their parent turn's end (ADR-0016):
    // they settle with the child itself, or with the whole session.
    this.settleNonChildPermissions({ kind: 'cancelled' })
    this.emitEvent({
      type: 'turn.ended',
      turnId: turn.turnId,
      outcome,
      execution: outcome.kind === 'failed' ? 'unknown' : 'confirmed',
    })
    if (this.sessionState === 'running') this.setState('idle')
    this.checkIdle()
  }

  private handleConnectionClosed(failure: RuntimeFailure | undefined): void {
    if (this.detaching) return
    this.detaching = true
    // A turn.ended listener may synchronously submit fresh input. Invalidate
    // only demand recorded before the connection was lost.
    this.externalSettles++
    const turn = this.activeTurn
    if (turn !== undefined && !turn.settled) {
      turn.settled = true
      turn.resolveSettled()
      if (this.activeTurn === turn) this.activeTurn = undefined
      const outcome: TurnOutcome = turn.cancelRequested
        ? { kind: 'cancelled' }
        : {
            kind: 'failed',
            failure: failure ?? {
              code: 'RUNTIME_EXITED',
              message: 'runtime connection closed unexpectedly',
            },
          }
      this.settleAllPermissions({ kind: 'cancelled' })
      // Transport loss: the native prompt never acknowledged — `unknown`,
      // even when the legacy outcome reads `cancelled`.
      this.setExecution('unknown')
      this.emitEvent({ type: 'turn.ended', turnId: turn.turnId, outcome, execution: 'unknown' })
    } else {
      this.settleAllPermissions({ kind: 'cancelled' })
    }
    this.cleanup = this.teardownConnection()
    // The in-flight attach owns failure classification and notification.
    if (isAttachedState(this.sessionState)) this.setState('detached')
    this.detaching = false
    this.replayPendingKick()
    this.checkIdle()
  }

  private forceCloseForCancel(turn: ActiveTurn): void | Promise<void> {
    if (turn.settled) return
    // Explicit close owns its grace period and native close. Never reopen
    // input by moving a closing session back to detached.
    if (this.sessionState === 'closing') return turn.settledPromise
    this.handleConnectionClosed(undefined)
  }

  // ------------------------------------------------------------------
  // Permissions
  // ------------------------------------------------------------------

  private connectionSink(connection: RuntimeConnection): SessionEventSink {
    return {
      emit: (event, options) => {
        if (this.connection === connection) this.emitEvent(event, options?.replay === true)
      },
      requestPermission: (request, signal) => {
        if (this.connection !== connection || this.detaching || isTerminalState(this.sessionState)) {
          return Promise.resolve({ kind: 'cancelled' })
        }
        return this.requestPermission(request, signal)
      },
    }
  }

  private requestPermission(
    request: Omit<PermissionRequest, 'id'>,
    signal: AbortSignal,
  ): Promise<PermissionOutcome> {
    return new Promise((resolve) => {
      const id = brandId<PermissionRequestId>(this.deps.host.ids.mint('perm'))
      const entry: PendingPermission = {
        id,
        resolve,
        signal,
        onAbort: () => this.settlePermission(id, { kind: 'cancelled' }),
        ...(request.childSessionId === undefined ? {} : { childSessionId: request.childSessionId as string }),
      }
      this.pendingPermissions.set(id, entry)
      signal.addEventListener('abort', entry.onAbort, { once: true })
      this.emitEvent({ type: 'permission.requested', request: { id, ...request } })
      if (signal.aborted) entry.onAbort()
    })
  }

  private settlePermission(id: PermissionRequestId, outcome: PermissionOutcome): void {
    const entry = this.pendingPermissions.get(id)
    if (entry === undefined) return
    this.pendingPermissions.delete(id)
    entry.signal.removeEventListener('abort', entry.onAbort)
    entry.resolve(outcome)
    this.emitEvent({ type: 'permission.resolved', requestId: id, outcome })
  }

  private settleAllPermissions(outcome: PermissionOutcome): void {
    for (const id of [...this.pendingPermissions.keys()]) {
      this.settlePermission(id, outcome)
    }
  }

  private settleNonChildPermissions(outcome: PermissionOutcome): void {
    for (const [id, entry] of [...this.pendingPermissions.entries()]) {
      if (entry.childSessionId === undefined) this.settlePermission(id, outcome)
    }
  }

  private settleChildPermissions(childSessionId: string, outcome: PermissionOutcome): void {
    for (const [id, entry] of [...this.pendingPermissions.entries()]) {
      if (entry.childSessionId === childSessionId) this.settlePermission(id, outcome)
    }
  }

  /**
   * ADR-0016: cancel one harness-owned child. Answers the child's pending
   * permission requests `cancelled` immediately — the protocol has the child
   * confirm cancellation itself, but the client owns its outstanding requests.
   */
  async cancelChildSession(childId: ExternalSessionId): Promise<void> {
    this.assertUsable()
    const key = childId as string
    const child = this.children.get(key)
    if (child === undefined) {
      throw new RuntimeError('NOT_FOUND', `unknown child session: ${key}`, {
        details: { childId: key },
      })
    }
    const native = this.nativeSession
    const capability = native?.capabilities.session.childSessions
    if (
      native === undefined ||
      !isAttachedState(this.sessionState) ||
      capability === undefined ||
      !capability.supported ||
      native.cancelChildSession === undefined
    ) {
      throw unsupported(
        'session.cancelChildSession',
        capability?.supported === false ? capability.reason : 'the harness cannot cancel child sessions',
      )
    }
    if (!child.cancellable) {
      throw unsupported('session.cancelChildSession', 'the child session did not advertise cancel')
    }
    this.settleChildPermissions(key, { kind: 'cancelled' })
    await native.cancelChildSession(childId)
  }

  // ------------------------------------------------------------------
  // Events, state, persistence, misc
  // ------------------------------------------------------------------

  /**
   * Report the options a just-attached native session advertised. Lazy
   * attach lands after subscribers exist (the DSH agent subscribes when the
   * session is published, before the first input triggers the attach), so
   * this is the only path that reaches the record writer there; on eager
   * attach it reaches nobody and the subscribe-time snapshot covers the
   * late joiner instead.
   */
  private emitAdvertisedConfigOptions(): void {
    if (this.advertisedConfigOptions.length === 0) return
    this.emitEvent({ type: 'config.updated', options: [...this.advertisedConfigOptions] })
  }

  private emitEvent(event: RuntimeEvent, replay = false): void {
    if (event.type === 'child-session.updated') {
      const child = event.child
      const key = child.id as string
      // Replayed history never authorizes cancellation: the child may have
      // restarted since, and only a live advertisement is evidence.
      this.children.set(key, { cancellable: replay ? false : child.cancellable })
      // A live idle+cancelled report settles that child's outstanding
      // permission requests (ADR-0016). Replayed history must not: the child
      // may have restarted since.
      if (!replay && child.activity === 'idle' && child.stopReason === 'cancelled') {
        this.settleChildPermissions(key, { kind: 'cancelled' })
      }
    }
    const envelope: RuntimeEventEnvelope = {
      sessionId: this.id,
      seq: this.seq++,
      at: this.deps.host.clock.now(),
      ...(replay ? { replay: true as const } : {}),
      event,
    }
    for (const listener of [...this.subscribers]) {
      try {
        listener(envelope)
      } catch (error) {
        this.warn('session event subscriber threw', error)
      }
    }
  }

  private setExecution(boundary: ExecutionBoundary): void {
    this.execution = boundary
  }

  private setState(state: SessionState, failure?: RuntimeFailure): void {
    if (this.sessionState === state) return
    this.sessionState = state
    if (failure !== undefined) this.failure = failure
    // A failed session voids its tool authority: grants and attachments are
    // dropped and in-flight executions abort (same as close).
    if (state === 'failed') {
      this.queue.length = 0
      this.checkIdle()
      this.deps.toolAuthority.sessionEnded(this.id)
    }
    this.emitEvent({
      type: 'session.state',
      state,
      ...(this.failure !== undefined ? { failure: this.failure } : {}),
    })
  }

  private async persistBinding(patch: BindingPatch): Promise<void> {
    if (!this.bindingPersisted) return
    const next = nextBinding(this.binding, patch, this.deps.host.clock.now())
    await this.deps.bindings.put(next, this.binding.revision)
    this.binding = next
  }

  private async persistBindingClosed(): Promise<void> {
    if (!this.bindingPersisted) return
    try {
      const next = nextBinding(this.binding, { status: 'closed' }, this.deps.host.clock.now())
      await this.deps.bindings.put(next, this.binding.revision)
      this.binding = next
    } catch (error) {
      this.warn('failed to persist closed binding', error)
    }
  }

  /**
   * Release the connection, endpoint and local handles. `closeNative` is true
   * only for an explicit session `close()` or when discarding a just-created
   * native session; detach, crash, cancel-grace and attach failure leave the
   * native session intact for a later resume (the connection close owns every
   * adapter-local resource).
   */
  private async teardownConnection(options?: { closeNative?: boolean }): Promise<void> {
    if (this.connection === undefined && this.nativeSession === undefined) return this.cleanup
    const native = this.nativeSession
    const connection = this.connection
    const endpoint = this.endpointHandle
    const unsubscribe = this.unsubscribeClosed
    this.nativeSession = undefined
    this.connection = undefined
    this.endpointHandle = undefined
    this.endpointRec = undefined
    this.advertisedConfigOptions = []
    this.unsubscribeClosed = undefined
    this.children.clear()
    try {
      unsubscribe?.()
    } catch (error) {
      this.warn('connection unsubscribe failed', error)
    }
    if (native !== undefined && options?.closeNative === true) {
      try {
        await native.close()
      } catch (error) {
        this.warn('native session close failed', error)
      }
    }
    if (connection !== undefined) {
      try {
        await connection.close()
      } catch (error) {
        this.warn('connection close failed', error)
      }
    }
    if (endpoint !== undefined) {
      try {
        await endpoint.close()
      } catch (error) {
        this.warn('tool endpoint close failed', error)
      }
    }
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycleTail.then(async () => {
      // Check at execution time, including work queued by turn.ended listeners.
      if (this.cleanup !== undefined) {
        await this.cleanup
        this.cleanup = undefined
      }
      return fn()
    })
    this.lifecycleTail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private checkIdle(): void {
    if (this.queue.length === 0 && this.activeTurn === undefined) {
      const waiters = this.idleWaiters.splice(0)
      for (const waiter of waiters) waiter()
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    })
  }

  private warn(message: string, error: unknown): void {
    this.deps.host.logger.warn(message, {
      sessionId: this.id,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  private invalidState(message: string): RuntimeError {
    return new RuntimeError('INVALID_STATE', message)
  }

  private assertAcceptingWork(): void {
    if (this.deps.serviceStopping()) throw this.invalidState('runtime service is stopping')
  }

  private assertServiceAlive(): void {
    if (this.deps.serviceDisposed()) {
      throw this.invalidState(`runtime service is disposed; session ${this.id} is unavailable`)
    }
  }

  private assertUsable(): void {
    this.assertServiceAlive()
    if (!canSubmitIn(this.sessionState)) {
      throw this.invalidState(`session ${this.id} is ${this.sessionState}`)
    }
  }
}
