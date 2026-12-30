/**
 * Concurrency and resource-release tests for `RuntimeService`/`RuntimeSession`:
 * create/resume/close/dispose races, connection loss in the middle of an
 * attach, and failure rollback. The fakes below are local on purpose —
 * `@dsh-ear/core` may depend only on `@dsh-ear/contracts`, so the shared test
 * doubles in `@dsh-ear/testing` are unavailable here.
 */

import { describe, expect, it } from 'vitest'
import { RuntimeError, SUPPORTED, brandId, unsupportedCapability } from '@dsh-ear/contracts'
import type {
  AgentCapabilities,
  AgentDefinition,
  AgentDefinitionId,
  AgentProbe,
  ConfigOption,
  ContributedToolName,
  CreateSessionRequest,
  ExternalSessionId,
  ResumeStrategy,
  RuntimeBinding,
  RuntimeFailure,
  RuntimeId,
  RuntimeSessionHandle,
  RuntimeSessionId,
  SessionState,
  ToolContributorId,
  TurnOutcome,
} from '@dsh-ear/contracts'
import { createRuntimeService } from '../src/index.ts'
import type {
  AgentRuntimePort,
  AgentSessionPort,
  CreateNativeSessionRequest,
  HostServices,
  NativeTurn,
  ResumeNativeSessionRequest,
  RuntimeConnection,
  RuntimeService,
} from '../src/index.ts'
import type { BindingStore, CompiledSchema } from '../src/index.ts'

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const NO = unsupportedCapability('no')

function caps(): AgentCapabilities {
  return {
    session: {
      resume: SUPPORTED,
      load: SUPPORTED,
      fork: NO,
      list: NO,
      close: SUPPORTED,
      steering: SUPPORTED,
      cancel: SUPPORTED,
    },
    input: {
      text: true,
      image: NO,
      audio: NO,
      embeddedResource: NO,
      resourceLink: NO,
    },
    tools: { injection: 'none', transports: [] },
    permissionRequests: SUPPORTED,
    plans: NO,
    configuration: SUPPORTED,
  }
}

const CAPABILITIES = caps()

function deferred<T = void>(): {
  promise: Promise<T>
  resolve(value: T | PromiseLike<T>): void
  reject(error: unknown): void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

let nativeCounter = 0

class FakeNativeSession implements AgentSessionPort {
  readonly externalSessionId: ExternalSessionId
  readonly capabilities = CAPABILITIES
  readonly configOptions: readonly ConfigOption[] = []
  closed = false

  constructor(
    private readonly runtime: FakeRuntime,
    externalSessionId?: ExternalSessionId,
  ) {
    nativeCounter += 1
    this.externalSessionId = externalSessionId ?? brandId<ExternalSessionId>(`ext-${nativeCounter}`)
  }

  prompt(turn: NativeTurn): Promise<TurnOutcome> {
    this.runtime.prompts.push(turn)
    return Promise.resolve(this.runtime.turnHandler(turn))
  }

  setConfigOption(): Promise<readonly ConfigOption[]> {
    return Promise.resolve(this.configOptions)
  }

  close(): Promise<void> {
    if (!this.closed) this.runtime.nativeCloses.push(this.externalSessionId)
    this.closed = true
    return Promise.resolve()
  }
}

class FakeConnection implements RuntimeConnection {
  capabilities = CAPABILITIES
  readonly resumeStrategy: ResumeStrategy = 'resume'
  closed = false
  readonly listeners = new Set<(failure: RuntimeFailure | undefined) => void>()
  readonly owned = new Set<FakeNativeSession>()
  readonly createRequests: CreateNativeSessionRequest[] = []
  readonly resumeRequests: ResumeNativeSessionRequest[] = []
  createCalls = 0
  resumeCalls = 0
  closeGate: Promise<void> | undefined
  createGate: Promise<void> | undefined
  resumeGate: Promise<void> | undefined
  createError: unknown
  resumeError: unknown
  onResume: (() => void | Promise<void>) | undefined

  constructor(private readonly runtime: FakeRuntime) {}

  async createSession(request: CreateNativeSessionRequest): Promise<AgentSessionPort> {
    this.createCalls += 1
    this.createRequests.push(request)
    // The closed check runs at call time only: a gate may resolve after the
    // connection died, modelling the real race where an in-flight create
    // still answers on a dead transport.
    if (this.closed) throw new RuntimeError('INVALID_STATE', 'connection is closed')
    if (this.createGate !== undefined) await this.createGate
    if (this.createError !== undefined) throw this.createError
    const native = this.runtime.newSession()
    this.owned.add(native)
    return native
  }

  async resumeSession(request: ResumeNativeSessionRequest): Promise<AgentSessionPort> {
    this.resumeCalls += 1
    this.resumeRequests.push(request)
    if (this.closed) throw new RuntimeError('INVALID_STATE', 'connection is closed')
    if (this.resumeGate !== undefined) await this.resumeGate
    if (this.resumeError !== undefined) throw this.resumeError
    const native = this.runtime.newSession(request.externalSessionId)
    this.owned.add(native)
    if (this.onResume !== undefined) await this.onResume()
    return native
  }

  onClosed(listener: (failure: RuntimeFailure | undefined) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.closeGate) await this.closeGate
    this.runtime.connectionClosed()
    this.releaseOwned()
    this.emitClosed(undefined)
  }

  /** Simulate the harness process dying. */
  crash(): void {
    if (this.closed) return
    this.closed = true
    this.runtime.connectionClosed()
    this.releaseOwned()
    this.emitClosed({ code: 'RUNTIME_EXITED', message: 'test-injected connection crash' })
  }

  private releaseOwned(): void {
    for (const session of [...this.owned]) {
      this.owned.delete(session)
      this.runtime.sessionReleased(session)
    }
  }

  private emitClosed(failure: RuntimeFailure | undefined): void {
    for (const listener of [...this.listeners]) listener(failure)
  }
}

class FakeRuntime implements AgentRuntimePort {
  readonly id = brandId<RuntimeId>('fake')
  capabilities = CAPABILITIES
  readonly resumeStrategy: ResumeStrategy = 'resume'
  readonly connections: FakeConnection[] = []
  readonly nativeCloses: ExternalSessionId[] = []
  readonly prompts: NativeTurn[] = []
  connectCalls = 0
  connectGate: Promise<void> | undefined
  onConnect: ((connection: FakeConnection) => void) | undefined
  turnHandler: (turn: NativeTurn) => Promise<TurnOutcome> | TurnOutcome = () => ({ kind: 'completed' })
  private liveConnectionCount = 0
  private readonly trackedSessions = new Set<FakeNativeSession>()

