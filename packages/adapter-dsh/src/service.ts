/**
 * `DshIntegrationService`: the cordis service that owns the DSH side of the
 * integration — binding store, inbox projection, creation veto, live-agent
 * registry, and eager lazy re-registration of active bindings at startup.
 *
 * Provided under the key `externalAgentDsh`; the runtime API itself is
 * provided separately by the composition root as `externalAgentRuntime`.
 */

import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-data'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { RuntimeError, brandId } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  ExternalAgentRuntimeApi,
  ExternalAgentRuntimeProjection,
  RuntimeBinding,
  RuntimeSessionId,
} from '@dsh-ear/contracts'
import { openBindingStore } from './persistence/binding-store.ts'
import type { OpenedBindingStore } from './persistence/binding-store.ts'
import { inboxProjectionDefinition } from './agent/inbox.ts'
import type { InboxProjectionState } from './agent/inbox.ts'
import { externalAgentRuntimeProjectionDefinition } from './projection/external-runtime.ts'
import type {} from './projection/map.ts'
import { ExternalAgent } from './agent/external-agent.ts'
import { createExternalSession, resumeExternalSession } from './lifecycle/transactions.ts'
import type { LifecycleDeps, LiveExternalAgent } from './lifecycle/transactions.ts'
import { installBlankReuseGuard } from './lifecycle/blank-reuse.ts'
import { installCreationVeto } from './lifecycle/veto.ts'
import { installPresetSelectGuard } from './lifecycle/preset-guard.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The DSH-side integration service (this package). */
    externalAgentDsh: DshIntegrationService
  }
}

/** Construction config: the already-composed runtime service. */
export interface DshIntegrationConfig {
  readonly runtime: ExternalAgentRuntimeApi
  /**
   * Declared virtual model ids per provider id (Phase B). The composition
   * root wires this to the native-integration registry; absent when that
   * service is not mounted.
   */
  readonly declaredModels?: (providerId: string) => readonly string[] | undefined
  /**
   * Pre-opened binding store shared with the runtime service. The domain
   * facility enforces single-open per name, so the composition root opens it
   * once and hands the same handle to both consumers; when absent this
   * service opens (and closes) its own.
   */
  readonly bindings?: OpenedBindingStore
}

/**
 * Structural slice of `dsh-workspace`'s `WorkspaceRegistry`, reached through
 * `ctx.get` because the workspace stack is an optional host mount (web
 * profile) rather than a declared peer of this package.
 */
interface WorkspaceRegistryLike {
  resolveByPath(path: string): Promise<{ attachSession(sessionId: SessionId): Promise<void> } | undefined>
}

/**
 * Structural face of the host's `agentDefaultModel` service. Typed locally
 * rather than imported so this package does not take a run-time dependency on
 * a package it only reads through `ctx.get`.
 */
interface AgentDefaultModelFace {
  currentSelection(): ModelSelection
  saveSelection(selection: ModelSelection): Promise<void>
}

/** Delays at which the deployment default is restored after a virtual pick. */
const HANDOFF_DEFAULT_RESTORE_DELAYS_MS = [0, 150, 600] as const

export class DshIntegrationService extends Service {
  static inject = [
    'agents',
    'sessions',
    'sessionData',
    'sessionProjections',
    'tools',
    'systemPrompt',
    'storageDomain',
    'externalAgentRuntimeCompat',
  ]

  private readonly config: DshIntegrationConfig
  /** Construction-time context; `this.ctx` inside a remotely called method can be the caller's shadow. */
  private readonly hostCtx: Context
  private bindings: OpenedBindingStore | undefined
  private ownsBindings = false
  private inboxHandle: ProjectionHandle<InboxProjectionState> | undefined
  private externalRuntimeHandle: ProjectionHandle<ExternalAgentRuntimeProjection> | undefined
  private readonly live = new Map<SessionId, LiveExternalAgent>()
  private readonly resuming = new Map<SessionId, Promise<LiveExternalAgent>>()
  private readonly creating = new Set<Promise<LiveExternalAgent>>()
  private readonly workspaceAttachAttempted = new Set<SessionId>()
  private readonly disposers: (() => void | Promise<void>)[] = []
  private readonly defaultRestoreTimers = new Set<ReturnType<typeof setTimeout>>()
  private liveShutdown: Promise<void> | undefined
  private started = false

