/**
 * Native session integration: the plugin's host-side seam between DSH's
 * native Session/Model surface and the External Agent Runtime (Phase B).
 *
 * Three responsibilities, all through public upstream surfaces:
 *
 * 1. **Runtime registry** — GUI-managed external runtimes persisted in the
 *    plugin's own storage domain (`dsh_ear_native`), merged with the
 *    read-only `agents[]` cordis config. Launch arguments and environment
 *    values stay on the Host; the Remote face only exposes env KEY names.
 * 2. **Virtual model routes** — every enabled runtime with declared models is
 *    registered through `ctx.llm.registerAdapter`, so the NATIVE model picker
 *    lists `<runtime-id>/<model>`. Only live DSH spawn children can stream
 *    through the adapter.
 * 3. **Session promotion** — when a native blank Session records a virtual
 *    `model/selection`, this service creates an ExternalAgent session in the
 *    same cwd/workspace and marks the native Session with a durable promotion
 *    record (the browser navigates on it). The source keeps the user's pick
 *    until the client acknowledges it left; only then does settlement append
 *    the previous real selection. A guard on the default-model service keeps
 *    the virtual label from ever being persisted as the deployment default.
 *
 * Cross-boundary switching (native model ↔ external model, or between two
 * external runtimes) is deliberately unsupported: no verified bridge exists
 * between harnesses, so the selection is rolled back and the refusal is
 * recorded for the projection to show.
 */

import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { GenerateOptions, LlmProviderInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm'
import { RuntimeError, brandId } from '@dsh-ear/contracts'
import type { AgentDefinition, AgentDefinitionId, AgentProbe } from '@dsh-ear/contracts'
import { SubagentRuntime } from './subagent-runtime.ts'
import { ExternalAgent } from '../agent/external-agent.ts'
import type { LiveExternalAgent } from '../lifecycle/transactions.ts'
import { markPromotedSession } from '../persistence/plugin-records.ts'
import type {
  RuntimeConfigEntry,
  RuntimeConfigInput,
  RuntimeConfigStore,
  RuntimeReasoning,
} from './runtime-config.ts'
import { definitionOf } from './runtime-config.ts'
import { detectKnownHarnesses } from './harness-detection.ts'
import type { DetectedHarness, KnownHarnessDefinition } from './harness-detection.ts'
import { installDefaultModelGuard } from './default-model-guard.ts'
import { createVirtualModelAdapter } from './virtual-models.ts'
import type { VirtualModelAdapter, VirtualModelRoute, VirtualModelRoutes } from './virtual-models.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The native session integration service (this package). */
    externalAgentNative: ExternalAgentNativeService
  }
}

/** One `agents[]` config entry plus its declared virtual models and reasoning levels. */
export interface ConfiguredRuntime {
  readonly definition: AgentDefinition
  readonly models: readonly string[]
  /** Reasoning levels declared beside the models (config-managed runtimes only). */
  readonly reasoning?: RuntimeReasoning
  readonly enabled: boolean
  /** Whether new sessions of this runtime opt into native-subagent delegation (ADR-0015). */
  readonly nativeSubagents?: boolean
}

/** Browser-safe view of one runtime: launch args and env VALUES stay on the Host. */
export interface RuntimeConfigView {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  /** Environment variable NAMES only; values are Host-only secrets. */
  readonly envKeys: readonly string[]
  /** Environment inheritance policy (ADR-0010). */
  readonly envPolicy: 'inherit' | 'minimal'
  /** Host variable names passed through under `minimal`. */
  readonly passEnv: readonly string[]
  readonly flavor?: string
  readonly enabled: boolean
  /** Whether new sessions of this runtime are granted native-subagent delegation at creation. */
  readonly nativeSubagents: boolean
  readonly models: readonly string[]
  /** Reasoning levels the harness reported during the last discovery. */
  readonly reasoning?: RuntimeReasoning
  /** Where this runtime came from: immutable cordis config or the GUI registry. */
  readonly source: 'config' | 'registry'
  /** Whether the GUI may edit/delete it (registry entries only). */
  readonly editable: boolean
  readonly revision?: number
}

/** Model discovery result for one runtime. */
export interface ModelDiscoveryResult {
  readonly models: readonly string[]
  /** Reasoning levels the harness reports beside its model option, when any. */
  readonly reasoning?: RuntimeReasoning
  readonly notes: readonly string[]
}

/** Partial update of one registered runtime: omitted fields keep their persisted value. */
export type RuntimeConfigPatch = {
  readonly id: string
} & Partial<Omit<RuntimeConfigInput, 'id'>>

/** Adapter-specific discovery hook supplied by the composition root. */
export type DiscoverRuntimeModels = (
  definition: AgentDefinition,
  signal: AbortSignal,
) => Promise<ModelDiscoveryResult>

/** Construction config handed by the composition root. */
export interface ExternalAgentNativeConfig {
  /** Pre-opened runtime-config store (the composition root owns domain open/close). */
  readonly store: RuntimeConfigStore
  /** Read-only runtimes declared in the cordis config (`agents[]`). */
  readonly configured: readonly ConfiguredRuntime[]
  /** Optional model discovery implementation (ACP probe in the composition root). */
  readonly discoverModels?: DiscoverRuntimeModels
  /**
   * Known harnesses auto-detection may offer. The composition root owns this
   * product catalog; absence disables detection without affecting registration.
   */
  readonly knownHarnesses?: readonly KnownHarnessDefinition[]
  /**
   * Notified with the full definition snapshot (cordis config entries plus
   * every registry entry, disabled included) after the registry changes, so
   * the composition root's dynamic `AgentDefinitionSource` stays in sync.
   */
  readonly onDefinitionsChanged?: (definitions: readonly AgentDefinition[]) => void
}

