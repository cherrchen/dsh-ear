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
import {
  buildSessionHeader,
  interruptedTurnClosers,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type {
  Session,
  SessionEvent,
  SessionEventInput,
  SessionHeader,
  SessionHeaderMeta,
} from '@deepseek-ai/dsh-session'
import type {
  ReadonlySessionData,
  SessionData,
  SessionDataCreateOptions,
  SessionStateSnapshot,
} from '@deepseek-ai/dsh-session-data'
import { Session as StoreSession } from '@deepseek-ai/dsh-session-store'
import type { InboxTarget } from '@deepseek-ai/dsh-agent'
import type { InboxProjectionState } from '../../src/agent/inbox.ts'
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
  /** Every root-level `ctx.emit(name, ...args)` broadcast. */
  readonly emitted: { event: string; args: unknown[] }[]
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
  const emitted: { event: string; args: unknown[] }[] = []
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
    emit(name: string, ...args: unknown[]) {
      emitted.push({ event: String(name), args })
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
    emitted,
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

export interface FakeInboxProjectionState {
  queues: { 'next-turn': UserMessage[]; 'next-step': UserMessage[] }
  claim: { pending: UserMessage[]; interrupted: UserMessage[] }
}

export function emptyInboxProjectionState(): FakeInboxProjectionState {
  return {
    queues: { 'next-turn': [], 'next-step': [] },
    claim: { pending: [], interrupted: [] },
  }
}

export interface FakeSession extends Session {
  readonly appended: SessionEventInput[]
  readonly inboxState: FakeInboxProjectionState
}

/**
 * A `Session` stand-in. `append` records every input tuple AND folds
 * `agent/inbox/spliced` events into `inboxState`, mimicking the projection
 * the real session-projection facility would run.
 */
export function createFakeSession(
  id: string = 'test-session',
  inboxState?: FakeInboxProjectionState,
  header?: Partial<SessionHeader>,
): { session: FakeSession; inboxState: FakeInboxProjectionState; appended: SessionEventInput[] } {
  const state: FakeInboxProjectionState = inboxState ?? emptyInboxProjectionState()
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
        foldFakeInboxEvent(state, type, data)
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
        canRefreshBlankSession: handle.state === 'idle' && handle.submits.length === 0,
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
    requestCancel() {
      handle.cancelCalls += 1
      if (handle.state === 'running' || handle.state === 'starting') handle.state = 'idle'
    },
    configOptions() {
      return handle.configOptionsValue
    },
    async setConfigOption(optionId: string, value: string) {
      if (handle.configSetError !== undefined) throw handle.configSetError
      handle.configSet.push({ optionId, value })
      handle.configOptionsValue = handle.configOptionsValue.map((option) =>
        option.id === optionId ? { ...option, currentValue: value } : option,
      )
      return handle.configOptionsValue
    },
    respondToPermission() {},
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async whenIdle() {},
    async attach() {
      handle.state = 'idle'
    },
    async refreshBlankSession() {},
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

/** Writable in-memory Session data with close/flush instrumentation. */
export class FakeSessionData implements SessionData {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffset
  readonly events: SessionEvent[]
  readonly appendedEvents: SessionEvent[] = []
  closed = 0
  flushed = 0

  constructor(options: {
    id: SessionId
    header?: Partial<SessionHeader>
    inheritedEventCount?: number
    events?: readonly unknown[]
  }) {
    this.header = buildSessionHeader(options.id, options.header)
    this.inheritedEventCount = SessionLogOffset(options.inheritedEventCount ?? 0)
    this.events = [...(options.events ?? [])] as SessionEvent[]
  }

  get seq(): SessionLogOffset {
    return SessionLogOffset(this.events.length)
  }

  get isEmpty(): boolean {
    return this.events.length === 0
  }

  async readEvents(
    fromSeq = SessionLogOffset(0),
    toSeqExclusive = this.seq,
  ): Promise<readonly SessionEvent[]> {
    return this.events.slice(Number(fromSeq), Number(toSeqExclusive))
  }

  eventAt(seq: SessionSeq): SessionEvent | undefined {
    return this.events[Number(seq)]
  }

  snapshotEvents(fromSeq = SessionLogOffset(0), toSeqExclusive = this.seq): readonly SessionEvent[] {
    return this.events.slice(Number(fromSeq), Number(toSeqExclusive))
  }

  getState(): undefined {
    return undefined
  }

  getStates(): SessionStateSnapshot {
    return {
      asOfSeq: this.events.length === 0 ? -1 : SessionSeq(this.events.length - 1),
      states: {},
      meta: {},
    }
  }

  async fork(): Promise<SessionData> {
    throw new Error('fake session data: fork is not implemented')
  }

  append(events: readonly SessionEvent[]): void {
    this.events.push(...events)
    this.appendedEvents.push(...events)
  }

  async flush(): Promise<void> {
    this.flushed += 1
  }

  async close(): Promise<void> {
    this.closed += 1
  }

  readonlyView(): ReadonlySessionData {
    return this
  }
}

/** One writable memory-data instance, optionally seeded with a stored log. */
export function createFakeSessionData(options: {
  id: string | SessionId
  header?: Partial<SessionHeader>
  inheritedEventCount?: number
  events?: readonly unknown[]
}): FakeSessionData {
  const id = typeof options.id === 'string' ? SessionId(options.id) : options.id
  return new FakeSessionData({
    id,
    ...(options.header === undefined ? {} : { header: options.header }),
    ...(options.inheritedEventCount === undefined
      ? {}
      : { inheritedEventCount: options.inheritedEventCount }),
    ...(options.events === undefined ? {} : { events: options.events }),
  })
}

export interface FakeSessionDataService {
  readonly created: { id: unknown; meta: unknown; options: unknown }[]
  readonly opened: { id: unknown; mode: unknown }[]
  readonly data: FakeSessionData[]
  readonly stored: Map<string, FakeSessionData>
  nextData: FakeSessionData | undefined
  failOpen: Error | undefined
  create(
    id: SessionId,
    meta?: SessionHeaderMeta,
    options?: SessionDataCreateOptions,
  ): Promise<FakeSessionData>
  open(id: SessionId, options: { mode: 'write' | 'read' }): Promise<FakeSessionData>
}

/** A memory `sessionData` service: create seeds storage; open returns the stored writable data. */
export function createFakeSessionDataService(): FakeSessionDataService {
  const service: FakeSessionDataService = {
    created: [],
    opened: [],
    data: [],
    stored: new Map(),
    nextData: undefined,
    failOpen: undefined,
    async create(id, meta, options) {
      service.created.push({ id, meta, options })
      const data = new FakeSessionData({
        id,
        ...(meta === undefined ? {} : { header: meta }),
        ...(options?.inheritedEventCount === undefined
          ? {}
          : { inheritedEventCount: Number(options.inheritedEventCount) }),
        ...(options?.seed === undefined ? {} : { events: options.seed }),
      })
      service.data.push(data)
      service.stored.set(String(id), data)
      return data
    },
    async open(id, options) {
      service.opened.push({ id, mode: options.mode })
      if (service.failOpen !== undefined) throw service.failOpen
      const data =
        service.nextData ??
        service.stored.get(String(id)) ??
        (await service.create(id, { agentPreset: 'dsh-ear' }, {}))
      service.nextData = undefined
      if (!service.data.includes(data)) service.data.push(data)
      service.stored.set(String(id), data)
      if (options.mode === 'write') {
        // Mirror the persisted provider's open-write contract: crash repair is
        // complete before the caller receives the data.
        const closers = interruptedTurnClosers(data.events)
        if (closers.length > 0) data.append(closers)
      }
      return data
    },
  }
  return service
}

/** Fold one Session event into the mutable fake inbox projection state. */
function foldFakeInboxEvent(state: FakeInboxProjectionState, type: string, data: unknown): void {
  if (type === 'agent/inbox/spliced' && data !== null && typeof data === 'object') {
    const splice = data as {
      target?: InboxTarget
      start?: number
      removedCount?: number
      inserted?: UserMessage[]
      outcome?: 'canceled'
    }
    const target = splice.target ?? 'next-turn'
    const list = state.queues[target]
    const start = splice.start ?? 0
    const removedCount = splice.removedCount ?? 0
    const inserted = splice.inserted ?? []
    const removed = list.splice(start, removedCount, ...inserted)
    if (removed.length === 0) return
    if (splice.outcome !== 'canceled') {
      state.claim.pending.push(...removed)
      return
    }
    const discarded = new Set(removed.map((message) => message.id))
    for (const { id } of inserted) discarded.delete(id)
    state.claim.pending = state.claim.pending.filter((message) => !discarded.has(message.id))
    state.claim.interrupted = state.claim.interrupted.filter((message) => !discarded.has(message.id))
    return
  }
  if (type === 'step/start') {
    state.claim.pending = []
    return
  }
  if (type === 'turn/end' && data !== null && typeof data === 'object') {
    const reason = Reflect.get(data, 'reason') as { kind?: string } | undefined
    state.claim.interrupted = reason?.kind === 'interrupted' ? state.claim.pending : []
    state.claim.pending = []
    return
  }
  if (
    type === 'session/end-seed' &&
    data !== null &&
    typeof data === 'object' &&
    Reflect.get(data, 'inherited') === true
  ) {
    state.claim.pending = []
    state.claim.interrupted = []
  }
}

/** Fold Session events the way the real inbox projection does. */
export function inboxStateOfEvents(events: readonly unknown[]): FakeInboxProjectionState {
  const state = emptyInboxProjectionState()
  for (const event of events) {
    const typed = event as { type?: string; data?: unknown }
    if (typed.type === undefined) continue
    foldFakeInboxEvent(state, typed.type, typed.data)
  }
  return state
}

/** Read a real Session's current inbox projection from its event log. */
export function inboxStateOfSession(session: unknown): InboxProjectionState {
  const events = (session as { snapshotEvents?: () => readonly unknown[] }).snapshotEvents?.() ?? []
  return inboxStateOfEvents(events)
}

export interface FakeLifecycleEnv {
  readonly host: FakeCordisContext
  readonly sessions: {
    prepared: { id: unknown; data: unknown; options: unknown }[]
    entered: unknown[]
    announced: unknown[]
    prepare(data: FakeSessionData, options?: { mode: 'create' | 'restore' }): Session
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
  readonly sessionData: FakeSessionDataService
  /** Presence marker for the host's optional persistence backend. */
  readonly persistence: { readonly mounted: true }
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
    stateOf(session: unknown): InboxProjectionState
    readerFor(session: unknown): () => InboxProjectionState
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
 * constructs the real upstream Session class over the memory data so plugin
 * records and Session append semantics exercise the production upstream seam;
 * `sessionData.nextData`/`failOpen` steer resume tests.
 */
export function createFakeLifecycleEnv(): FakeLifecycleEnv {
  const host = createFakeCordisContext()
  const sessions = {
    prepared: [] as { id: unknown; data: unknown; options: unknown }[],
    entered: [] as unknown[],
    announced: [] as unknown[],
    prepare(data: FakeSessionData, options?: { mode: 'create' | 'restore' }) {
      sessions.prepared.push({ id: data.header.id, data, options })
      return StoreSession.fromData(data, { mode: options?.mode ?? 'create' })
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
  const sessionData = createFakeSessionDataService()
  const persistence = { mounted: true as const }
  host.ctx.provide('sessionPersistence', persistence)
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
      return inboxStateOfSession(session)
    },
    readerFor(session: unknown) {
      return () => inboxStateOfSession(session)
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
      prepareTools?: (sessionId: RuntimeSessionId) => Promise<void>
      prepareEvents?: (subscribe: RuntimeSessionHandle['subscribe']) => void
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
      // Mirror the real transaction: tool preparation runs after the
      // provisional session exists but before the native session RPC —
      // here, before the handle resolves.
      request.prepareEvents?.((listener) => runtimeHandle.subscribe(listener))
      await request.prepareTools?.(sessionId)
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
    // The real Tool Contribution API: registrations, attach/detach and the
    // grant ledger are recorded so tests can inspect what a contributor did.
    tools: (() => {
      const state = {
        registrations: [] as { toolId: string; name: string; disposed: boolean }[],
        attaches: [] as { sessionId: string; toolId: string }[],
        detaches: [] as { sessionId: string; toolId: string }[],
        grants: [] as { grantId: string; sessionId: string; toolId: string }[],
        revoked: [] as string[],
      }
      let counter = 0
      return {
        state,
        contributor(id: unknown) {
          return {
            id,
            register(definition: { name: string }, _handler: unknown) {
              counter += 1
              const toolId = `tool-${counter}`
              const registration = { toolId, name: definition.name, disposed: false }
              state.registrations.push(registration)
              return {
                toolId,
                dispose: async () => {
                  registration.disposed = true
                },
              }
            },
            attach: async (sessionId: unknown, toolId: unknown) => {
              state.attaches.push({ sessionId: String(sessionId), toolId: String(toolId) })
              return { state: 'pending' as const }
            },
            detach: async (sessionId: unknown, toolId: unknown) => {
              state.detaches.push({ sessionId: String(sessionId), toolId: String(toolId) })
            },
            grant: (sessionId: unknown, toolId: unknown) => {
              counter += 1
              const grantId = `grant-${counter}`
              const grant = { grantId, sessionId: String(sessionId), toolId: String(toolId) }
              state.grants.push(grant)
              return { grantId, sessionId, toolId, issuedAt: Date.now() }
            },
            revoke: (grantId: unknown) => {
              state.revoked.push(String(grantId))
            },
            list: () => [],
            dispose: async () => {},
          }
        },
      }
    })(),
  }
  return {
    host,
    sessions,
    agents,
    sessionData,
    persistence,
    bindings,
    inboxHandle,
    runtime: { ...runtimeCalls, api: runtimeApi },
    runtimeHandle,
  }
}
