/**
 * Lightweight fakes for the DSH contract surfaces adapter-dsh consumes.
 *
 * These are TEST doubles, not mocks of behavior: the fake cordis context
 * implements just enough of the events/plugin/effect/reflect surface for
 * `agentEvents`, `createScope`, `ctx.on`, `ctx.provide` and cordis `Service`
 * subclasses to run; `events.dispatch` replicates the real `_resolve`
 * mutation (thisArg + event name are shifted off the args array and
 * callbacks come back bound to the carrier); the fake session folds
 * `agent/inbox/spliced` appends into a mutable inbox state the way the real
 * projection would; the fake runtime handle records submits and lets the
 * test deliver envelopes on demand.
 */

import { brandId, RuntimeError } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  ConfigOption,
  InputContent,
  RuntimeBinding,
  RuntimeEventEnvelope,
  RuntimeId,
  RuntimeSessionHandle,
  RuntimeSessionId,
  RuntimeSessionSnapshot,
  SubmitReceipt,
  TurnOutcome,
} from '@dsh-ear/contracts'
import type { InputId, TurnId } from '@dsh-ear/contracts'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEventInput, SessionHeader } from '@deepseek-ai/dsh-session'
import type { InboxState, InboxTarget } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'

// ---------------------------------------------------------------------------
// Cordis context
// ---------------------------------------------------------------------------