/**
 * Structural face of the host's `agentDefaultModel` service. Typed locally
 * rather than imported so adapter-dsh does not take a run-time dependency on
 * a package it only reads through `ctx.get`.
 */
interface AgentDefaultModelFace {
  currentSelection(): ModelSelection
  saveSelection(selection: ModelSelection): Promise<void>
}

/**
 * Host-side native integration service, provided as `externalAgentNative`.
 * A missing required service (llm, agentDefaultModel, agents, sessions) keeps
 * the row from starting; the legacy external-runtime composition then keeps
 * working without native routing.
 */
export class ExternalAgentNativeService extends Service {
  static inject = [
    'externalAgentRuntimeCompat',
    'llm',
    'agentDefaultModel',
    'sessions',
    'agents',
    'externalAgentDsh',
  ]

  private readonly children = new SubagentRuntime()
  private adapter: VirtualModelAdapter | undefined
  private readonly childStream = (options: GenerateOptions) => {
    if (!options.sessionId) return
    const session = this.hostCtx.sessions.get(SessionId(options.sessionId))
    if (session?.header.origin !== 'subagent' || session.header.isSeeded || !session.header.parentSession)
      return
    const agent = this.hostCtx.agents.get(session.id)
    if (agent?.session !== session) return
    const events = session.ownEvents()
    if (!events.some((event) => String(event.type) === 'subagent/descriptor')) return
    // A failed previous step may have no assistant response to delimit it.
    // Match the current input IDs against the model-facing projection.
    const step = events.findLastIndex((event) => event.type === 'step/start')
    const inputs = new Set(
      events.slice(step + 1).flatMap((event) => (event.type === 'user/message' ? [event.data.id] : [])),
    )
    const messages = options.messages.filter(
      (message) => message.role === 'user' && (message.id === undefined || inputs.has(message.id)),
    )
    return this.runChild(agent, { ...options, messages })
  }

  private async *runChild(agent: Agent, options: GenerateOptions): AsyncGenerator<StreamChunk> {
    // Spawn copies the parent's header. Only the working-directory service
    // knows the directory DSH resolved for this child, including overrides.
    const directory = this.hostCtx.get('workingDirectory') as
      { ensure(agent: Agent, signal?: AbortSignal): Promise<string> } | undefined
    if (!directory) throw new RuntimeError('UNSUPPORTED', 'Subagent working directory unavailable')
    const { session } = agent
    const cwd = await directory.ensure(agent, options.signal)
    options.signal?.throwIfAborted()
    if (
      !cwd ||
      !this.started ||
      this.hostCtx.agents.get(session.id) !== agent ||
      this.hostCtx.sessions.get(session.id) !== session
    )
      throw new RuntimeError('INVALID_STATE', 'Subagent no longer has a live working directory')
    yield* this.children.run(this.hostCtx.externalAgentDsh.runtime, session.id, cwd, options)
  }

  /** Construction-time context; `this.ctx` inside a remotely called method can be the caller's shadow. */
  private readonly hostCtx: Context
  private registration: { (): void; replace(providers: string[]): void } | undefined
  private routes: VirtualModelRoutes = []
  private storedDefinitionsCache: AgentDefinition[] = []
  private readonly promoting = new Set<string>()
  private readonly admission = new Map<string, { release: () => void }>()
  /**
   * Last `model/selection` observed per session, keyed by identity so a
   * collected Session cannot leak entries. The event lands durable before
   * this listener runs, so the durable log usually agrees — a listener that
   * synthesizes events without appending is still tracked here.
   */
  private readonly observedSelections = new WeakMap<Session, ModelSelection>()
  /** Last non-virtual deployment default observed (never a virtual route). */
  private lastGoodDefault: ModelSelection | undefined
  private started = false

  constructor(
    ctx: Context,
    private readonly config: ExternalAgentNativeConfig,
  ) {
    super(ctx, 'externalAgentNative')
    this.hostCtx = ctx
    ctx.effect(() => this.start(), 'externalAgentNative.start()')
  }

  private async start(): Promise<() => Promise<void>> {
    const ctx = this.hostCtx
    const disposeListener = ctx.on('session/event', (session, event) => {
      this.onSessionEvent(session, event)
    })
    const disposeDisposed = ctx.on('session/disposed', (session: Session) => {
      this.releaseAdmission(session.id)
      this.promoting.delete(session.id)
      void this.children.release(session.id).catch((error) => ctx.logger.warn(String(error)))
    })
    // Recovery without a client: a native agent published for a session whose
    // promotion was never acknowledged settles the source the same way an
    // acknowledgement would. The dispatch is serial and a throw rejects the
    // creation, so the work is deferred and contained.
    const disposeCreated = ctx.on('agent/created', ({ agent }: { agent: Agent }) => {
      if (agent instanceof ExternalAgent) return
      queueMicrotask(() => {
        try {
          this.settlePromotedSource(agent.session)
        } catch (error: unknown) {
          this.hostCtx.logger.warn(
            `native agent "${String(agent.id)}": promotion settlement failed: ${String(error)}`,
          )
        }
      })
    })
    const disposeDefaultGuard = installDefaultModelGuard(ctx, (selection) =>
      this.isVirtualSelection(selection),
    )
    await this.refresh()
    this.captureDefault()
    this.started = true
    return async () => {
      this.started = false
      await this.children.dispose()
      for (const id of this.admission.keys()) this.releaseAdmission(id)
      disposeDefaultGuard()
      disposeCreated()
      disposeListener()
      disposeDisposed()
      this.registration?.()
      this.registration = undefined
    }
  }