  constructor(ctx: Context, config: DshIntegrationConfig) {
    super(ctx, 'externalAgentDsh')
    this.config = config
    this.hostCtx = ctx
    ctx.effect(() => this.start(), 'externalAgentDsh.start()')
  }

  /** The composed runtime API (same object the composition root provides). */
  get runtime(): ExternalAgentRuntimeApi {
    return this.config.runtime
  }

  /** All currently live external agents, keyed by shared session id. */
  liveAgents(): ReadonlyMap<SessionId, LiveExternalAgent> {
    return this.live
  }

  private async start(): Promise<() => Promise<void>> {
    const ctx = this.hostCtx
    if (this.config.bindings !== undefined) {
      this.bindings = this.config.bindings
    } else {
      this.bindings = await openBindingStore(ctx)
      this.ownsBindings = true
    }
    // Live-session teardown must run while the optional persistence backend's
    // `session/event` listeners are still mounted. The service itself cannot
    // require that optional backend, so this child declares the dependency:
    // cordis unloads dependents before the provider's resources, and both
    // teardown paths join the same idempotent live-agent shutdown.
    const persistenceTeardown = ctx.plugin({
      name: 'dsh-ear/session-persistence-teardown',
      inject: ['sessionPersistence'],
      apply: (pluginCtx) => {
        pluginCtx.effect(
          () => async () => {
            await this.shutdownLiveAgents()
          },
          'externalAgentDsh.persistenceTeardown()',
        )
      },
    })
    this.disposers.push(() => persistenceTeardown.dispose())
    this.inboxHandle = await ctx.sessionProjections.register(inboxProjectionDefinition)
    this.externalRuntimeHandle = await ctx.sessionProjections.register(
      externalAgentRuntimeProjectionDefinition,
    )
    const store = this.bindings.store
    this.disposers.push(installCreationVeto(ctx, store))
    // The optional controller may mount after EAR or restart independently.
    const reuse = ctx.plugin({
      name: 'dsh-ear/blank-reuse',
      inject: ['sessionController'],
      apply: (child) => {
        child.effect(() => installBlankReuseGuard(child, store), 'externalAgentDsh.blankReuse()')
      },
    })
    this.disposers.push(() => reuse.dispose())
    // Blank external sessions must be declined by the native New Session
    // probe as `agent-preset/locked`; a raw dsh-scope error would fail it.
    this.disposers.push(installPresetSelectGuard(ctx, (agent) => agent instanceof ExternalAgent))
    this.started = true
    // Eager lazy re-registration: every active dsh-hosted binding gets its
    // agent published now (runtime attach stays lazy until first input).
    const bindings = await this.bindings.store.list()
    const candidates = bindings.filter(
      (binding) => binding.status === 'active' && binding.host?.kind === 'dsh',
    )
    await Promise.allSettled(
      candidates.map(async (binding) => {
        const sessionId = binding.sessionId as unknown as SessionId
        try {
          // resumeSession also re-runs the workspace attach, healing sessions
          // created before a workspace owned their cwd.
          await this.resumeSession(sessionId)
        } catch (error: unknown) {
          ctx.logger.warn(
            `external agent "${sessionId}": cold re-registration failed ` +
              `(session stays unregistered; the creation veto protects it): ${String(error)}`,
          )
        }
      }),
    )
    return async () => {
      await this.shutdownLiveAgents()
      for (const timer of this.defaultRestoreTimers) clearTimeout(timer)
      this.defaultRestoreTimers.clear()
      for (const dispose of this.disposers.splice(0)) await dispose()
      await this.inboxHandle?.dispose()
      await this.externalRuntimeHandle?.dispose()
      if (this.ownsBindings) await this.bindings?.close()
    }
  }

