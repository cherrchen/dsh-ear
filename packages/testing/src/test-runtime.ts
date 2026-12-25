/**
 * TestRuntime: a scripted {@link AgentRuntimePort} for contract tests. It
 * never spawns a process; the test scripts every turn through `turnHandler`
 * and drives failure modes through explicit controls.
 *
 * @module @dsh-ear/testing/test-runtime
 */

import { RuntimeError, brandId, noCapabilities } from '@dsh-ear/contracts'
import type {
  AgentCapabilities,
  AgentDefinition,
  AgentProbe,
  ConfigOption,
  ExternalSessionId,
  InputItem,
  ResumeStrategy,
  RuntimeErrorCode,
  RuntimeFailure,
  RuntimeId,
  SessionInstructions,
  TurnId,
  TurnOutcome,
} from '@dsh-ear/contracts'
import type {
  AgentRuntimePort,
  AgentSessionPort,
  CreateNativeSessionRequest,
  HostServices,
  NativeTurn,
  ResumeNativeSessionRequest,
  RuntimeConnection,
  SessionEventSink,
} from '@dsh-ear/core'
import type { ToolEndpoint } from '@dsh-ear/core'

/** Per-turn script: observe/emit/request permission, await or ignore `turn.signal`. */
export type TestTurnHandler = (turn: NativeTurn, sink: SessionEventSink) => Promise<TurnOutcome> | TurnOutcome

export interface TestRuntimeOptions {
  readonly id: RuntimeId
  readonly capabilities?: AgentCapabilities
  readonly resumeStrategy?: ResumeStrategy
  readonly turnHandler?: TestTurnHandler
  /** Options every minted native session advertises as its `configOptions`. */
  readonly configOptions?: readonly ConfigOption[]
}

interface CreatedSessionRecord {
  readonly cwd: string
  readonly toolEndpoints: readonly ToolEndpoint[]
  readonly instructions?: SessionInstructions
}

interface ResumedSessionRecord {
  readonly externalSessionId: ExternalSessionId
  readonly strategy: ResumeStrategy
  readonly instructions?: SessionInstructions
}

/**
 * A runtime adapter whose every behavior is test-controlled.
 *
 * Controls:
 * - `connectFailure` / `resumeFailure`: while set, `connect` / `resumeSession`
 *   throw a `RuntimeError` with that code;
 * - `markSessionGone(id)`: `resumeSession` for that native id throws `NOT_FOUND`;
 * - `crashConnections()`: every live connection fires `onClosed` with
 *   `RUNTIME_EXITED`, like a dead harness process.
 */
export class TestRuntime implements AgentRuntimePort {
  readonly id: RuntimeId
  capabilities: AgentCapabilities
  resumeStrategy: ResumeStrategy
  turnHandler: TestTurnHandler
  private readonly advertisedConfigOptions: readonly ConfigOption[]

  /** While set, `connect` throws `RuntimeError` with this code. */
  connectFailure: RuntimeErrorCode | undefined
  /** While set, native `resumeSession` throws `RuntimeError` with this code. */
  resumeFailure: RuntimeErrorCode | undefined
  /**
   * Called inside native `resumeSession` before it resolves — use it to emit
   * replayed history through `sink` (e.g. `load`-strategy replays).
   */
  onResume:
    ((request: ResumeNativeSessionRequest, sink: SessionEventSink) => void | Promise<void>) | undefined

  readonly connections: TestConnection[] = []
  readonly createdSessions: CreatedSessionRecord[] = []
  readonly resumedSessions: ResumedSessionRecord[] = []
  /** Native session ids passed to `AgentSessionPort.close()` — explicit closes only. */
  readonly nativeCloses: ExternalSessionId[] = []
  readonly prompts: NativeTurn[] = []
  readonly steers: { readonly turnId: TurnId; readonly item: InputItem }[] = []
  readonly configSets: { readonly optionId: string; readonly value: string }[] = []
  readonly endpointUpdates: { readonly endpoints: readonly ToolEndpoint[] }[] = []