  // ------------------------------------------------------------------
  // Runtime registry
  // ------------------------------------------------------------------

  /** Every runtime the user can see, config entries first then registry entries. */
  async listRuntimes(): Promise<readonly RuntimeConfigView[]> {
    this.assertStarted()
    const stored = await this.config.store.list()
    const views: RuntimeConfigView[] = [
      ...this.config.configured.map((entry) => viewOfDefinition(entry)),
      ...stored.map((entry) => viewOfEntry(entry)),
    ]
    return views.sort((left, right) => left.id.localeCompare(right.id))
  }

  /** Create one GUI-managed runtime and refresh the virtual routes. */
  async createRuntime(input: RuntimeConfigInput): Promise<RuntimeConfigView> {
    this.assertNotConfigured(input.id)
    await this.assertProviderAvailable(input.id)
    const entry = await this.config.store.upsert(input)
    await this.refresh()
    return viewOfEntry(entry)
  }

  /**
   * Replace one GUI-managed runtime (optimistic revision) and refresh routes.
   * Omitted fields keep their persisted value, and environment additions are
   * merged per key: environment VALUES never leave the Host, so a browser edit
   * cannot echo them back and must not erase the keys it leaves out.
   */
  async updateRuntime(input: RuntimeConfigPatch, expectedRevision: number): Promise<RuntimeConfigView> {
    this.assertRegistryEditable(input.id)
    const current = await this.config.store.get(input.id)
    if (current === undefined) {
      throw new RuntimeError('NOT_FOUND', `no runtime "${input.id}"`, { details: { runtimeId: input.id } })
    }
    if (expectedRevision !== current.revision) {
      throw new RuntimeError(
        'CONFLICT',
        `runtime "${input.id}" changed concurrently (expected revision ${expectedRevision}, found ${current.revision})`,
        { details: { runtimeId: input.id } },
      )
    }
    await this.assertProviderAvailable(input.id)
    const merged: RuntimeConfigInput = {
      id: current.id,
      displayName: input.displayName ?? current.displayName,
      command: input.command ?? current.command,
      args: input.args ?? current.args,
      env: input.env === undefined ? current.env : { ...current.env, ...input.env },
      envPolicy: input.envPolicy ?? current.envPolicy,
      passEnv: input.passEnv ?? current.passEnv,
      ...((input.flavor ?? current.flavor) === undefined ? {} : { flavor: input.flavor ?? current.flavor }),
      enabled: input.enabled ?? current.enabled,
      nativeSubagents: input.nativeSubagents ?? current.nativeSubagents,
      models: input.models ?? current.models,
      ...((input.reasoning ?? current.reasoning) === undefined
        ? {}
        : { reasoning: input.reasoning ?? current.reasoning }),
      ...((input.runtimeOptions ?? current.runtimeOptions) === undefined
        ? {}
        : { runtimeOptions: input.runtimeOptions ?? current.runtimeOptions }),
    }
    const entry = await this.config.store.upsert(merged, current.revision)
    await this.refresh()
    return viewOfEntry(entry)
  }

  /**
   * Delete one GUI-managed runtime and unregister its virtual provider.
   *
   * Existing external sessions are history, not configuration: they keep
   * running from their live runtime handles while the Host is up, and their
   * durable bindings stay untouched. After a Host restart those sessions are
   * no longer resumable (their launch definition is gone), which is the
   * documented consequence of deleting a Harness.
   */
  async deleteRuntime(id: string, expectedRevision?: number): Promise<void> {
    this.assertRegistryEditable(id)
    await this.config.store.delete(id, expectedRevision)
    await this.refresh()
  }

  /** Enable or disable one GUI-managed runtime without touching its launch spec. */
  async setRuntimeEnabled(id: string, enabled: boolean): Promise<RuntimeConfigView> {
    this.assertRegistryEditable(id)
    const entry = await this.config.store.setEnabled(id, enabled)
    await this.refresh()
    return viewOfEntry(entry)
  }

  /**
   * Detect known harnesses present on the Host PATH.
   *
   * Presence only: the Host never executes a candidate while detecting, so a
   * found binary still needs the user's confirmation (and its own login state).
   * @returns every catalog harness found, with whether its id is already declared.
   */
  async detectKnownHarnesses(): Promise<readonly DetectedHarness[]> {
    this.assertStarted()
    const declared = new Set((await this.listRuntimes()).map((view) => view.id))
    return detectKnownHarnesses(this.config.knownHarnesses ?? [], (id) => declared.has(id))
  }

  /** Probe one runtime's harness (config or registry entry) without creating a session. */
  async probeRuntime(id: string, signal?: AbortSignal): Promise<AgentProbe> {
    const definition = await this.definitionFor(id)
    return this.hostCtx.externalAgentDsh.runtime.probeAgent(brandId<AgentDefinitionId>(definition.id), signal)
  }

  /**
   * Discover the harness's own model values and reasoning levels through a
   * short-lived probe session. The result is REPORTED, not persisted: the
   * registration form keeps it in its draft and saves it with the launch
   * spec, so a probe can never overwrite the user's persisted configuration.
   */
  async discoverRuntimeModels(id: string, signal?: AbortSignal): Promise<ModelDiscoveryResult> {
    const definition = await this.definitionFor(id)
    const result = await this.probeModels(definition, signal)
    const configured = this.config.configured.find((entry) => String(entry.definition.id) === id)
    if (configured === undefined) return result
    return {
      ...result,
      notes: [
        ...result.notes,
        'this runtime is declared in the cordis config; discovered models cannot be persisted from the GUI',
      ],
    }
  }