  /**
   * Idempotently stop every live external agent. The service teardown and
   * the optional persistence-dependent child both enter here; whichever
   * starts first owns the work while the other joins it.
   */
  private shutdownLiveAgents(): Promise<void> {
    this.liveShutdown ??= (async () => {
      this.started = false
      // In-flight creates and resumes settle before `live` is touched: their
      // continuations either land in `live` (and are disposed below) or fail
      // through `rejectIfStopped`.
      await Promise.allSettled([...this.resuming.values(), ...this.creating])
      for (const live of this.live.values()) {
        await live.dispose().catch((error: unknown) => {
          this.hostCtx.logger.warn(`external agent "${live.session.id}": dispose failed: ${String(error)}`)
        })
      }
      this.live.clear()
    })()
    return this.liveShutdown
  }

  private lifecycleDeps(): LifecycleDeps {
    const ctx = this.hostCtx
    return {
      hostCtx: ctx,
      sessions: ctx.sessions,
      agents: ctx.agents,
      sessionData: ctx.sessionData,
      bindings: this.bindings as OpenedBindingStore,
      inboxHandle: this.inboxHandle as ProjectionHandle<InboxProjectionState>,
      runtime: this.config.runtime,
      ...(this.config.declaredModels === undefined ? {} : { declaredModels: this.config.declaredModels }),
      handoff: (selection: ModelSelection, cwd: string | undefined) => this.handoff(selection, cwd),
    }
  }

  /**
   * Open the Session a cross-runtime pick asked for: a currently routed
   * external provider becomes a new external session for that harness, and
   * any other provider becomes a fresh native blank Session in the same
   * working directory. The external session that made the request stays in
   * history and is never rewritten.
   * @param selection - provider/model/effort the user picked.
   * @param cwd - working directory of the requesting external session.
   * @returns the id of the opened Session.
   */
  async handoff(selection: ModelSelection, cwd: string | undefined): Promise<string> {
    this.assertStarted()
    if (cwd === undefined || cwd === '') {
      throw new RuntimeError(
        'INVALID_INPUT',
        'cannot open another Session for this model: the external session has no working directory',
        { details: { provider: selection.provider } },
      )
    }
    const native = this.hostCtx.get('externalAgentNative')
    if (native !== undefined && native.isRoutedProvider(selection.provider)) {
      const live = await this.createSession({
        agentId: brandId<AgentDefinitionId>(selection.provider),
        cwd,
        modelSelection: selection,
      })
      // The session controller saves the picked selection as the deployment
      // default right after `model.select` returns. A virtual label must never
      // become it, so restore the last real default once that write lands.
      const previous = native.realDefault()
      if (previous !== undefined) this.restoreDefaultAfterHandoff(previous, native)
      return String(live.session.id)
    }
    await mkdir(cwd, { recursive: true })
    const sessionId = SessionId(`session-${randomUUID()}`)
    const created = await this.hostCtx.agents.create({
      sessionId,
      agentOptions: {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      },
      meta: { cwd },
      setup: (agentCtx) => {
        installModelSelection(agentCtx)
      },
    })
    await this.attachToWorkspace(sessionId, cwd)
    // Record the pick the same way a picker selection does, so the new
    // Session's model seat and durable history show the model the user chose.
    created.agent.session.append([['model/selection', selection]])
    return String(created.agent.session.id)
  }

  /**
   * Create and publish one external session. The returned handle is the live
   * agent; the durable binding is owned by the runtime service.
   */
  async createSession(request: {
    agentId: AgentDefinitionId
    cwd: string
    sessionId?: SessionId
    /** Virtual model selection to record on the new session (Phase B). */
    modelSelection?: ModelSelection
  }): Promise<LiveExternalAgent> {
    this.assertStarted()
    const pending = this.createAndPublish(request).then((live) => this.rejectIfStopped(live))
    this.creating.add(pending)
    try {
      return await pending
    } finally {
      this.creating.delete(pending)
    }
  }