  private sessionCounter = 0
  private connectionCounter = 0
  private liveConnectionCount = 0
  private liveSessionCount = 0
  private readonly goneSessions = new Set<ExternalSessionId>()
  private readonly liveSessionSet = new Set<TestNativeSession>()

  constructor(options: TestRuntimeOptions) {
    this.id = options.id
    this.capabilities = options.capabilities ?? noCapabilities('test runtime default')
    this.resumeStrategy = options.resumeStrategy ?? 'resume'
    this.turnHandler = options.turnHandler ?? (() => ({ kind: 'completed' }))
    this.advertisedConfigOptions = options.configOptions ?? []
  }

  get liveConnections(): number {
    return this.liveConnectionCount
  }

  get liveSessions(): number {
    return this.liveSessionCount
  }

  probe(definition: AgentDefinition): Promise<AgentProbe> {
    return Promise.resolve({
      definitionId: definition.id,
      reachable: true,
      auth: 'unknown',
      problems: [],
    })
  }

  connect(_definition: AgentDefinition, _host: HostServices): Promise<RuntimeConnection> {
    if (this.connectFailure !== undefined) {
      return Promise.reject(new RuntimeError(this.connectFailure, `test runtime ${this.id} connect failed`))
    }
    this.connectionCounter += 1
    const connection = new TestConnection(this, `conn-${this.connectionCounter}`)
    this.connections.push(connection)
    this.liveConnectionCount += 1
    return Promise.resolve(connection)
  }

  /** The harness no longer knows this native session; resume reports `NOT_FOUND`. */
  markSessionGone(externalSessionId: ExternalSessionId): void {
    this.goneSessions.add(externalSessionId)
  }

  /** Every live connection dies with `RUNTIME_EXITED`, like a crashed harness. */
  crashConnections(): void {
    for (const connection of [...this.connections]) {
      if (!connection.closed) connection.crash()
    }
  }

  // -- internals used by TestConnection/TestNativeSession -----------------

  newSession(externalSessionId?: ExternalSessionId): TestNativeSession {
    this.sessionCounter += 1
    const session = new TestNativeSession(
      this,
      externalSessionId ?? brandId<ExternalSessionId>(`ext-${this.sessionCounter}`),
    )
    session.configOptions.push(...this.advertisedConfigOptions)
    this.liveSessionSet.add(session)
    this.liveSessionCount += 1
    return session
  }

  connectionClosed(): void {
    this.liveConnectionCount -= 1
  }

  sessionClosed(session: TestNativeSession): void {
    if (this.liveSessionSet.delete(session)) this.liveSessionCount -= 1
  }

  /** `AgentSessionPort.close()`: an explicit native close, recorded separately from connection release. */
  nativeSessionClosed(session: TestNativeSession): void {
    this.nativeCloses.push(session.externalSessionId)
    this.sessionClosed(session)
  }

  isGone(externalSessionId: ExternalSessionId): boolean {
    return this.goneSessions.has(externalSessionId)
  }

  resumeFailureError(): RuntimeError | undefined {
    return this.resumeFailure === undefined
      ? undefined
      : new RuntimeError(this.resumeFailure, `test runtime resume failed: ${this.resumeFailure}`)
  }
}

export class TestConnection implements RuntimeConnection {
  readonly capabilities: AgentCapabilities
  readonly resumeStrategy: ResumeStrategy
  closed = false

  private readonly listeners = new Set<(failure: RuntimeFailure | undefined) => void>()
  private readonly ownedSessions = new Set<TestNativeSession>()

  constructor(
    private readonly runtime: TestRuntime,
    readonly name: string,
  ) {
    this.capabilities = runtime.capabilities
    this.resumeStrategy = runtime.resumeStrategy
  }