  /**
   * Discover models and reasoning levels for an unsaved launch spec, so the
   * registration form can fill in the model list before the runtime exists.
   * Nothing is persisted and no runtime definition is required.
   * @param launch - draft command, arguments, and environment of the form.
   * @param signal - caller cancellation.
   * @returns the discovered models, reasoning levels, and diagnostics.
   */
  async discoverDraftModels(
    launch: {
      readonly command: string
      readonly args?: readonly string[]
      readonly env?: Readonly<Record<string, string>>
      readonly envPolicy?: 'inherit' | 'minimal'
      readonly passEnv?: readonly string[]
      readonly flavor?: string
    },
    signal?: AbortSignal,
  ): Promise<ModelDiscoveryResult> {
    this.assertStarted()
    const command = launch.command.trim()
    if (command.length === 0) {
      throw new RuntimeError('INVALID_INPUT', 'model discovery needs a launch command', {})
    }
    const definition: AgentDefinition = {
      id: brandId<AgentDefinitionId>('draft'),
      displayName: 'Draft harness',
      runtimeId: brandId<AgentDefinition['runtimeId']>('acp'),
      launch: {
        command,
        args: [...(launch.args ?? [])],
        ...(launch.envPolicy === undefined ? {} : { envPolicy: launch.envPolicy }),
        ...(launch.passEnv === undefined ? {} : { passEnv: [...launch.passEnv] }),
        ...(launch.env === undefined ? {} : { env: { ...launch.env } }),
      },
      ...(launch.flavor === undefined ? {} : { flavor: launch.flavor }),
    }
    return this.probeModels(definition, signal)
  }