  private async createAndPublish(request: {
    agentId: AgentDefinitionId
    cwd: string
    sessionId?: SessionId
    modelSelection?: ModelSelection
  }): Promise<LiveExternalAgent> {
    const live = await createExternalSession(this.lifecycleDeps(), {
      agentId: request.agentId,
      cwd: request.cwd,
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      ...(request.modelSelection === undefined ? {} : { modelSelection: request.modelSelection }),
    })
    await this.attachToWorkspaceOnce(live.session)
    this.live.set(live.session.id, live)
    return live
  }

  /** Resume (or lazily re-attach) one persisted external session. */
  async resumeSession(sessionId: SessionId): Promise<LiveExternalAgent> {
    this.assertStarted()
    const existing = this.live.get(sessionId)
    if (existing !== undefined) return existing
    const pending = this.resuming.get(sessionId)
    if (pending !== undefined) return pending
    const transaction = this.resumeAndPublish(sessionId).then((live) => this.rejectIfStopped(live))
    this.resuming.set(sessionId, transaction)
    try {
      return await transaction
    } finally {
      this.resuming.delete(sessionId)
    }
  }

  /**
   * A lifecycle call that resolves after teardown began must not hand back a
   * live agent: the disposer drains in-flight work before touching `live`,
   * so the agent is disposed here (idempotently — the disposer may already
   * have run its own pass) and the call fails like `assertStarted`.
   */
  private async rejectIfStopped(live: LiveExternalAgent): Promise<LiveExternalAgent> {
    if (this.started) return live
    await live.dispose().catch((error: unknown) => {
      this.hostCtx.logger.warn(
        `external agent "${live.session.id}": dispose after shutdown failed: ${String(error)}`,
      )
    })
    throw new Error('externalAgentDsh integration is not started')
  }

  private async resumeAndPublish(sessionId: SessionId): Promise<LiveExternalAgent> {
    const live = await resumeExternalSession(this.lifecycleDeps(), sessionId)
    // Resume re-runs the attach so sessions created before this wiring (or
    // while the workspace was registered later) heal their grouping.
    await this.attachToWorkspaceOnce(live.session)
    this.live.set(sessionId, live)
    return live
  }

  /** One attach attempt per session; `attachSession` itself is idempotent. */
  private async attachToWorkspaceOnce(session: Session): Promise<void> {
    if (this.workspaceAttachAttempted.has(session.id)) return
    this.workspaceAttachAttempted.add(session.id)
    await this.attachToWorkspace(session.id, session.header.cwd)
  }

  /**
   * Best-effort Workspace accounting mirroring the native `session.create`
   * workspaceId branch: when the session cwd resolves to a registered
   * Workspace's canonical path the session is attached to it, so grouping
   * surfaces and the hero composer treat it like any workspace session.
   * Hosts without a workspace registry and unmatched cwds leave the session
   * ungrouped — the same outcome a native cwd-only `session.create` produces.
   * Attach is idempotent, so failures here never fail the lifecycle call.
   */
  private async attachToWorkspace(sessionId: SessionId, cwd: string | undefined): Promise<void> {
    if (cwd === undefined || cwd === '') return
    const registry = this.hostCtx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
    if (registry === undefined || typeof registry.resolveByPath !== 'function') return
    try {
      const workspace = await registry.resolveByPath(cwd)
      if (workspace === undefined || typeof workspace.attachSession !== 'function') return
      await workspace.attachSession(sessionId)
    } catch (error) {
      this.hostCtx.logger.warn(
        `external session "${sessionId}": workspace attach failed (session stays ungrouped): ${String(error)}`,
      )
    }
  }