  get liveConnections(): number {
    return this.liveConnectionCount
  }

  get liveSessions(): number {
    return this.trackedSessions.size
  }

  probe(): Promise<AgentProbe> {
    return Promise.resolve({
      definitionId: AGENT_DEFINITION.id,
      reachable: true,
      auth: 'unknown',
      problems: [],
    })
  }

  async connect(): Promise<RuntimeConnection> {
    this.connectCalls += 1
    if (this.connectGate !== undefined) await this.connectGate
    const connection = new FakeConnection(this)
    connection.capabilities = this.capabilities
    this.connections.push(connection)
    this.liveConnectionCount += 1
    this.onConnect?.(connection)
    return connection
  }

  newSession(externalSessionId?: ExternalSessionId): FakeNativeSession {
    const session = new FakeNativeSession(this, externalSessionId)
    this.trackedSessions.add(session)
    return session
  }

  connectionClosed(): void {
    this.liveConnectionCount -= 1
  }

  sessionReleased(session: FakeNativeSession): void {
    this.trackedSessions.delete(session)
  }
}

class MemoryBindingStore implements BindingStore {
  private readonly bindings = new Map<RuntimeSessionId, RuntimeBinding>()
  putError: RuntimeError | undefined

  seed(binding: RuntimeBinding): void {
    this.bindings.set(binding.sessionId, binding)
  }

  peek(sessionId: RuntimeSessionId): RuntimeBinding | undefined {
    return this.bindings.get(sessionId)
  }

  get(sessionId: RuntimeSessionId): Promise<RuntimeBinding | undefined> {
    return Promise.resolve(this.bindings.get(sessionId))
  }

  list(): Promise<readonly RuntimeBinding[]> {
    return Promise.resolve([...this.bindings.values()])
  }

  put(binding: RuntimeBinding, expectedRevision: number | undefined): Promise<void> {
    if (this.putError !== undefined) return Promise.reject(this.putError)
    const existing = this.bindings.get(binding.sessionId)
    const conflict = (message: string): RuntimeError =>
      new RuntimeError('CONFLICT', message, { details: { sessionId: binding.sessionId } })
    if (expectedRevision === undefined) {
      if (existing !== undefined || binding.revision !== 0) {
        return Promise.reject(conflict(`insert conflict for ${binding.sessionId}`))
      }
    } else {
      if (existing === undefined || existing.revision !== expectedRevision) {
        return Promise.reject(conflict(`revision conflict for ${binding.sessionId}`))
      }
      if (binding.revision !== expectedRevision + 1) {
        return Promise.reject(conflict(`bad revision for ${binding.sessionId}`))
      }
    }
    this.bindings.set(binding.sessionId, binding)
    return Promise.resolve()
  }
}

const AGENT_DEFINITION: AgentDefinition = {
  id: brandId<AgentDefinitionId>('agent-1'),
  displayName: 'Fake Agent',
  runtimeId: brandId<RuntimeId>('fake'),
  launch: { command: 'fake-harness', args: [] },
}

function testHost(): HostServices {
  let counter = 0
  return {
    clock: { now: () => 1_700_000_000_000 },
    ids: { mint: (prefix: string) => `${prefix}-${(counter += 1)}` },
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
  }
}

const schemaValidator = { compile: (): CompiledSchema => () => ({ valid: true as const }) }

function makeService(
  options: { runtime?: FakeRuntime; bindings?: MemoryBindingStore; cancelGraceMs?: number } = {},
): {
  service: RuntimeService
  runtime: FakeRuntime
  bindings: MemoryBindingStore
} {
  const runtime = options.runtime ?? new FakeRuntime()
  const bindings = options.bindings ?? new MemoryBindingStore()
  const service = createRuntimeService({
    runtimes: [runtime],
    agents: {
      list: () => [AGENT_DEFINITION],
      get: (id) => (id === AGENT_DEFINITION.id ? AGENT_DEFINITION : undefined),
    },
    bindings,
    host: testHost(),
    schemaValidator,
    ...(options.cancelGraceMs === undefined ? {} : { cancelGraceMs: options.cancelGraceMs }),
  })
  return { service, runtime, bindings }
}

function createRequest(sessionId?: RuntimeSessionId): CreateSessionRequest {
  return {
    agentId: AGENT_DEFINITION.id,
    cwd: '/work',
    ...(sessionId === undefined ? {} : { sessionId }),
  }
}

function seededBinding(sessionId: string): RuntimeBinding {
  return {
    sessionId: brandId<RuntimeSessionId>(sessionId),
    runtimeId: brandId<RuntimeId>('fake'),
    agentDefinitionId: AGENT_DEFINITION.id,
    externalSessionId: brandId<ExternalSessionId>(`ext-${sessionId}`),
    cwd: '/work',
    resumeStrategy: 'resume',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
  }
}

interface SessionEvents {
  states: SessionState[]
  turnOutcomes: TurnOutcome[]
}

function watchEvents(session: RuntimeSessionHandle): SessionEvents {
  const events: SessionEvents = { states: [], turnOutcomes: [] }
  session.subscribe((envelope) => {
    const event = envelope.event
    if (event.type === 'session.state') events.states.push(event.state)
    if (event.type === 'turn.ended') events.turnOutcomes.push(event.outcome)
  })
  return events
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createSession failure rollback', () => {
  it('leaves no session, binding, or live resources when native creation fails', async () => {
    const { service, runtime, bindings } = makeService()
    runtime.onConnect = (connection) => {
      connection.createError = new RuntimeError('RUNTIME_FAILED', 'native create failed')
    }
    await expect(service.createSession(createRequest())).rejects.toMatchObject({ code: 'RUNTIME_FAILED' })
    expect(service.getSession(brandId<RuntimeSessionId>('session-1'))).toBeUndefined()
    expect(bindings.peek(brandId<RuntimeSessionId>('session-1'))).toBeUndefined()
    expect(runtime.liveConnections).toBe(0)
    expect(runtime.liveSessions).toBe(0)
  })

  it('leaves no live session when the binding store rejects the insert', async () => {
    const { service, runtime, bindings } = makeService()
    bindings.putError = new RuntimeError('INTERNAL', 'store down')
    const sessionId = brandId<RuntimeSessionId>('s-put')
    await expect(service.createSession(createRequest(sessionId))).rejects.toMatchObject({ code: 'INTERNAL' })
    expect(service.getSession(sessionId)).toBeUndefined()
    expect(runtime.connections).toHaveLength(1)
    expect(runtime.connections[0]?.closed).toBe(true)
    expect(bindings.peek(sessionId)).toBeUndefined()
  })

  it('rejects a duplicate id while the first create is still in flight', async () => {
    const { service, runtime } = makeService()
    const gate = deferred()
    runtime.connectGate = gate.promise
    const sessionId = brandId<RuntimeSessionId>('s-dup')
    const first = service.createSession(createRequest(sessionId))
    await waitFor(() => runtime.connectCalls === 1)
    await expect(service.createSession(createRequest(sessionId))).rejects.toMatchObject({ code: 'CONFLICT' })
    gate.resolve()
    await first
    expect(service.getSession(sessionId)).toBeDefined()
  })
})