  /** Run one discovery probe under a bounded timeout. */
  private async probeModels(
    definition: AgentDefinition,
    signal: AbortSignal | undefined,
  ): Promise<ModelDiscoveryResult> {
    this.assertStarted()
    const discover = this.config.discoverModels
    if (discover === undefined) {
      throw new RuntimeError('UNSUPPORTED', 'model discovery is not available in this composition', {})
    }
    const controller = new AbortController()
    const onAbort = (): void => {
      controller.abort()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    controller.signal.addEventListener('abort', onAbort, { once: true })
    const timeout = setTimeout(() => {
      controller.abort()
    }, 60_000)
    try {
      return await discover(definition, controller.signal)
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
      controller.signal.removeEventListener('abort', onAbort)
    }
  }

  // ------------------------------------------------------------------
  // Virtual routes (called by the composition root synchronously)
  // ------------------------------------------------------------------

  /** Declared model ids for one virtual provider, or `undefined` when not routable. */
  declaredModels(providerId: string): readonly string[] | undefined {
    return this.routes.find((route) => route.providerId === providerId)?.models
  }

  /** Whether the id names a currently routable virtual provider. */
  isRoutedProvider(providerId: string): boolean {
    return this.routes.some((route) => route.providerId === providerId)
  }

  /**
   * Whether new sessions of one runtime opt into native-subagent delegation
   * (ADR-0015): the cordis config entry or the persisted registry entry
   * carries the flag. Unknown runtimes are simply not opted in.
   */
  async nativeSubagentsEnabled(runtimeId: string): Promise<boolean> {
    const configured = this.config.configured.find((entry) => String(entry.definition.id) === runtimeId)
    if (configured !== undefined) return configured.nativeSubagents === true
    const stored = await this.config.store.get(runtimeId)
    return stored?.nativeSubagents === true
  }

  /** The current provider info list contributed to the native catalog. */
  providers(): readonly LlmProviderInfo[] {
    return this.routes.map((route) => ({ id: route.providerId, name: route.displayName }))
  }

  private async refresh(): Promise<void> {
    await this.refreshRoutes()
    this.notifyDefinitions()
  }

  private notifyDefinitions(): void {
    const notify = this.config.onDefinitionsChanged
    if (notify === undefined) return
    try {
      notify(this.definitionsSnapshot())
    } catch (error: unknown) {
      this.hostCtx.logger.warn(
        `native session integration: definition snapshot callback failed: ${String(error)}`,
      )
    }
  }

  private definitionsSnapshot(): readonly AgentDefinition[] {
    return [...this.config.configured.map((entry) => entry.definition), ...this.storedDefinitionsCache]
  }

  private async refreshRoutes(): Promise<void> {
    const stored = await this.config.store.list()
    this.storedDefinitionsCache = stored.map(definitionOf)
    const routes: VirtualModelRoute[] = []
    for (const entry of this.config.configured) {
      if (!entry.enabled || entry.models.length === 0) continue
      routes.push({
        providerId: String(entry.definition.id),
        displayName: entry.definition.displayName,
        models: [...entry.models],
        ...(entry.reasoning === undefined ? {} : { reasoning: entry.reasoning }),
      })
    }
    for (const entry of stored) {
      if (!entry.enabled || entry.models.length === 0) continue
      routes.push({
        providerId: entry.id,
        displayName: entry.displayName,
        models: [...entry.models],
        ...(entry.reasoning === undefined ? {} : { reasoning: entry.reasoning }),
      })
    }
    routes.sort((left, right) => left.providerId.localeCompare(right.providerId))
    this.routes = routes
    const providers = routes.map((route) => route.providerId)
    if (providers.length === 0) {
      this.adapter?.setRoutes([])
      this.registration?.()
      this.registration = undefined
      return
    }
    if (!this.adapter) {
      const adapter = await createVirtualModelAdapter(routes, this.childStream)
      // A newer refresh may have removed the last provider during import.
      if (this.routes !== routes) return
      this.adapter = adapter
    }
    this.adapter.setRoutes(routes)
    if (this.registration === undefined) {
      this.registration = this.hostCtx.llm.registerAdapter(providers, this.adapter)
      return
    }
    this.registration.replace(providers)
  }

  // ------------------------------------------------------------------
  // Promotion
  // ------------------------------------------------------------------

  /**
   * DSH 0.3 routes both followup and steer through this Agent's public send
   * method. Reject BEFORE inbox admission (pre-step would already consume the
   * blank turn). Scope the override to this one live native instance, leave
   * non-waking injections alone and preserve the original property descriptor.
   */
  private guardAdmission(agent: Agent): void {
    const id = String(agent.id)
    if (this.admission.has(id)) return
    const original = agent.send
    const own = Object.getOwnPropertyDescriptor(agent, 'send')
    let active = true
    const guarded: Agent['send'] = function (this: Agent, message, target, wakeup) {
      if (active && wakeup) {
        throw new RuntimeError(
          'INVALID_STATE',
          'Switching to an external session. Wait for it to open, then send again.',
        )
      }
      return original.call(this, message, target, wakeup)
    }
    Object.defineProperty(agent, 'send', { configurable: true, writable: true, value: guarded })
    this.admission.set(id, {
      release() {
        active = false
        if (agent.send !== guarded) return
        if (own) Object.defineProperty(agent, 'send', own)
        else Reflect.deleteProperty(agent, 'send')
      },
    })
  }

  private releaseAdmission(id: string): void {
    this.admission.get(id)?.release()
    this.admission.delete(id)
  }

  /**
   * Settle a promoted source Session once the client has left it: release the
   * admission guard and, while the source's latest durable selection is still
   * the virtual pick, append the previous REAL selection so the seat stops
   * showing a label the Session cannot serve. The acknowledgement is valid
   * only against the durable promotion marker — the in-memory guard can be
   * gone after a restart — and a stale or wrong target is a no-op. Idempotent:
   * the settlement selection makes every later call a no-op.
   */
  acknowledgePromotion(sessionId: string, target: string): void {
    const session = this.hostCtx.sessions.get(SessionId(sessionId))
    if (session === undefined) return
    // A stale acknowledgement must never match: once the marker settled —
    // or a newer pick already replaced the target this ack was written for —
    // releasing the admission would unlock a source whose NEXT promotion is
    // already in flight, and settling would roll back underneath it.
    const state = this.promotionStateOf(session)
    if (state.settled || target === '' || state.target !== target) return
    this.releaseAdmission(sessionId)
    this.settlePromotedSource(session)
  }

  /**
   * Append the rollback selection to a promoted source that still stands on
   * its virtual pick. Shared by the client acknowledgement and the
   * client-less recovery on agent publication. Never uses a virtual value:
   * a persisted virtual default from an older version is not a fallback.
   */
  private settlePromotedSource(session: Session): void {
    if (this.hostCtx.sessions.get(session.id) !== session) return
    const state = this.promotionStateOf(session)
    if (state.target === undefined || state.settled) return
    const latest = this.latestSelectionOf(session)
    if (latest === undefined || !this.isVirtualSelection(latest)) return
    const fallback = this.previousSelectionOf(session) ?? this.captureDefault()
    if (fallback === undefined) return
    try {
      session.append([['model/selection', fallback]])
    } catch (error: unknown) {
      this.hostCtx.logger.warn(
        `native session "${String(session.id)}": settling the promoted source failed: ${String(error)}`,
      )
    }
  }

  private onSessionEvent(session: Session, event: SessionEvent): void {
    if (!this.started || event.type !== 'model/selection' || session.header.origin === 'subagent') return
    const selection = event.data as ModelSelection
    // The event lands durable before this listener runs; remembering the last
    // observed pick lets an in-flight promotion detect that a newer pick
    // superseded the one it was created for.
    this.observedSelections.set(session, selection)
    // Commit no longer writes a real selection. A real pick always ends the
    // current guard, even if a previous promotion of this source succeeded.
    if (!this.isVirtualSelection(selection)) this.releaseAdmission(session.id)
    this.handleSelection(session, selection)
  }

  private handleSelection(session: Session, selection: ModelSelection): void {
    const route = this.routes.find((candidate) => candidate.providerId === selection.provider)
    if (route === undefined || !route.models.includes(selection.model)) return
    const agent = this.hostCtx.agents.get(session.id)
    if (agent === undefined) return
    // A virtual pick on an ExternalAgent session is the handoff flow's
    // business; the default-model guard keeps the controller's background
    // "save as deployment default" from persisting the label.
    if (agent instanceof ExternalAgent) return
    const id = String(session.id)
    if (this.promoting.has(id)) {
      // A virtual → native → virtual sequence can re-enter before the first
      // create settles. The intermediate native choice released the guard.
      this.guardAdmission(agent)
      return
    }
    const state = this.promotionStateOf(session)
    if (state.target !== undefined && !state.settled) return
    const previousDefault = this.captureDefault()
    const previousSelection = this.previousSelectionOf(session) ?? previousDefault
    if (agent.status === 'running') {
      // A virtual pick on a busy native session can never promote: revert the
      // durable selection (deferred — this listener runs inside the append
      // publication) so a later explicit promoteSession does not replay it.
      // The revert still requires this exact pick to be the session's latest:
      // a newer selection observed before the microtask runs owns the seat.
      queueMicrotask(() => {
        if (!selectionEquals(this.currentPickOf(session), selection)) return
        this.refuseSelection(
          session,
          selection,
          previousSelection,
          'model switching while a turn is running is not supported',
        )
      })
      return
    }
    const blank = this.hostCtx.agents.turnBoundaryOf(session).lastTurn === 0
    if (!blank) {
      // Session.append refuses reentry while another append is being
      // published, and this listener runs inside that publication. Defer the
      // revert to the next microtask so the fail-closed write can land.
      queueMicrotask(() => {
        if (!selectionEquals(this.currentPickOf(session), selection)) return
        this.refuseSelection(
          session,
          selection,
          previousSelection,
          'cross-boundary model switching is not supported',
        )
      })
      return
    }
    this.promoting.add(id)
    void this.promote(session, selection, route, previousSelection)
      .catch(() => {
        // `promote` already reverted the selection and logged the cause.
      })
      .finally(() => {
        this.promoting.delete(id)
        this.redriveLatest(session, selection)
      })
  }

  /**
   * A virtual pick that arrived while a promotion for this session was in
   * flight was dropped by the in-flight guard; once that promotion settles,
   * re-drive the latest observed pick so the newer route is not lost.
   */
  private redriveLatest(session: Session, driven: ModelSelection): void {
    const latest = this.observedSelections.get(session)
    if (
      !this.started ||
      this.hostCtx.sessions.get(session.id) !== session ||
      latest === undefined ||
      selectionEquals(latest, driven)
    )
      return
    this.handleSelection(session, latest)
  }

  /**
   * Promote one native blank Session explicitly. The automatic `session/event`
   * listener normally does this at selection time; this entry point exists for
   * the Remote surface and deterministic tests. Idempotent: an already
   * promoted Session returns its external session id.
   * @param sessionId - native session that recorded a virtual selection.
   * @param signal - caller cancellation.
   * @returns the external session id.
   */
  async promoteSession(sessionId: string, signal?: AbortSignal): Promise<string> {
    this.assertStarted()
    signal?.throwIfAborted()
    const session = this.hostCtx.sessions.get(SessionId(sessionId))
    if (session === undefined) {
      throw new RuntimeError('NOT_FOUND', `no live session "${sessionId}"`, { details: { sessionId } })
    }
    const agent = this.hostCtx.agents.get(session.id)
    if (agent === undefined) {
      throw new RuntimeError('NOT_FOUND', `no live agent for session "${sessionId}"`, {
        details: { sessionId },
      })
    }
    if (agent instanceof ExternalAgent) {
      throw new RuntimeError('NOT_FOUND', `session "${sessionId}" is already an external session`, {
        details: { sessionId },
      })
    }
    const id = String(session.id)
    if (this.promoting.has(id)) {
      throw new RuntimeError('INVALID_STATE', `session "${sessionId}" already has a promotion in flight`, {
        details: { sessionId },
      })
    }
    const state = this.promotionStateOf(session)
    if (state.target !== undefined && !state.settled) return state.target
    const selection = this.pendingVirtualSelectionOf(session)
    if (selection === undefined) {
      throw new RuntimeError('INVALID_INPUT', `session "${sessionId}" has no virtual model selection`, {
        details: { sessionId },
      })
    }
    const route = this.routes.find((candidate) => candidate.providerId === selection.provider)
    if (route === undefined) {
      throw new RuntimeError('NOT_FOUND', `unknown virtual provider "${selection.provider}"`, {
        details: { sessionId },
      })
    }
    if (this.hostCtx.agents.turnBoundaryOf(session).lastTurn !== 0) {
      throw new RuntimeError(
        'INVALID_STATE',
        `session "${sessionId}" is not blank; promotion only applies before the first turn`,
        {
          details: { sessionId },
        },
      )
    }
    this.promoting.add(id)
    try {
      const live = await this.promote(
        session,
        selection,
        route,
        this.previousSelectionOf(session) ?? this.captureDefault(),
        signal,
      )
      return live
    } finally {
      this.promoting.delete(id)
      this.redriveLatest(session, selection)
    }
  }

  private async promote(
    session: Session,
    selection: ModelSelection,
    route: VirtualModelRoute,
    previousSelection: ModelSelection | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    const cwd = session.header.cwd
    // The external session created for this promotion; closed again whenever
    // the commit is refused so a stale target never lingers unpromoted.
    let live: LiveExternalAgent | undefined
    let committed = false
    try {
      const sourceAgent = this.hostCtx.agents.get(session.id)
      if (sourceAgent === undefined || sourceAgent instanceof ExternalAgent) {
        throw new RuntimeError('INVALID_STATE', 'native agent is no longer available')
      }
      this.guardAdmission(sourceAgent)
      if (cwd === undefined || cwd === '') {
        throw new RuntimeError(
          'INVALID_INPUT',
          'cannot promote to an external session: the native session has no working directory',
          { details: { sessionId: String(session.id) } },
        )
      }
      live = await this.hostCtx.externalAgentDsh.createSession({
        agentId: brandId<AgentDefinitionId>(route.providerId),
        cwd,
        modelSelection: selection,
      })
      if (!selectionEquals(this.currentPickOf(session), selection)) {
        // The user picked another model while the external session was being
        // created; never commit over that newer native pick.
        throw new RuntimeError(
          'INVALID_STATE',
          `session "${String(session.id)}" picked a newer model while promotion was in flight`,
          { details: { sessionId: String(session.id) } },
        )
      }
      const blocked = this.postCreateBlockReason(session, signal)
      if (blocked !== undefined) {
        throw new RuntimeError('INVALID_STATE', blocked, {
          details: { sessionId: String(session.id) },
        })
      }
      const marked = markPromotedSession(
        session,
        {
          sessionId: String(live.session.id),
          agentDefinitionId: route.providerId,
          model: selection.model,
        },
        (error) => {
          this.hostCtx.logger.warn(`native session "${session.id}" promotion record failed: ${String(error)}`)
        },
      )
      if (!marked) {
        // The marker is the browser's navigation signal; a session that cannot
        // be marked is never promoted — the created target goes away with it.
        throw new RuntimeError(
          'INVALID_STATE',
          `session "${String(session.id)}" refused the promotion marker`,
          { details: { sessionId: String(session.id) } },
        )
      }
      committed = true
      // The source keeps the user's virtual pick until the client acknowledges
      // it left (or the session is republished without one): reverting here
      // would flash the previous model on the view the user still looks at.
      return String(live.session.id)
    } catch (error: unknown) {
      if (live !== undefined && !committed) {
        try {
          await this.hostCtx.externalAgentDsh.closeSession(live.session.id)
        } catch (closeError: unknown) {
          this.hostCtx.logger.warn(
            `external session "${String(live.session.id)}" could not be closed after a refused promotion: ${String(closeError)}`,
          )
        }
      }
      // Revert only while this pick is still the session's latest: a newer
      // native pick owns the session and must never be reverted over.
      if (selectionEquals(this.currentPickOf(session), selection)) {
        this.hostCtx.logger.warn(
          `native session "${String(session.id)}": promotion to external runtime ` +
            `"${route.providerId}" failed; the virtual selection was reverted: ${String(error)}`,
        )
        this.refuseSelection(session, selection, previousSelection, promotionFailureText(error))
        this.releaseAdmission(session.id)
      } else {
        this.hostCtx.logger.warn(
          `native session "${String(session.id)}": promotion to external runtime ` +
            `"${route.providerId}" was superseded by a newer native pick: ${String(error)}`,
        )
      }
      throw error
    }
  }

  /**
   * Roll a refused virtual pick back exactly once, THEN record the failure so
   * the projection can show it: the rollback selection lands first and does
   * not clear the error it precedes.
   */
  private refuseSelection(
    session: Session,
    selection: ModelSelection,
    previousSelection: ModelSelection | undefined,
    reason: string,
  ): void {
    this.revertSelection(session, previousSelection, reason)
    markPromotedSession(
      session,
      {
        error: reason,
        agentDefinitionId: selection.provider,
        model: selection.model,
      },
      (error) => {
        this.hostCtx.logger.warn(
          `native session "${String(session.id)}" promotion failure record failed: ${String(error)}`,
        )
      },
    )
  }

  /**
   * Why a just-created promotion target must not commit: the caller aborted,
   * the native session was invalidated, its agent left or turned busy, or a
   * first turn started — all checked AFTER `createSession` returns.
   */
  private postCreateBlockReason(session: Session, signal?: AbortSignal): string | undefined {
    if (!this.started || signal?.aborted === true) {
      return `session "${String(session.id)}" promotion aborted before it could commit`
    }
    if (this.hostCtx.sessions.get(session.id) !== session) {
      return `session "${String(session.id)}" was closed while promotion was in flight`
    }
    const agent = this.hostCtx.agents.get(session.id)
    if (agent === undefined || agent instanceof ExternalAgent) {
      return `session "${String(session.id)}" changed hands while promotion was in flight`
    }
    if (agent.status === 'running') {
      return `session "${String(session.id)}" started a turn while promotion was in flight`
    }
    if (this.hostCtx.agents.turnBoundaryOf(session).lastTurn !== 0) {
      return `session "${String(session.id)}" is no longer blank; promotion only applies before the first turn`
    }
    return undefined
  }

  /** Put a native Session's durable model selection back to a real provider route. */
  private revertSelection(session: Session, previous: ModelSelection | undefined, reason: string): void {
    if (previous !== undefined) {
      try {
        session.append([['model/selection', previous]])
      } catch (error: unknown) {
        this.hostCtx.logger.warn(
          `native session "${String(session.id)}": reverting the virtual model selection failed: ${String(error)}`,
        )
      }
    }
    this.hostCtx.logger.warn(
      `native session "${String(session.id)}": ${reason}; the model selection was reverted`,
    )
  }

  /** Whether one selection points at a currently routable virtual provider. */
  private isVirtualSelection(selection: ModelSelection): boolean {
    return this.routes.some((route) => route.providerId === selection.provider)
  }

  /**
   * The deployment default to restore after a virtual selection: the current
   * default when it is a real provider route, else the last real default this
   * service observed. Never returns a virtual selection.
   */
  private captureDefault(): ModelSelection | undefined {
    const current = this.defaults().currentSelection()
    if (!this.isVirtualSelection(current)) this.lastGoodDefault = current
    return this.lastGoodDefault
  }

  /**
   * The durable promotion state of one session: the target of the LATEST
   * success marker (a re-promotion writes a new one; failure records have no
   * target and never count) and whether any real `model/selection` landed
   * after it — the settlement append or an explicit user pick, both of which
   * end the idempotence of repeated virtual picks.
   */
  private promotionStateOf(session: Session): { target?: string; settled: boolean } {
    let target: string | undefined
    let settled = false
    try {
      for (const event of session.ownEvents()) {
        const record = pluginRecordOf(event)
        if (record?.type === 'plugin:dsh-ear/promotion') {
          const data = (record.data ?? {}) as { readonly sessionId?: unknown }
          if (typeof data.sessionId === 'string' && data.sessionId !== '') {
            target = data.sessionId
            settled = false
          }
          continue
        }
        if (
          target !== undefined &&
          event.type === 'model/selection' &&
          !this.isVirtualSelection(event.data as ModelSelection)
        ) {
          settled = true
        }
      }
    } catch {
      // A session whose log cannot be read has nothing to protect against.
    }
    return target === undefined ? { settled } : { target, settled }
  }

  /** The host's default-model service; the inject list guarantees its presence. */
  private defaults(): AgentDefaultModelFace {
    const face = this.hostCtx.get('agentDefaultModel') as AgentDefaultModelFace | undefined
    if (face === undefined) {
      throw new Error('the agentDefaultModel service is not mounted on this host')
    }
    return face
  }

  /**
   * The pick the session currently stands on: the last selection this
   * listener observed, else the latest durable `model/selection`. Used to
   * detect a pick that superseded one an in-flight promotion was created for.
   */
  private currentPickOf(session: Session): ModelSelection | undefined {
    return this.observedSelections.get(session) ?? this.latestSelectionOf(session)
  }

  /** The session's most recent durable `model/selection`, virtual or real. */
  private latestSelectionOf(session: Session): ModelSelection | undefined {
    try {
      let found: ModelSelection | undefined
      for (const event of session.ownEvents()) {
        if (event.type !== 'model/selection') continue
        found = event.data as ModelSelection
      }
      return found
    } catch {
      return undefined
    }
  }

  /**
   * The promotion pick still pending on the session: its LATEST durable
   * `model/selection`, kept only while it is a virtual route. A real pick
   * recorded after the virtual one supersedes it and is never replayed.
   */
  private pendingVirtualSelectionOf(session: Session): ModelSelection | undefined {
    const latest = this.latestSelectionOf(session)
    return latest !== undefined && this.isVirtualSelection(latest) ? latest : undefined
  }

  /**
   * The last REAL model selection recorded on the session before the virtual
   * one, if any. Virtual selections are skipped: when the deployment default
   * was briefly virtual, the native prompt itself recorded that label and it
   * must never be used as the revert target.
   */
  private previousSelectionOf(session: Session): ModelSelection | undefined {
    try {
      let found: ModelSelection | undefined
      for (const event of session.ownEvents()) {
        if (event.type !== 'model/selection') continue
        const selection = event.data as ModelSelection
        if (!this.isVirtualSelection(selection)) found = selection
      }
      return found
    } catch {
      return undefined
    }
  }

  // ------------------------------------------------------------------
  // Validation helpers
  // ------------------------------------------------------------------

  private async definitionFor(id: string): Promise<AgentDefinition> {
    const configured = this.config.configured.find((entry) => String(entry.definition.id) === id)
    if (configured !== undefined) return configured.definition
    const entry = await this.config.store.get(id)
    if (entry === undefined) {
      throw new RuntimeError('NOT_FOUND', `no runtime "${id}"`, { details: { runtimeId: id } })
    }
    return definitionOf(entry)
  }

  private assertNotConfigured(id: string): void {
    if (this.config.configured.some((entry) => String(entry.definition.id) === id)) {
      throw new RuntimeError(
        'CONFLICT',
        `runtime "${id}" is declared in the cordis config and is read-only`,
        {
          details: { runtimeId: id },
        },
      )
    }
  }

  private assertRegistryEditable(id: string): void {
    this.assertNotConfigured(id)
  }

  private async assertProviderAvailable(id: string): Promise<void> {
    if (this.routes.some((route) => route.providerId === id)) return
    const collides = this.hostCtx.llm.listProviders().some((provider) => provider.id === id)
    if (collides) {
      throw new RuntimeError(
        'CONFLICT',
        `provider id "${id}" is already registered by another LLM adapter; choose a different runtime id`,
        { details: { runtimeId: id } },
      )
    }
  }

  /** Fail closed once the owning fiber is disposed. */
  private assertStarted(): void {
    if (!this.started) throw new Error('externalAgentNative integration is not started')
  }
}

/** Compact failure text for the durable promotion record. */
function promotionFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `promotion to the external session failed: ${message}`
}