  /**
   * Put the deployment default back to a real provider after a handoff picked
   * a virtual label. Multiple delayed attempts cover the controller's
   * background write ordering without reading private state; a default that
   * already names a real provider is left alone.
   * @param previous - last real default observed before the pick.
   * @param native - native-integration face answering whether a provider is virtual.
   */
  private restoreDefaultAfterHandoff(
    previous: ModelSelection,
    native: { isRoutedProvider(providerId: string): boolean },
  ): void {
    const defaults = this.hostCtx.get('agentDefaultModel') as AgentDefaultModelFace | undefined
    if (defaults === undefined) return
    for (const delay of HANDOFF_DEFAULT_RESTORE_DELAYS_MS) {
      const timer = setTimeout(() => {
        this.defaultRestoreTimers.delete(timer)
        const current = defaults.currentSelection()
        if (current.provider === previous.provider && current.model === previous.model) return
        if (!native.isRoutedProvider(current.provider)) return
        void defaults.saveSelection(previous).catch((error: unknown) => {
          this.hostCtx.logger.warn(
            `external session handoff: restoring the deployment default failed: ${String(error)}`,
          )
        })
      }, delay)
      this.defaultRestoreTimers.add(timer)
    }
  }

  /** The persisted binding for one session id, live or cold. */
  async getBinding(sessionId: SessionId): Promise<RuntimeBinding | undefined> {
    this.assertStarted()
    return this.bindings?.store.get(sessionId as unknown as RuntimeSessionId)
  }

  /** All persisted bindings. */
  async listBindings(): Promise<readonly RuntimeBinding[]> {
    this.assertStarted()
    return this.bindings?.store.list() ?? []
  }

  /**
   * Explicitly close one external session (runtime close + teardown).
   *
   * A session with no live agent and no runtime handle is closed through a
   * lazy resume: `attach: 'lazy'` never opens a connection, and `close()` on
   * the detached handle only persists the closed binding — the harness is
   * never spawned. When the binding cannot be resumed at all (agent
   * definition or runtime gone, or `unrecoverable`) the binding is marked
   * closed directly so an explicit close always lands.
   */
  async closeSession(sessionId: SessionId): Promise<void> {
    this.assertStarted()
    const bindings = this.bindings as OpenedBindingStore
    const runtimeId = sessionId as unknown as RuntimeSessionId
    const pending = this.resuming.get(sessionId)
    if (pending !== undefined) await pending.catch(() => {})
    // A create mints its session id inside the transaction, so it cannot be
    // awaited by id: drain every in-flight create before deciding the live
    // map is complete for this id.
    await Promise.allSettled(this.creating)
    const live = this.live.get(sessionId)
    if (live !== undefined) {
      await live.runtime.close()
      this.live.delete(sessionId)
      await live.dispose()
      return
    }
    const handle = this.config.runtime.getSession(runtimeId)
    if (handle !== undefined) {
      await handle.close()
      return
    }
    const binding = await bindings.store.get(runtimeId)
    if (binding === undefined) {
      throw new RuntimeError('NOT_FOUND', `no session or binding for ${sessionId}`, {
        details: { sessionId },
      })
    }
    if (binding.status === 'closed') return
    if (binding.status === 'active') {
      try {
        const resumed = await this.config.runtime.resumeSession(runtimeId, { attach: 'lazy' })
        await resumed.close()
        return
      } catch (error) {
        if (
          !(error instanceof RuntimeError) ||
          (error.code !== 'NOT_FOUND' && error.code !== 'RESUME_UNAVAILABLE')
        ) {
          throw error
        }
        // The agent definition or runtime is gone — persist the close below.
      }
    }
    const next: RuntimeBinding = {
      ...binding,
      status: 'closed',
      updatedAt: Date.now(),
      revision: binding.revision + 1,
    }
    await bindings.store.put(next, binding.revision)
  }

  private assertStarted(): void {
    if (!this.started || this.bindings === undefined) {
      throw new Error('externalAgentDsh integration is not started')
    }
  }
}