  createSession(request: CreateNativeSessionRequest): Promise<AgentSessionPort> {
    if (this.closed) {
      return Promise.reject(new RuntimeError('INVALID_STATE', `connection ${this.name} is closed`))
    }
    this.runtime.createdSessions.push({
      cwd: request.cwd,
      toolEndpoints: request.toolEndpoints,
      ...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
    })
    const session = this.runtime.newSession().withSink(request.sink, this.capabilities)
    this.ownedSessions.add(session)
    return Promise.resolve(session)
  }

  async resumeSession(request: ResumeNativeSessionRequest): Promise<AgentSessionPort> {
    if (this.closed) {
      return Promise.reject(new RuntimeError('INVALID_STATE', `connection ${this.name} is closed`))
    }
    const failure = this.runtime.resumeFailureError()
    if (failure !== undefined) return Promise.reject(failure)
    if (this.runtime.isGone(request.externalSessionId)) {
      return Promise.reject(
        new RuntimeError('NOT_FOUND', `native session ${request.externalSessionId} is gone`),
      )
    }
    this.runtime.resumedSessions.push({
      externalSessionId: request.externalSessionId,
      strategy: request.strategy,
      ...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
    })
    const session = this.runtime
      .newSession(request.externalSessionId)
      .withSink(request.sink, this.capabilities)
    this.ownedSessions.add(session)
    if (this.runtime.onResume !== undefined) {
      try {
        await this.runtime.onResume(request, request.sink)
      } catch (error) {
        // A failed re-attach must not leak the freshly minted native session.
        await session.close()
        throw error
      }
    }
    return session
  }

  onClosed(listener: (failure: RuntimeFailure | undefined) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.closed = true
    this.runtime.connectionClosed()
    this.releaseOwnedSessions()
    this.emitClosed(undefined)
    return Promise.resolve()
  }

  /** Simulate the harness process dying. */
  crash(): void {
    if (this.closed) return
    this.closed = true
    this.runtime.connectionClosed()
    this.releaseOwnedSessions()
    this.emitClosed({ code: 'RUNTIME_EXITED', message: 'test-injected connection crash' })
  }

  /**
   * Release the local handles of every native session this connection owns —
   * without closing those native sessions, matching `RuntimeConnection.close`.
   */
  private releaseOwnedSessions(): void {
    for (const session of [...this.ownedSessions]) {
      this.ownedSessions.delete(session)
      this.runtime.sessionClosed(session)
    }
  }

  private emitClosed(failure: RuntimeFailure | undefined): void {
    for (const listener of [...this.listeners]) listener(failure)
  }
}

export class TestNativeSession implements AgentSessionPort {
  readonly externalSessionId: ExternalSessionId
  configOptions: ConfigOption[] = []
  capabilities: AgentCapabilities
  closed = false

  private sink: SessionEventSink | undefined

  constructor(
    private readonly runtime: TestRuntime,
    externalSessionId: ExternalSessionId,
  ) {
    this.externalSessionId = externalSessionId
    this.capabilities = runtime.capabilities
  }

  withSink(sink: SessionEventSink, capabilities: AgentCapabilities): this {
    this.sink = sink
    this.capabilities = capabilities
    return this
  }

  prompt(turn: NativeTurn): Promise<TurnOutcome> {
    this.runtime.prompts.push(turn)
    const sink = this.sink
    if (sink === undefined) {
      return Promise.resolve({ kind: 'failed', failure: { code: 'INTERNAL', message: 'no sink' } })
    }
    return Promise.resolve(this.runtime.turnHandler(turn, sink))
  }

  steer(turnId: TurnId, item: InputItem): Promise<void> {
    this.runtime.steers.push({ turnId, item })
    return Promise.resolve()
  }

  setConfigOption(optionId: string, value: string): Promise<readonly ConfigOption[]> {
    this.runtime.configSets.push({ optionId, value })
    return Promise.resolve(this.configOptions)
  }

  updateToolEndpoints(endpoints: readonly ToolEndpoint[]): Promise<void> {
    this.runtime.endpointUpdates.push({ endpoints })
    return Promise.resolve()
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      this.runtime.nativeSessionClosed(this)
    }
    return Promise.resolve()
  }
}