describe('close/detach races', () => {
  it('close is idempotent under concurrent calls', async () => {
    const { service, runtime, bindings } = makeService()
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-close2')))
    await Promise.all([session.close(), session.close(), session.close()])
    expect(runtime.nativeCloses).toHaveLength(1)
    expect(session.snapshot().state).toBe('closed')
    expect(bindings.peek(session.id)?.status).toBe('closed')
  })

  it('detach during an in-flight attach waits, then releases the connection', async () => {
    const { service, runtime, bindings } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-detach')
    bindings.seed(seededBinding('s-detach'))
    const gate = deferred()
    runtime.onConnect = (connection) => {
      connection.resumeGate = gate.promise
    }
    const resumePromise = service.resumeSession(sessionId, { attach: 'eager' })
    const connection = await waitForConnection(runtime)
    await waitFor(() => connection.resumeCalls === 1)
    const handle = service.getSession(sessionId)
    expect(handle).toBeDefined()
    const detachPromise = handle!.detach()
    gate.resolve()
    await resumePromise
    await detachPromise
    expect(runtime.connections).toHaveLength(1)
    expect(connection.closed).toBe(true)
    expect(runtime.nativeCloses).toHaveLength(0)
    expect(handle!.snapshot().state).toBe('detached')
    expect(bindings.peek(sessionId)?.status).toBe('active')
  })

  it('close during an in-flight attach closes the native session and the binding', async () => {
    const { service, runtime, bindings } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-close-attach')
    bindings.seed(seededBinding('s-close-attach'))
    const gate = deferred()
    runtime.onConnect = (connection) => {
      connection.resumeGate = gate.promise
    }
    const resumePromise = service.resumeSession(sessionId, { attach: 'eager' })
    const connection = await waitForConnection(runtime)
    await waitFor(() => connection.resumeCalls === 1)
    const closePromise = service.getSession(sessionId)!.close()
    gate.resolve()
    await resumePromise
    await closePromise
    expect(runtime.nativeCloses).toHaveLength(1)
    expect(service.getSession(sessionId)!.snapshot().state).toBe('closed')
    expect(bindings.peek(sessionId)?.status).toBe('closed')
  })

  it('resume after close fails closed without touching the runtime', async () => {
    const { service, runtime } = makeService()
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-reclose')))
    await session.close()
    const connections = runtime.connections.length
    await expect(service.resumeSession(session.id, { attach: 'eager' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    expect(runtime.connections).toHaveLength(connections)
  })

  it('concurrent eager resumes share one connection and one attach', async () => {
    const { service, runtime, bindings } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-dupresume')
    bindings.seed(seededBinding('s-dupresume'))
    const gate = deferred()
    runtime.connectGate = gate.promise
    const first = service.resumeSession(sessionId, { attach: 'eager' })
    const second = service.resumeSession(sessionId, { attach: 'eager' })
    await waitFor(() => runtime.connectCalls === 1)
    gate.resolve()
    const [a, b] = await Promise.all([first, second])
    expect(b).toBe(a)
    expect(runtime.connections).toHaveLength(1)
    expect(runtime.connections[0]?.resumeCalls).toBe(1)
  })
})

describe('connection loss during attach', () => {
  it('a crash mid-resume fails the attach instead of idling on a dead connection', async () => {
    const { service, runtime, bindings } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-crash-resume')
    bindings.seed(seededBinding('s-crash-resume'))
    const gate = deferred()
    runtime.onConnect = (connection) => {
      connection.resumeGate = gate.promise
    }
    const resumePromise = service.resumeSession(sessionId, { attach: 'eager' })
    const connection = await waitForConnection(runtime)
    await waitFor(() => connection.resumeCalls === 1)
    connection.crash()
    gate.resolve()
    await expect(resumePromise).rejects.toMatchObject({ code: 'RUNTIME_EXITED' })
    const session = service.getSession(sessionId)
    expect(session?.snapshot().state).toBe('detached')
    expect(connection.closed).toBe(true)
    // The orphaned native session was closed best-effort; the binding stays
    // active so a later resume can retry.
    expect(runtime.nativeCloses).toHaveLength(1)
    expect(bindings.peek(sessionId)?.status).toBe('active')
  })

  it('a crash mid-create fails the create and drops the session', async () => {
    const { service, runtime, bindings } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-crash-create')
    const gate = deferred()
    runtime.onConnect = (connection) => {
      connection.createGate = gate.promise
    }
    const createPromise = service.createSession(createRequest(sessionId))
    const connection = await waitForConnection(runtime)
    await waitFor(() => connection.createCalls === 1)
    connection.crash()
    gate.resolve()
    await expect(createPromise).rejects.toMatchObject({ code: 'RUNTIME_EXITED' })
    expect(service.getSession(sessionId)).toBeUndefined()
    expect(connection.closed).toBe(true)
    expect(runtime.nativeCloses).toHaveLength(1)
    // The binding was persisted before the attach finished; it stays active
    // and a later resume resolves it (or marks it unrecoverable on NOT_FOUND).
    expect(bindings.peek(sessionId)?.status).toBe('active')
  })
})

describe('lifecycle ordering', () => {
  it('keeps closing terminal when a pending cancellation times out', async () => {
    const { service, runtime } = makeService({ cancelGraceMs: 10 })
    const session = await service.createSession(createRequest())
    const events = watchEvents(session)
    runtime.turnHandler = () => deferred<TurnOutcome>().promise
    await session.submit([{ type: 'text', text: 'running' }])
    await Promise.all([session.cancel(), session.close()])
    expect(events.states).toEqual(['running', 'closing', 'closed'])
    expect(events.turnOutcomes).toEqual([{ kind: 'cancelled' }])
    expect(runtime.nativeCloses).toHaveLength(1)
  })

  it('rejects stale configuration results after a crash', async () => {
    const { service, runtime } = makeService()
    const session = await service.createSession(createRequest())
    const pending = session.setConfigOption('model', 'fast')
    runtime.connections[0]!.crash()
    await expect(pending).rejects.toMatchObject({ code: 'INVALID_STATE' })
    await service.dispose()
  })

  it('retries a submission from the detached notification of a failed eager attach', async () => {
    const { service, runtime, bindings } = makeService()
    const binding = seededBinding('retry')
    bindings.seed(binding)
    const session = await service.resumeSession(binding.sessionId, { attach: 'lazy' })
    runtime.onConnect = (connection) => {
      connection.resumeError = new RuntimeError('AUTH_REQUIRED', 'login')
      runtime.onConnect = undefined
    }
    const unsubscribe = session.subscribe(({ event }) => {
      if (event.type === 'session.state' && event.state === 'detached') {
        unsubscribe()
        void session.submit([{ type: 'text', text: 'retry' }])
      }
    })
    await expect(session.attach()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    await session.whenIdle()
    expect(runtime.prompts).toHaveLength(1)
    await service.dispose()
  })

  it.each(['dispose', 'detach', 'close', 'attach'] as const)(
    '%s waits for asynchronous transport cleanup after a cancel timeout',
    async (operation) => {
      const { service, runtime } = makeService({ cancelGraceMs: 10 })
      const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('slow-timeout')))
      const gate = deferred()
      runtime.connections[0]!.closeGate = gate.promise
      runtime.turnHandler = () => deferred<TurnOutcome>().promise
      await session.submit([{ type: 'text', text: 'running' }])
      await session.cancel()
      expect(session.snapshot()).toMatchObject({ state: 'detached', execution: 'unknown' })
      const pending = operation === 'dispose' ? service.dispose() : session[operation]()
      const first = await Promise.race([
        pending.then(() => 'completed'),
        new Promise((resolve) => setTimeout(() => resolve('waiting'), 0)),
      ])
      expect(first).toBe('waiting')
      expect(runtime.liveConnections).toBe(1)
      expect(runtime.connectCalls).toBe(1)
      gate.resolve()
      await pending
      await service.dispose()
      expect(runtime.liveConnections).toBe(0)
    },
  )

  it('does not resume old queued input when a prompt resolves just before a crash', async () => {
    const { service, runtime } = makeService()
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('late-crash')))
    const prompt = deferred<TurnOutcome>()
    runtime.turnHandler = () => prompt.promise
    await session.submit([{ type: 'text', text: 'first' }])
    const old = await session.submit([{ type: 'text', text: 'queued' }])
    prompt.resolve({ kind: 'completed' })
    runtime.connections[0]!.crash()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(runtime.connectCalls).toBe(1)
    expect(session.snapshot().queued.map((item) => item.id)).toEqual([old.inputId])
    await service.dispose()
  })

  it('ignores late events and cancels permission requests from a previous connection', async () => {
    const { service, runtime } = makeService()
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('old-sink')))
    const sink = runtime.connections[0]!.createRequests[0]!.sink
    await session.detach()
    await session.attach()
    const events: string[] = []
    session.subscribe(({ event }) => events.push(event.type))
    sink.emit({ type: 'config.updated', options: [] })
    const permission = sink.requestPermission({ options: [] }, new AbortController().signal)
    expect(events).toEqual([])
    await expect(permission).resolves.toEqual({ kind: 'cancelled' })
    await service.dispose()
  })
})