export interface FakeLogger {
  readonly calls: { scope: string; level: string; message: string }[]
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface FakeCordisContext {
  readonly ctx: Context
  /** Callable like the real `ctx.logger`: `logger('scope')` returns a child. */
  readonly logger: ((scope?: string) => FakeLogger) & FakeLogger
  /** Every `ctx.on(name, cb)` registration, for direct invocation. */
  readonly listeners: Map<string, ((...args: unknown[]) => unknown)[]>
  /** Every `ctx.provide`/`reflect.provide` value. */
  readonly provided: Map<string, unknown>
  /** Every `ctx.plugin(plugin, config)` call. */
  readonly plugins: { plugin: unknown; config: unknown }[]
  /** Services returned by `ctx.get(name)`. */
  readonly services: Map<string, unknown>
  /** Disposers collected from `ctx.effect` bodies. */
  readonly effects: (() => unknown)[]
}

/**
 * A minimal cordis `Context`: `on`/`events.dispatch` route agent-subject
 * events to registered listeners with real dispatch semantics, `plugin`
 * returns an immediately-usable fake fiber (what `createScope` needs),
 * `effect` runs its body and keeps the disposer, `provide`/`reflect.provide`
 * record values.
 */
export function createFakeCordisContext(): FakeCordisContext {
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const provided = new Map<string, unknown>()
  const plugins: { plugin: unknown; config: unknown }[] = []
  const services = new Map<string, unknown>()
  const effects: (() => unknown)[] = []
  const calls: { scope: string; level: string; message: string }[] = []

  const makeLogger = (scope: string): FakeLogger => ({
    debug(message) {
      calls.push({ scope, level: 'debug', message: String(message) })
    },
    info(message) {
      calls.push({ scope, level: 'info', message: String(message) })
    },
    warn(message) {
      calls.push({ scope, level: 'warn', message: String(message) })
    },
    error(message) {
      calls.push({ scope, level: 'error', message: String(message) })
    },
  })
  const rootLogger = makeLogger('')
  const logger = Object.assign((scope = '') => makeLogger(scope), {
    calls,
    debug: rootLogger.debug,
    info: rootLogger.info,
    warn: rootLogger.warn,
    error: rootLogger.error,
  }) as FakeCordisContext['logger']

  // Cordis resolves `ctx.name` through the service proxy; mirror that by
  // assigning provided values as own properties so `ctx.externalAgentDsh`
  // style reads work exactly like the real context.
  const provide = (name: string, value: unknown) => {
    provided.set(name, value)
    services.set(name, value)
    ;(ctx as unknown as Record<string, unknown>)[name] = value
    return () => {
      provided.delete(name)
      services.delete(name)
      delete (ctx as unknown as Record<string, unknown>)[name]
    }
  }

  const ctx = {
    logger,
    on(name: string, listener: (...args: unknown[]) => unknown) {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    events: {
      // Mirrors cordis Events._resolve: the leading thisArg object and the
      // event name are shifted OFF the caller's args array, and the returned
      // callbacks are bound to that carrier — so `callback(...args)` in
      // agentEvents delivers exactly `(payload)` with `this` = carrier.
      dispatch(_kind: string, args: unknown[]) {
        const thisArg = typeof args[0] === 'object' || typeof args[0] === 'function' ? args.shift() : null
        const name = args.shift()
        const key = typeof name === 'string' || typeof name === 'symbol' ? String(name) : ''
        return [...(listeners.get(key) ?? [])].map((callback) => callback.bind(thisArg))
      },
    },
    serial: async () => {
      throw new Error('fake ctx: serial dispatch is not implemented')
    },
    waterfall: () => {
      throw new Error('fake ctx: waterfall dispatch is not implemented')
    },
    plugin(plugin: unknown, config?: unknown) {
      plugins.push({ plugin, config })
      const fiber = {
        ctx: undefined as unknown as Context,
        dispose: async () => {},
        inertia: undefined,
      }
      fiber.ctx = ctx as unknown as Context
      return fiber
    },
    provide,
    reflect: { provide },
    get(name: string) {
      return services.get(name)
    },
    effect(execute: () => unknown) {
      const result = execute()
      const track = async () => {
        const disposer = await result
        if (typeof disposer === 'function') effects.push(disposer as () => unknown)
        return disposer
      }
      void track()
      return { dispose: track }
    },
    extend() {
      return ctx
    },
  }

  return {
    ctx: ctx as unknown as Context,
    logger,
    listeners,
    provided,
    plugins,
    services,
    effects,
  }
}

/** Flush pending microtasks and one macrotask so async driver progress settles. */
export async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export interface FakeSession extends Session {
  readonly appended: SessionEventInput[]
  readonly inboxState: InboxState
}

/**
 * A `Session` stand-in. `append` records every input tuple AND folds
 * `agent/inbox/spliced` events into `inboxState`, mimicking the projection
 * the real session-projection facility would run.
 */
export function createFakeSession(
  id: string = 'test-session',
  inboxState?: InboxState,
  header?: Partial<SessionHeader>,
): { session: FakeSession; inboxState: InboxState; appended: SessionEventInput[] } {
  const state: InboxState = inboxState ?? { 'next-turn': [], 'next-step': [] }
  const appended: SessionEventInput[] = []
  const session = {
    id: SessionId(id),
    header: { ...header } as SessionHeader,
    inheritedEventCount: 0,
    inboxState: state,
    append(inputs: readonly SessionEventInput[]) {
      for (const input of inputs) {
        appended.push(input as SessionEventInput)
        const [type, data] = input as unknown as [
          string,
          { target?: InboxTarget; start?: number; removedCount?: number; inserted?: UserMessage[] },
        ]
        if (type === 'agent/inbox/spliced' && data !== null && typeof data === 'object') {
          const target = (data.target ?? 'next-turn') as InboxTarget
          const list = state[target] as UserMessage[]
          const start = data.start ?? 0
          const removed = data.removedCount ?? 0
          const inserted = data.inserted ?? []
          list.splice(start, removed, ...inserted)
        }
      }
      return []
    },
  }
  return {
    session: session as unknown as FakeSession,
    inboxState: state,
    appended,
  }
}

// ---------------------------------------------------------------------------
// Runtime session handle
// ---------------------------------------------------------------------------

export interface FakeRuntimeHandle extends RuntimeSessionHandle {
  readonly submits: { content: readonly InputContent[]; options: unknown }[]
  readonly events: RuntimeEventEnvelope[]
  state: RuntimeSessionSnapshot['state']
  capabilitiesValue: RuntimeSessionSnapshot['capabilities']
  configOptionsValue: readonly ConfigOption[]
  /** When set, the next `submit` rejects with this error. */
  submitError: Error | undefined
  detached: number
  closed: number
  cancelCalls: number
  withdrawCalls: number
  /** Every accepted `setConfigOption` call. */
  readonly configSet: { optionId: string; value: string }[]
  /** When set, the next `setConfigOption` rejects with this error. */
  configSetError: Error | undefined
  /** Runs after every `close()`, mirroring core's binding → closed persist. */
  onClose: (() => void | Promise<void>) | undefined
  emit(event: RuntimeEventEnvelope['event'], meta?: { replay?: true }): void
}

export function createFakeRuntimeHandle(sessionId: string = 'rt-session-1'): FakeRuntimeHandle {
  const listeners = new Set<(envelope: RuntimeEventEnvelope) => void>()
  const handle: FakeRuntimeHandle = {
    id: brandId<RuntimeSessionId>(sessionId),
    submits: [],
    events: [],
    state: 'idle',
    capabilitiesValue: undefined,
    configOptionsValue: [],
    submitError: undefined,
    detached: 0,
    closed: 0,
    cancelCalls: 0,
    withdrawCalls: 0,
    configSet: [],
    configSetError: undefined,
    onClose: undefined,
    snapshot() {
      return {
        binding: {
          sessionId: handle.id,
          runtimeId: brandId<RuntimeId>('acp'),
          agentDefinitionId: brandId<AgentDefinitionId>('def-1'),
          cwd: '/tmp',
          resumeStrategy: 'resume',
          status: 'active',
          createdAt: 0,
          updatedAt: 0,
          revision: 0,
        },
        state: handle.state,
        queued: [],
      } satisfies RuntimeSessionSnapshot
    },
    capabilities() {
      return handle.capabilitiesValue
    },
    async submit(content, options) {
      handle.submits.push({ content, options })
      if (handle.submitError !== undefined) {
        const error = handle.submitError
        handle.submitError = undefined
        handle.state = 'idle'
        throw error
      }
      handle.state = 'running'
      return {
        inputId: brandId<InputId>(`in-${handle.submits.length}`),
        disposition: 'started',
        turnId: brandId<TurnId>(`rt-turn-${handle.submits.length}`),
      } satisfies SubmitReceipt
    },
    withdraw() {
      handle.withdrawCalls += 1
      return false
    },
    async cancel() {
      handle.cancelCalls += 1
      // A cancel ends the running turn; the runtime reports idle next.
      if (handle.state === 'running' || handle.state === 'starting') handle.state = 'idle'
    },
    configOptions() {
      return handle.configOptionsValue
    },
    async setConfigOption(optionId: string, value: string) {
      if (handle.configSetError !== undefined) throw handle.configSetError
      handle.configSet.push({ optionId, value })
      return handle.configOptionsValue
    },
    respondToPermission() {},
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async whenIdle() {},
    async detach() {
      handle.detached += 1
      handle.state = 'detached'
    },
    async close() {
      handle.closed += 1
      handle.state = 'closed'
      await handle.onClose?.()
    },
    emit(event: RuntimeEventEnvelope['event'], meta?: { replay?: true }) {
      const envelope: RuntimeEventEnvelope = {
        sessionId: handle.id,
        seq: handle.events.length,
        at: Date.now(),
        event,
        ...(meta?.replay === true ? { replay: true as const } : {}),
      }
      handle.events.push(envelope)
      for (const listener of [...listeners]) listener(envelope)
    },
  }
  return handle
}

// ---------------------------------------------------------------------------
// Messages and envelopes
// ---------------------------------------------------------------------------

let messageSeq = 0

/** One admitted user message with a single text block. */
export function textMessage(text: string): UserMessage {
  messageSeq += 1
  return {
    id: `msg-${messageSeq}`,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  } as unknown as UserMessage
}

/**
 * Deliver one `turn.ended` envelope through the fake runtime. The runtime
 * goes idle when a turn ends (the driver submits at most one queued input,
 * so no follow-on turn is already running), which keeps the agent's driver
 * loop moving without a separate `session.state` event.
 */
export function turnEndedEnvelope(
  handle: FakeRuntimeHandle,
  turnId: string,
  outcome: TurnOutcome = { kind: 'completed' },
): void {
  if (handle.state === 'running' || handle.state === 'starting') handle.state = 'idle'
  handle.emit({ type: 'turn.ended', turnId: brandId<TurnId>(turnId), outcome })
}

// ---------------------------------------------------------------------------
// Lifecycle environment (transactions / service specs)
// ---------------------------------------------------------------------------

export interface FakePersistenceHandle {
  readonly id: string
  readonly header: SessionHeader
  readonly inheritedEventCount: number
  readonly access: string
  readonly readCalls: number[]
  readonly appendedEvents: unknown[]
  closed: number
  read(offset?: number): Promise<{ events: readonly unknown[]; eventState: 'detached' }>
  append(events: readonly unknown[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

/** A `SessionHandle` (dsh-session-persistence) stand-in over a stored event list. */
export function createFakePersistenceHandle(options: {
  id: string
  header?: Partial<SessionHeader>
  inheritedEventCount?: number
  access?: 'read' | 'write'
  events?: readonly unknown[]
}): FakePersistenceHandle {
  const stored = [...(options.events ?? [])]
  const handle: FakePersistenceHandle = {
    id: options.id,
    header: {
      version: 4,
      id: SessionId(options.id),
      createdAt: 1_700_000_000_000,
      isSeeded: false,
      ...options.header,
    } as SessionHeader,
    inheritedEventCount: options.inheritedEventCount ?? 0,
    access: options.access ?? 'write',
    readCalls: [],
    appendedEvents: [],
    closed: 0,
    async read(offset = 0) {
      handle.readCalls.push(offset)
      return { events: stored.slice(offset), eventState: 'detached' as const }
    },
    async append(events) {
      handle.appendedEvents.push(...events)
      stored.push(...events)
    },
    async flush() {},
    async close() {
      handle.closed += 1
    },
  }
  return handle
}

export interface FakeLifecycleEnv {
  readonly host: FakeCordisContext
  readonly sessions: {
    prepared: { id: unknown; options: unknown }[]
    entered: unknown[]
    announced: unknown[]
    prepare(id: unknown, options?: unknown): unknown
    enter(session: unknown): () => void
    announce(session: unknown): void
  }
  readonly agents: {
    entered: unknown[]
    announced: { agent: unknown; source: unknown }[]
    /** Requests the handoff path passed to `agents.create`. */
    created: unknown[]
    /** Session event inputs the handoff path appended to the created session. */
    appended: unknown[][]
    lastTurn: number
    turnBoundaryOf(session: unknown): { lastTurn: number; openTurnStartSeq: null }
    enter(agent: unknown): () => void
    announce(agent: unknown, source: unknown): Promise<void>
    create(request: { setup?: (agentCtx: unknown) => void }): Promise<{
      agent: { session: { id: unknown; append(inputs: readonly unknown[]): [] } }
    }>
  }
  readonly persistence: {
    created: { header: unknown; options: unknown }[]
    opened: { id: unknown; access: unknown }[]
    handles: FakePersistenceHandle[]
    nextHandle: FakePersistenceHandle | undefined
    failOpen: Error | undefined
    create(header: unknown, options?: unknown): Promise<FakePersistenceHandle>
    open(id: unknown, access: unknown): Promise<FakePersistenceHandle>
  }
  readonly bindings: {
    store: {
      get(id: unknown): Promise<RuntimeBinding | undefined>
      put(binding: RuntimeBinding, expectedRevision: number | undefined): Promise<void>
      list(): Promise<readonly RuntimeBinding[]>
    }
    closed: number
    records: Map<string, RuntimeBinding>
    close(): Promise<void>
  }
  readonly inboxHandle: {
    disposed: number
    stateOf(session: unknown): InboxState
    readerFor(session: unknown): () => InboxState
    dispose(): Promise<void>
  }
  readonly runtime: {
    created: unknown[]
    resumed: { id: unknown; options: unknown }[]
    /** One handle per `resumeSession` call, like the real service's sessions map. */
    resumedHandles: FakeRuntimeHandle[]
    api: Record<string, unknown>
  }
  readonly runtimeHandle: FakeRuntimeHandle
}

/**
 * The `LifecycleDeps` surface transactions need, fully faked. `prepare`
 * returns a fresh fake session per call whose `inboxState` the inbox reader
 * folds from; `persistence.nextHandle`/`failOpen` steer resume tests.
 */
export function createFakeLifecycleEnv(): FakeLifecycleEnv {
  const host = createFakeCordisContext()
  const sessions = {
    prepared: [] as { id: unknown; options: unknown }[],
    entered: [] as unknown[],
    announced: [] as unknown[],
    prepare(id?: unknown, options?: unknown) {
      sessions.prepared.push({ id, options })
      // Mirror the real store: `meta` lands on the session header, so a
      // resume seed's persisted header (incl. cwd) reaches header readers.
      const meta = (options as { meta?: Partial<SessionHeader> } | undefined)?.meta
      const { session } = createFakeSession(String(id ?? 'session-auto'), undefined, meta)
      return session
    },
    enter(session: unknown) {
      sessions.entered.push(session)
      return () => {}
    },
    announce(session: unknown) {
      sessions.announced.push(session)
    },
  }
  const agents = {
    entered: [] as unknown[],
    announced: [] as { agent: unknown; source: unknown }[],
    created: [] as unknown[],
    appended: [] as unknown[][],
    lastTurn: 0,
    turnBoundaryOf(_session: unknown) {
      return { lastTurn: agents.lastTurn, openTurnStartSeq: null }
    },
    enter(agent: unknown) {
      agents.entered.push(agent)
      return () => {}
    },
    async announce(agent: unknown, source: unknown) {
      agents.announced.push({ agent, source })
    },
    async create(request: { setup?: (agentCtx: unknown) => void }) {
      agents.created.push(request)
      // Mirror the real service: the setup callback runs against an agent
      // scope before the agent is announced. The fake scope is the host
      // context, which is enough for prepend-listener installation.
      request.setup?.(host.ctx)
      return {
        agent: {
          session: {
            id: 'session-handoff',
            append(inputs: readonly unknown[]) {
              agents.appended.push([...inputs])
              return [] as []
            },
          },
        },
      }
    },
  }
  const persistence = {
    created: [] as { header: unknown; options: unknown }[],
    opened: [] as { id: unknown; access: unknown }[],
    handles: [] as FakePersistenceHandle[],
    nextHandle: undefined as FakePersistenceHandle | undefined,
    failOpen: undefined as Error | undefined,
    async create(header: unknown, options?: unknown) {
      persistence.created.push({ header, options })
      const handle =
        persistence.nextHandle ??
        createFakePersistenceHandle({
          id: 'created-session',
          header: header as Partial<SessionHeader>,
        })
      persistence.handles.push(handle)
      return handle
    },
    async open(id: unknown, access: unknown) {
      persistence.opened.push({ id, access })
      if (persistence.failOpen !== undefined) throw persistence.failOpen
      const handle = persistence.nextHandle ?? createFakePersistenceHandle({ id: String(id) })
      persistence.handles.push(handle)
      return handle
    },
  }
  const bindingRecords = new Map<string, RuntimeBinding>()
  // Mirror core `RuntimeSession.close()`: closing persists the binding as
  // closed through the same optimistic store the service reads.
  const persistBindingClosed = (id: unknown): void => {
    const record = bindingRecords.get(String(id))
    if (record !== undefined && record.status !== 'closed') {
      bindingRecords.set(String(id), {
        ...record,
        status: 'closed',
        updatedAt: Date.now(),
        revision: record.revision + 1,
      })
    }
  }
  const bindings = {
    store: {
      async get(id: unknown) {
        return bindingRecords.get(String(id))
      },
      async put(binding: RuntimeBinding) {
        bindingRecords.set(String(binding.sessionId), binding)
      },
      async list() {
        return [...bindingRecords.values()]
      },
    },
    closed: 0,
    records: bindingRecords,
    async close() {
      bindings.closed += 1
    },
  }
  const inboxHandle = {
    disposed: 0,
    stateOf(session: unknown) {
      return (session as FakeSession).inboxState
    },
    readerFor(session: unknown) {
      const target = session as FakeSession
      return () => target.inboxState
    },
    async dispose() {
      inboxHandle.disposed += 1
    },
  }
  const runtimeHandle = createFakeRuntimeHandle()
  const runtimeCalls = {
    created: [] as unknown[],
    resumed: [] as { id: unknown; options: unknown }[],
    resumedHandles: [] as FakeRuntimeHandle[],
  }
  const runtimeApi = {
    listAgents: () => [],
    probeAgent: async () => {
      throw new Error('probeAgent not faked')
    },
    createSession: async (request: {
      agentId: AgentDefinitionId
      cwd: string
      sessionId?: RuntimeSessionId
      host?: { kind: string; ref: string }
    }) => {
      runtimeCalls.created.push(request)
      // The real runtime persists the binding inside createSession before the
      // handle resolves (core runtime-session createNative → bindings.put).
      const sessionId =
        request.sessionId ?? brandId<RuntimeSessionId>(`rt-created-${runtimeCalls.created.length}`)
      const now = Date.now()
      bindingRecords.set(String(sessionId), {
        sessionId,
        runtimeId: brandId<RuntimeId>('acp'),
        agentDefinitionId: request.agentId,
        cwd: request.cwd,
        resumeStrategy: 'resume',
        ...(request.host !== undefined ? { host: request.host } : {}),
        status: 'active',
        createdAt: now,
        updatedAt: now,
        revision: 0,
      } as RuntimeBinding)
      // The shared create handle stands in for every created session; close
      // persists the most recently created binding, matching core semantics
      // for the single-create tests that use it.
      runtimeHandle.onClose = () => persistBindingClosed(sessionId)
      return runtimeHandle
    },
    resumeSession: async (id: unknown, options: unknown) => {
      // Mirror core `resumeSession`: closed bindings fail INVALID_STATE and
      // unrecoverable ones RESUME_UNAVAILABLE before any handle exists.
      const record = bindingRecords.get(String(id))
      if (record?.status === 'closed') {
        throw new RuntimeError('INVALID_STATE', `binding for ${String(id)} is closed`)
      }
      if (record?.status === 'unrecoverable') {
        throw new RuntimeError('RESUME_UNAVAILABLE', `binding for ${String(id)} is unrecoverable`)
      }
      runtimeCalls.resumed.push({ id, options })
      const handle = createFakeRuntimeHandle(String(id))
      handle.close = async () => {
        handle.closed += 1
        handle.state = 'closed'
        persistBindingClosed(id)
      }
      runtimeCalls.resumedHandles.push(handle)
      return handle
    },
    getSession: () => undefined,
    getBinding: async () => undefined,
    listBindings: async () => [],
    tools: {},
  }
  return {
    host,
    sessions,
    agents,
    persistence,
    bindings,
    inboxHandle,
    runtime: { ...runtimeCalls, api: runtimeApi },
    runtimeHandle,
  }
}
