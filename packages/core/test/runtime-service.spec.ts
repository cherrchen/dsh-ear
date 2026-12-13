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
  CreateSessionRequest,
  ExternalSessionId,
  ResumeStrategy,
  RuntimeBinding,
  RuntimeFailure,
  RuntimeId,
  RuntimeSessionHandle,
  RuntimeSessionId,
  SessionState,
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
  readonly capabilities = CAPABILITIES
  readonly resumeStrategy: ResumeStrategy = 'resume'
  closed = false
  readonly listeners = new Set<(failure: RuntimeFailure | undefined) => void>()
  readonly owned = new Set<FakeNativeSession>()
  createCalls = 0
  resumeCalls = 0
  createGate: Promise<void> | undefined
  resumeGate: Promise<void> | undefined
  createError: unknown
  resumeError: unknown
  onResume: (() => void | Promise<void>) | undefined

  constructor(private readonly runtime: FakeRuntime) {}

  async createSession(_request: CreateNativeSessionRequest): Promise<AgentSessionPort> {
    this.createCalls += 1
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

  close(): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.closed = true
    this.runtime.connectionClosed()
    this.releaseOwned()
    this.emitClosed(undefined)
    return Promise.resolve()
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
  readonly capabilities = CAPABILITIES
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

function makeService(options: { runtime?: FakeRuntime; bindings?: MemoryBindingStore } = {}): {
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

describe('dispose', () => {
  it('detaches an in-flight create instead of leaking the connection', async () => {
    const { service, runtime } = makeService()
    const sessionId = brandId<RuntimeSessionId>('s-dispose-create')
    const gate = deferred()
    runtime.connectGate = gate.promise
    const createPromise = service.createSession(createRequest(sessionId))
    await waitFor(() => runtime.connectCalls === 1)
    const session = service.getSession(sessionId)
    expect(session).toBeDefined()
    const events = watchEvents(session!)
    const disposePromise = service.dispose()
    gate.resolve()
    await createPromise
    await disposePromise
    expect(events.states.at(-1)).toBe('detached')
    expect(runtime.connections[0]?.closed).toBe(true)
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