describe('dispose', () => {
  it('never connects when prepareTools completes during disposal', async () => {
    const { service, runtime, bindings } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-dispose-prepare')
    const entered = deferred()
    const release = deferred()
    const creating = service.createSession({
      ...createRequest(sessionId),
      prepareTools: async () => {
        entered.resolve()
        await release.promise
      },
    })
    await entered.promise
    const disposing = service.dispose()
    release.resolve()
    await expect(creating).rejects.toMatchObject({ code: 'INVALID_STATE' })
    await disposing
    expect(runtime.connectCalls).toBe(0)
    expect(runtime.liveConnections).toBe(0)
    expect(bindings.peek(sessionId)).toBeUndefined()
  })

  it('suppresses pending reattachment when disposal starts during detach', async () => {
    const { service, runtime } = makeService()
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-dispose-detach')))
    const connection = await waitForConnection(runtime)
    const gate = deferred()
    connection.closeGate = gate.promise
    const detaching = session.detach()
    await waitFor(() => connection.closed)
    await session.submit([{ type: 'text', text: 'pending' }])
    const disposing = service.dispose()
    await expect(session.submit([{ type: 'text', text: 'late' }])).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    gate.resolve()
    await Promise.all([detaching, disposing])
    expect(runtime.connectCalls).toBe(1)
    expect(runtime.liveConnections).toBe(0)
    expect(runtime.prompts).toHaveLength(0)
  })

  it('detaches an in-flight create instead of leaking the connection', async () => {
    const { service, runtime } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-dispose-create')
    const gate = deferred()
    runtime.connectGate = gate.promise
    const createPromise = service.createSession(createRequest(sessionId))
    await waitFor(() => runtime.connectCalls === 1)
    // A provisional create is hidden from getSession until committed.
    expect(service.getSession(sessionId)).toBeUndefined()
    const disposePromise = service.dispose()
    gate.resolve()
    await createPromise
    await disposePromise
    // The service is disposed: snapshot() now throws; the leak invariant is
    // observable on the connection itself.
    expect(runtime.connections[0]?.closed).toBe(true)
    expect(runtime.liveConnections).toBe(0)
    await expect(
      service.createSession(createRequest(brandId<RuntimeSessionId>('s-after'))),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' })
  })

  it('detaches an in-flight eager resume instead of leaking the connection', async () => {
    const { service, runtime, bindings } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-dispose-resume')
    bindings.seed(seededBinding('s-dispose-resume'))
    const gate = deferred()
    runtime.connectGate = gate.promise
    const resumePromise = service.resumeSession(sessionId, { attach: 'eager' })
    await waitFor(() => runtime.connectCalls === 1)
    const events = watchEvents(service.getSession(sessionId)!)
    const disposePromise = service.dispose()
    gate.resolve()
    await resumePromise
    await disposePromise
    expect(events.states.at(-1)).toBe('detached')
    expect(runtime.connections[0]?.closed).toBe(true)
    expect(bindings.peek(sessionId)?.status).toBe('active')
  })
})

describe('turn interruption', () => {
  it('close during a running turn cancels it and closes everything', async () => {
    const { service, runtime, bindings } = makeService()
    runtime.turnHandler = (turn) =>
      new Promise<TurnOutcome>((resolve) => {
        turn.signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
      })
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-turn-close')))
    const events = watchEvents(session)
    const submitted = session.submit([{ type: 'text', text: 'hi' }])
    await waitFor(() => events.states.includes('running'))
    await session.close()
    await submitted
    expect(events.turnOutcomes).toContainEqual({ kind: 'cancelled' })
    expect(session.snapshot().state).toBe('closed')
    expect(runtime.nativeCloses).toHaveLength(1)
    expect(bindings.peek(session.id)?.status).toBe('closed')
  })

  it.each([true, false])('restarts after a slow detach only for fresh demand (submit=%s)', async (submit) => {
    const { service, runtime } = makeService()
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-slow-detach')))
    const connection = await waitForConnection(runtime)
    const gate = deferred()
    connection.closeGate = gate.promise
    runtime.turnHandler = () => deferred<TurnOutcome>().promise
    await session.submit([{ type: 'text', text: 'running' }])
    const old = await session.submit([{ type: 'text', text: 'old' }])
    const detaching = session.detach()
    await waitFor(() => connection.closed)
    runtime.turnHandler = () => ({ kind: 'completed' })
    const fresh = submit ? await session.submit([{ type: 'text', text: 'fresh' }]) : undefined
    expect(runtime.connectCalls).toBe(1)
    gate.resolve()
    await detaching
    if (fresh) {
      await waitFor(() => runtime.prompts.length === 3, 1000)
      expect(runtime.prompts.slice(1).map((turn) => turn.items[0]?.id)).toEqual([old.inputId, fresh.inputId])
      expect(runtime.connectCalls).toBe(2)
    } else {
      expect(session.snapshot().state).toBe('detached')
      expect(session.snapshot().queued.map((item) => item.id)).toEqual([old.inputId])
      expect(runtime.connectCalls).toBe(1)
    }
    await service.dispose()
    expect(runtime.liveConnections).toBe(0)
  })

  it('detach during a running turn cancels it but keeps the binding active', async () => {
    const { service, runtime, bindings } = makeService()
    runtime.turnHandler = (turn) =>
      new Promise<TurnOutcome>((resolve) => {
        turn.signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
      })
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-turn-detach')))
    const events = watchEvents(session)
    const submitted = session.submit([{ type: 'text', text: 'hi' }])
    await waitFor(() => events.states.includes('running'))
    await session.detach()
    await submitted
    expect(events.turnOutcomes).toContainEqual({ kind: 'cancelled' })
    expect(session.snapshot().state).toBe('detached')
    expect(runtime.nativeCloses).toHaveLength(0)
    expect(bindings.peek(session.id)?.status).toBe('active')
  })
})

async function waitForConnection(runtime: FakeRuntime): Promise<FakeConnection> {
  await waitFor(() => runtime.connections.length > 0)
  return runtime.connections[0] as FakeConnection
}

// ---------------------------------------------------------------------------
// WP4: instructions, prepareTools, execution boundary
// ---------------------------------------------------------------------------

function instructionCaps(): AgentCapabilities {
  return { ...CAPABILITIES, session: { ...CAPABILITIES.session, systemPromptAppend: SUPPORTED } }
}

const INSTRUCTIONS = { version: 'v1', text: 'Be the bridge.' }

describe('session instructions', () => {
  it('persists only the version and forwards the text at native create', async () => {
    const { service, runtime, bindings } = makeService()
    runtime.capabilities = instructionCaps()
    const sessionId = brandId<RuntimeSessionId>('s-inst')
    await service.createSession({ ...createRequest(sessionId), instructions: INSTRUCTIONS })
    const binding = bindings.peek(sessionId)
    expect(binding?.instructionsVersion).toBe('v1')
    expect(JSON.stringify(binding)).not.toContain('Be the bridge.')
    const request = runtime.connections[0]?.createRequests[0]
    expect(request?.instructions).toEqual(INSTRUCTIONS)
  })

  it('refuses instructions the harness cannot apply, before the session RPC', async () => {
    const { service, runtime } = makeService()
    // CAPABILITIES has no systemPromptAppend → fail closed.
    const sessionId = brandId<RuntimeSessionId>('s-inst-no')
    await expect(
      service.createSession({ ...createRequest(sessionId), instructions: INSTRUCTIONS }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    expect(runtime.connections[0]?.createCalls).toBe(0)
    expect(service.getSession(sessionId)).toBeUndefined()
  })

  it('rejects empty instruction fields', async () => {
    const { service, runtime } = makeService()
    runtime.capabilities = instructionCaps()
    await expect(
      service.createSession({ ...createRequest(), instructions: { version: ' ', text: 'x' } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(
      service.createSession({ ...createRequest(), instructions: { version: 'v', text: '  ' } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(runtime.connectCalls).toBe(0)
  })

  it('cold resume requires the recorded version and re-sends the text', async () => {
    const { service, runtime, bindings } = makeService()
    runtime.capabilities = instructionCaps()
    const seeded = { ...seededBinding('s-inst-cold'), instructionsVersion: 'v1' }
    bindings.seed(seeded)

    await expect(
      service.resumeSession(seeded.sessionId, {
        attach: 'lazy',
        instructions: { version: 'v2', text: 'Be the bridge.' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(service.resumeSession(seeded.sessionId, { attach: 'lazy' })).rejects.toMatchObject({
      code: 'CONFLICT',
    })

    const resumed = await service.resumeSession(seeded.sessionId, {
      attach: 'lazy',
      instructions: INSTRUCTIONS,
    })
    expect(resumed.id).toBe(seeded.sessionId)
    expect(resumed.snapshot().state).toBe('detached')
    await resumed.attach()
    const request = runtime.connections[0]?.resumeRequests[0]
    expect(request?.instructions).toEqual(INSTRUCTIONS)
    expect(bindings.peek(seeded.sessionId)?.instructionsVersion).toBe('v1')
  })

  it('refuses instructions on a cold resume when the binding has none', async () => {
    const { service, bindings } = makeService()
    const seeded = seededBinding('s-inst-unexpected')
    bindings.seed(seeded)
    await expect(
      service.resumeSession(seeded.sessionId, { attach: 'lazy', instructions: INSTRUCTIONS }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('rejects conflicting live instructions but accepts the retained copy', async () => {
    const { service, runtime } = makeService()
    runtime.capabilities = instructionCaps()
    const sessionId = brandId<RuntimeSessionId>('s-inst-live')
    const session = await service.createSession({
      ...createRequest(sessionId),
      instructions: INSTRUCTIONS,
    })
    await expect(
      service.resumeSession(sessionId, {
        instructions: { version: 'v1', text: 'Different text.' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(
      service.resumeSession(sessionId, { instructions: { version: 'v9', text: 'Be the bridge.' } }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    const same = await service.resumeSession(sessionId, { instructions: INSTRUCTIONS })
    expect(same.id).toBe(session.id)
  })
})

describe('prepareTools composition', () => {
  it('publishes staged child events in order only after committing the replacement', async () => {
    const { service, runtime } = makeService()
    const session = await service.createSession(createRequest())
    const gate = deferred()
    runtime.onConnect = (connection) => {
      connection.createGate = gate.promise
    }
    const seen: string[] = []
    session.subscribe(({ event, replay }) => {
      if (event.type === 'child-session.updated') seen.push(event.child.id + (replay ? ':replay' : ''))
    })
    const replacement = session.refreshBlankSession({ allowEmpty: true })
    await waitFor(() => runtime.connections[1]?.createCalls === 1)
    const sink = runtime.connections[1]!.createRequests[0]!.sink
    sink.emit(childSnapshot('one'), { replay: true })
    sink.emit(childSnapshot('two'))
    expect(seen).toEqual([])
    gate.resolve()
    await replacement
    sink.emit(childSnapshot('three'))
    expect(seen).toEqual(['one:replay', 'two', 'three'])
    expect(session.snapshot().canRefreshBlankSession).toBe(false)
    expect(runtime.liveConnections).toBe(1)
    await service.dispose()
  })

  it.each(['abort', 'overflow', 'conflict', 'old-child'])(
    'discards replacement events and preserves the original binding on %s',
    async (mode) => {
      const { service, runtime, bindings } = makeService()
      const session = await service.createSession(createRequest())
      const original = session.snapshot().binding
      const gate = deferred()
      runtime.onConnect = (connection) => {
        connection.createGate = gate.promise
      }
      const controller = new AbortController()
      const replacement = session.refreshBlankSession({ allowEmpty: true, signal: controller.signal })
      await waitFor(() => runtime.connections[1]?.createCalls === 1)
      const request = runtime.connections[1]!.createRequests[0]!
      expect(request.signal).toBe(controller.signal)
      const seen: string[] = []
      session.subscribe(({ event }) => {
        if (event.type === 'child-session.updated') seen.push(event.child.id)
      })
      request.sink.emit(childSnapshot('staged'))
      if (mode === 'abort') controller.abort()
      if (mode === 'overflow') {
        for (let i = 0; i < 1024; i++) request.sink.emit(childSnapshot('overflow'))
      }
      if (mode === 'conflict') bindings.putError = new RuntimeError('CONFLICT', 'revision changed')
      if (mode === 'old-child') runtime.connections[0]!.createRequests[0]!.sink.emit(childSnapshot('old'))
      gate.resolve()
      await expect(replacement).rejects.toThrow()
      expect(seen).toEqual(mode === 'old-child' ? ['old'] : [])
      expect(session.snapshot().binding).toEqual(original)
      expect(runtime.liveConnections).toBe(1)
      await service.dispose()
    },
  )

  it('refuses a replacement that silently ignores a config write', async () => {
    const { service, runtime } = makeService()
    const create = runtime.newSession.bind(runtime)
    let currentValue = 'smart'
    runtime.newSession = () =>
      Object.assign(create(), {
        configOptions: [{ id: 'model', name: 'Model', currentValue, values: [] }],
      })
    const session = await service.createSession(createRequest())
    currentValue = 'fast'
    await expect(session.refreshBlankSession({ allowEmpty: true })).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    expect(session.configOptions()[0]?.currentValue).toBe('smart')
    expect(runtime.liveConnections).toBe(1)
    await service.dispose()
  })

  it('keeps the original connection usable if blank replacement cannot expose tools', async () => {
    const { service, runtime } = makeService()
    const session = await service.createSession(createRequest())
    const original = session.snapshot().binding
    await expect(session.refreshBlankSession()).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    expect(session.snapshot().binding).toEqual(original)
    expect(runtime.liveConnections).toBe(1)
    await session.submit([{ type: 'text', text: 'first' }])
    await session.whenIdle()
    expect(runtime.prompts).toHaveLength(1)
    await service.dispose()
  })

  it('exposes attached tools to the provisional session and cleans up on failure', async () => {
    const { service, runtime } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-prep')
    const contributor = service.tools.contributor(brandId<ToolContributorId>('prep-contrib'))
    const { toolId } = contributor.register(
      {
        name: brandId<ContributedToolName>('prep-tool'),
        description: 'prepared',
        inputSchema: { type: 'object', properties: {} },
      },
      async () => ({ content: [] }),
    )
    let attachedInsideHook = false
    await expect(
      service.createSession({
        ...createRequest(sessionId),
        prepareTools: async (id) => {
          expect(id).toBe(sessionId)
          await contributor.attach(id, toolId)
          attachedInsideHook = contributor.list(id).length === 1
          throw new Error('prepare failed')
        },
      }),
    ).rejects.toThrow('prepare failed')
    expect(attachedInsideHook).toBe(true)
    // Provisional session discarded; grants and attachments voided.
    expect(service.getSession(sessionId)).toBeUndefined()
    expect(contributor.list(sessionId)).toHaveLength(0)
    expect(runtime.liveConnections).toBe(0)
    await expect(service.resumeSession(sessionId)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('rejects UNSUPPORTED when prepareTools attaches tools without an exposure port', async () => {
    // makeService wires no ToolExposurePort: attached tools would silently
    // stay `unavailable` — the create must fail closed instead.
    const { service, runtime } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-prep-noport')
    const contributor = service.tools.contributor(brandId<ToolContributorId>('prep-contrib-noport'))
    const { toolId } = contributor.register(
      {
        name: brandId<ContributedToolName>('prep-tool-noport'),
        description: 'prepared',
        inputSchema: { type: 'object', properties: {} },
      },
      async () => ({ content: [] }),
    )
    await expect(
      service.createSession({
        ...createRequest(sessionId),
        prepareTools: async (id) => {
          await contributor.attach(id, toolId)
        },
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    expect(service.getSession(sessionId)).toBeUndefined()
    expect(contributor.list(sessionId)).toHaveLength(0)
    expect(runtime.liveConnections).toBe(0)
  })

  it('hides the provisional session from concurrent resume and getSession', async () => {
    const { service } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-pending')
    const gate = deferred()
    const seen: { get: RuntimeSessionHandle | undefined; resume: string | undefined } = {
      get: undefined,
      resume: undefined,
    }
    const create = service.createSession({
      ...createRequest(sessionId),
      prepareTools: async () => {
        seen.get = service.getSession(sessionId)
        try {
          await service.resumeSession(sessionId)
        } catch (error) {
          seen.resume = error instanceof RuntimeError ? error.code : 'other'
        }
        await gate.promise
      },
    })
    gate.resolve()
    await create
    expect(seen.get).toBeUndefined()
    expect(seen.resume).toBe('INVALID_STATE')
    expect(service.getSession(sessionId)).toBeDefined()
  })
})

describe('execution boundary', () => {
  it('starts idle, reports running, and confirms on native completion', async () => {
    const { service } = makeService()
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-exec')))
    expect(session.snapshot().execution).toBe('idle')
    const ended: { outcome: TurnOutcome; execution?: string }[] = []
    session.subscribe((envelope) => {
      const event = envelope.event
      if (event.type === 'turn.ended') {
        ended.push({ outcome: event.outcome, execution: event.execution })
      }
    })
    await session.submit([{ type: 'text', text: 'hi' }])
    await session.whenIdle()
    expect(session.snapshot().execution).toBe('confirmed')
    expect(ended).toEqual([{ outcome: { kind: 'completed' }, execution: 'confirmed' }])
  })

  it('requestCancel: cancel-requested → confirmed when the harness acks', async () => {
    const { service, runtime } = makeService()
    runtime.turnHandler = (turn) =>
      new Promise<TurnOutcome>((resolve) => {
        turn.signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
      })
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-exec-rc')))
    await session.submit([{ type: 'text', text: 'hi' }])
    await waitFor(() => session.snapshot().state === 'running')
    session.requestCancel()
    expect(session.snapshot().execution).toBe('cancel-requested')
    await session.whenIdle()
    expect(session.snapshot().execution).toBe('confirmed')
  })

  it.each(['crash', 'cancel timeout'] as const)(
    'replays input submitted synchronously from turn.ended after %s',
    async (cause) => {
      const { service, runtime } = makeService({ cancelGraceMs: 30 })
      const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-reentrant')))
      runtime.turnHandler = () => deferred<TurnOutcome>().promise
      const first = await session.submit([{ type: 'text', text: 'running' }])
      runtime.turnHandler = () => ({ kind: 'completed' })
      let replacement: ReturnType<typeof session.submit> | undefined
      session.subscribe(({ event }) => {
        if (event.type === 'turn.ended' && event.execution === 'unknown') {
          replacement = session.submit([{ type: 'text', text: 'replacement' }])
        }
      })
      if (cause === 'crash') runtime.connections[0]!.crash()
      else session.requestCancel()
      await waitFor(() => replacement !== undefined)
      const receipt = await replacement
      await waitFor(() => session.snapshot().state === 'idle', 1000)
      expect(runtime.prompts.map((turn) => turn.items[0]?.id)).toEqual([first.inputId, receipt?.inputId])
      expect(session.snapshot().queued).toEqual([])
      expect(runtime.connectCalls).toBe(2)
      await service.dispose()
      expect(runtime.liveConnections).toBe(0)
    },
  )

  it('forced close after the grace reports unknown, even for a cancelled outcome', async () => {
    const { service, runtime } = makeService({ cancelGraceMs: 30 })
    // The harness never settles the prompt — cancel ack never arrives.
    runtime.turnHandler = () => new Promise<TurnOutcome>(() => {})
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-exec-f')))
    const events = watchEvents(session)
    await session.submit([{ type: 'text', text: 'hi' }])
    await waitFor(() => session.snapshot().state === 'running')
    const queued = await session.submit([{ type: 'text', text: 'already queued' }])
    session.requestCancel()
    expect(session.snapshot().execution).toBe('cancel-requested')
    await waitFor(() => session.snapshot().state === 'detached')
    expect(session.snapshot().execution).toBe('unknown')
    expect(session.snapshot().queued.map((item) => item.id)).toEqual([queued.inputId])
    expect(runtime.connectCalls).toBe(1)
    expect(events.turnOutcomes).toContainEqual({ kind: 'cancelled' })
    expect(runtime.connections[0]?.closed).toBe(true)
  })

  it('transport loss during a turn reports unknown', async () => {
    const { service, runtime } = makeService()
    runtime.turnHandler = () => new Promise<TurnOutcome>(() => {})
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-exec-x')))
    await session.submit([{ type: 'text', text: 'hi' }])
    await waitFor(() => session.snapshot().state === 'running')
    const queued = await session.submit([{ type: 'text', text: 'already queued' }])
    runtime.connections[0]?.crash()
    await waitFor(() => session.snapshot().state === 'detached')
    expect(session.snapshot().execution).toBe('unknown')
    expect(session.snapshot().queued.map((item) => item.id)).toEqual([queued.inputId])
    expect(runtime.connectCalls).toBe(1)
  })

  it('re-initiating cancel on the same turn is a no-op', async () => {
    const { service, runtime } = makeService({ cancelGraceMs: 30 })
    runtime.turnHandler = () => new Promise<TurnOutcome>(() => {})
    const session = await service.createSession(createRequest(brandId<RuntimeSessionId>('s-exec-d')))
    await session.submit([{ type: 'text', text: 'hi' }])
    await waitFor(() => session.snapshot().state === 'running')
    session.requestCancel()
    expect(session.snapshot().execution).toBe('cancel-requested')
    // A second initiation is a no-op on the same turn.
    session.requestCancel()
    await waitFor(() => session.snapshot().state === 'detached')
    expect(session.snapshot().execution).toBe('unknown')
  })
})

describe('manageCache seam', () => {
  it('always rejects UNSUPPORTED until cache management is negotiated', async () => {
    const { service } = makeService()
    await expect(async () => {
      await service.manageCache({ action: 'keep-alive' })
    }).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
  })
})

// ---------------------------------------------------------------------------
// ADR-0016: harness-owned child sessions — permission lifecycle + cancellation
// ---------------------------------------------------------------------------

function childCaps(): AgentCapabilities {
  return {
    ...caps(),
    session: { ...caps().session, childSessions: SUPPORTED },
  }
}

function childSnapshot(id: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'child-session.updated' as const,
    child: {
      id: brandId<ExternalSessionId>(id),
      activity: 'running',
      cancellable: true,
      ...extra,
    } as never,
  }
}

describe('harness-owned child sessions (ADR-0016)', () => {
  async function sessionWithChild(options: { cancellable?: boolean } = {}) {
    const { service, runtime } = makeService()
    runtime.capabilities = childCaps()
    const session = await service.createSession(createRequest())
    const sink = runtime.connections[0]!.createRequests[0]!.sink
    const native = [...runtime.connections[0]!.owned][0]!
    ;(native as { capabilities: AgentCapabilities }).capabilities = childCaps()
    const cancels: string[] = []
    ;(native as unknown as { cancelChildSession(id: ExternalSessionId): Promise<void> }).cancelChildSession =
      async (id) => {
        cancels.push(String(id))
      }
    sink.emit(childSnapshot('c1', { cancellable: options.cancellable ?? true }))
    return { service, runtime, session, sink, cancels }
  }

  it('allows observation during eager attach without publishing the provisional handle', async () => {
    const { service, runtime } = makeService()
    const gate = deferred()
    runtime.onConnect = (connection) => {
      connection.createGate = gate.promise
    }
    const id = brandId<RuntimeSessionId>('early-child')
    const seen: string[] = []
    let unsubscribe: (() => void) | undefined
    const creation = service.createSession({
      ...createRequest(id),
      prepareEvents(subscribe) {
        unsubscribe = subscribe(({ event }) => {
          if (event.type === 'child-session.updated') seen.push(event.child.id)
        })
      },
    })
    const connection = await waitForConnection(runtime)
    await waitFor(() => connection.createCalls === 1)
    const sink = connection.createRequests[0]!.sink
    sink.emit(childSnapshot('before'))
    expect(service.getSession(id)).toBeUndefined()
    gate.resolve()
    const session = await creation
    sink.emit(childSnapshot('after'))
    unsubscribe?.()
    sink.emit(childSnapshot('unsubscribed'))
    expect(seen).toEqual(['before', 'after'])
    await session.close()
  })

  it('a child permission request survives the parent turn end', async () => {
    const { service, session, sink } = await sessionWithChild()
    const outcomes: string[] = []
    session.subscribe(({ event }) => {
      if (event.type === 'permission.resolved') outcomes.push(event.outcome.kind)
    })
    const permission = sink.requestPermission(
      { options: [], childSessionId: 'c1' } as never,
      new AbortController().signal,
    )
    // End the parent turn: the child request must NOT settle with it.
    const submit = await session.submit([{ type: 'text', text: 'go' }])
    await submit.settled
    expect(outcomes).toEqual([])
    sink.emit({
      type: 'child-session.updated',
      child: {
        id: brandId<ExternalSessionId>('c1'),
        activity: 'idle',
        stopReason: 'cancelled',
        cancellable: false,
      } as never,
    })
    await expect(permission).resolves.toEqual({ kind: 'cancelled' })
    expect(outcomes).toEqual(['cancelled'])
    await service.dispose()
  })

  it('a parent (non-child) permission request still settles at turn end', async () => {
    const { service, session, sink } = await sessionWithChild()
    const permission = sink.requestPermission({ options: [] } as never, new AbortController().signal)
    const submit = await session.submit([{ type: 'text', text: 'go' }])
    await submit.settled
    await expect(permission).resolves.toEqual({ kind: 'cancelled' })
    await service.dispose()
  })

  it('cancelChildSession answers the child permission requests cancelled and notifies native', async () => {
    const { service, session, sink, cancels } = await sessionWithChild()
    const permission = sink.requestPermission(
      { options: [], childSessionId: 'c1' } as never,
      new AbortController().signal,
    )
    await session.cancelChildSession(brandId<ExternalSessionId>('c1'))
    await expect(permission).resolves.toEqual({ kind: 'cancelled' })
    expect(cancels).toEqual(['c1'])
    await service.dispose()
  })

  it('protects a blank parent with a reported child from replacement', async () => {
    const { service, session, runtime } = await sessionWithChild()
    expect(session.snapshot().canRefreshBlankSession).toBe(false)
    await expect(session.refreshBlankSession()).rejects.toMatchObject({ code: 'INVALID_STATE' })
    expect(runtime.connections).toHaveLength(1)
    await service.dispose()
  })

  it('keeps sibling approvals pending when cancelling one child', async () => {
    const { service, session, sink } = await sessionWithChild()
    sink.emit(childSnapshot('c2'))
    const pending = sink.requestPermission(
      { options: [], childSessionId: 'c2' } as never,
      new AbortController().signal,
    )
    let resolved = false
    void pending.then(() => {
      resolved = true
    })
    await session.cancelChildSession(brandId<ExternalSessionId>('c1'))
    expect(resolved).toBe(false)
    await session.cancelChildSession(brandId<ExternalSessionId>('c2'))
    await expect(pending).resolves.toEqual({ kind: 'cancelled' })
    await service.dispose()
  })

  it('fails closed when a child-capable adapter has no cancellation method', async () => {
    const { service, runtime } = makeService()
    runtime.capabilities = childCaps()
    const session = await service.createSession(createRequest())
    const native = [...runtime.connections[0]!.owned][0]!
    ;(native as { capabilities: AgentCapabilities }).capabilities = childCaps()
    runtime.connections[0]!.createRequests[0]!.sink.emit(childSnapshot('c1'))
    await expect(session.cancelChildSession(brandId<ExternalSessionId>('c1'))).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
    await service.dispose()
  })

  it('cancelChildSession refuses an unknown child with NOT_FOUND', async () => {
    const { service, session } = await sessionWithChild()
    await expect(session.cancelChildSession(brandId<ExternalSessionId>('nope'))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await service.dispose()
  })

  it('cancelChildSession refuses a child that never advertised cancel', async () => {
    const { service, session } = await sessionWithChild({ cancellable: false })
    await expect(session.cancelChildSession(brandId<ExternalSessionId>('c1'))).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
    await service.dispose()
  })

  it('cancelChildSession refuses when the harness lacks the childSessions capability', async () => {
    const { service, runtime } = makeService()
    const session = await service.createSession(createRequest())
    const sink = runtime.connections[0]!.createRequests[0]!.sink
    sink.emit(childSnapshot('c1'))
    await expect(session.cancelChildSession(brandId<ExternalSessionId>('c1'))).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
    await service.dispose()
  })

  it('session close settles outstanding child permission requests', async () => {
    const { service, session, sink } = await sessionWithChild()
    const permission = sink.requestPermission(
      { options: [], childSessionId: 'c1' } as never,
      new AbortController().signal,
    )
    await session.close()
    await expect(permission).resolves.toEqual({ kind: 'cancelled' })
    await service.dispose()
  })

  it('a replayed idle+cancelled report never settles live child permissions', async () => {
    const { service, sink, session } = await sessionWithChild()
    const permission = sink.requestPermission(
      { options: [], childSessionId: 'c1' } as never,
      new AbortController().signal,
    )
    sink.emit(
      {
        type: 'child-session.updated',
        child: {
          id: brandId<ExternalSessionId>('c1'),
          activity: 'idle',
          stopReason: 'cancelled',
          cancellable: false,
        } as never,
      },
      { replay: true },
    )
    const settled = await Promise.race([
      permission.then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 30)),
    ])
    expect(settled).toBe('pending')
    await session.close()
    await service.dispose()
  })
})