function selectionEquals(left: ModelSelection | undefined, right: ModelSelection | undefined): boolean {
  return (
    left?.provider === right?.provider &&
    left?.model === right?.model &&
    left?.reasoningEffort === right?.reasoningEffort
  )
}

function viewOfDefinition(entry: ConfiguredRuntime): RuntimeConfigView {
  return {
    id: String(entry.definition.id),
    displayName: entry.definition.displayName,
    command: entry.definition.launch.command,
    args: [...entry.definition.launch.args],
    envKeys: Object.keys(entry.definition.launch.env ?? {}),
    envPolicy: entry.definition.launch.envPolicy ?? 'minimal',
    passEnv: [...(entry.definition.launch.passEnv ?? [])],
    ...(entry.definition.flavor === undefined ? {} : { flavor: entry.definition.flavor }),
    enabled: entry.enabled,
    nativeSubagents: entry.nativeSubagents ?? false,
    models: [...entry.models],
    ...(entry.reasoning === undefined ? {} : { reasoning: entry.reasoning }),
    source: 'config',
    editable: false,
  }
}

function viewOfEntry(entry: RuntimeConfigEntry): RuntimeConfigView {
  return {
    id: entry.id,
    displayName: entry.displayName,
    command: entry.command,
    args: [...entry.args],
    envKeys: Object.keys(entry.env),
    envPolicy: entry.envPolicy,
    passEnv: [...entry.passEnv],
    ...(entry.flavor === undefined ? {} : { flavor: entry.flavor }),
    enabled: entry.enabled,
    nativeSubagents: entry.nativeSubagents,
    models: [...entry.models],
    ...(entry.reasoning === undefined ? {} : { reasoning: entry.reasoning }),
    source: 'registry',
    editable: true,
    revision: entry.revision,
  }
}
