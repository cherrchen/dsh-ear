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
  ExternalSessionId,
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
import { NativeSubagentDelegation } from './subagents/delegation.ts'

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
  // A revoked connection can still carry delegation instructions until refreshed.
  private readonly pendingDelegationRemoval = new WeakSet<LiveExternalAgent>()
  private readonly delegationWrites = new WeakMap<LiveExternalAgent, Promise<unknown>>()
  private readonly resuming = new Map<SessionId, Promise<LiveExternalAgent>>()
  private readonly creating = new Set<Promise<LiveExternalAgent>>()
  private readonly workspaceAttachAttempted = new Set<SessionId>()
  private readonly disposers: (() => void | Promise<void>)[] = []
  private liveShutdown: Promise<void> | undefined
  private started = false
  /** The native-subagent delegation owner (ADR-0015), constructed in start(). */
  private delegation: NativeSubagentDelegation | undefined

  constructor(ctx: Context, config: DshIntegrationConfig) {
    super(ctx, 'externalAgentDsh')
    this.config = config
    this.hostCtx = ctx
    ctx.effect(() => this.start(), 'externalAgentDsh.start()')
  }

  /** The delegation owner; undefined until the service has started. */
  get subagentDelegation(): NativeSubagentDelegation | undefined {
    return this.delegation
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
    const delegation = new NativeSubagentDelegation({
      hostCtx: ctx,
      runtime: this.config.runtime,
      isVirtualProvider: (provider) => {
        const native = ctx.get('externalAgentNative') as
          { isRoutedProvider?: (id: string) => boolean } | undefined
        return native?.isRoutedProvider?.(provider) === true
      },
      liveAgentOf: (sessionId) => {
        const live = this.live.get(sessionId)
        return live?.agent
      },
      warn: (message) => ctx.logger.warn(message),
    })
    this.delegation = delegation
    const store = this.bindings.store
    this.disposers.push(
      installCreationVeto(ctx, store, (parentSession, childId) =>
        delegation.isRegisteredDelegation(parentSession, childId),
      ),
    )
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
      for (const dispose of this.disposers.splice(0)) await dispose()
      await delegation.dispose()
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
      ...(this.delegation === undefined
        ? {}
        : {
            delegation: {
              onSubagentMessage: (
                session: Session,
                senderChildId: string,
                kind: 'agent-message' | 'subagent-settled',
                text: string,
                stopReason?: string,
              ) =>
                this.delegation?.acceptSubagentMessage(session, senderChildId, kind, text, stopReason) ===
                true,
              drain: async (agent: ExternalAgent) => {
                await this.delegation?.drain(agent)
              },
              release: async (id) => {
                await this.delegation?.releaseSession(id)
              },
              restoreAccess: async (session: Session) => {
                const owner = this.delegation
                if (owner === undefined) return
                if (!owner.ledgerFor(session).enabled) return
                await owner.attachAndGrant(session.id as unknown as RuntimeSessionId)
              },
            },
          }),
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
      // The default-model guard on the native integration keeps the virtual
      // pick from being persisted as the deployment default.
      const live = await this.createSession({
        agentId: brandId<AgentDefinitionId>(selection.provider),
        cwd,
        modelSelection: selection,
      })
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
    // Delegation opt-in (ADR-0015 decision 3): a runtime whose configuration
    // carries the flag starts every new session with the three tools already
    // attached and granted — inside prepareTools, so the harness learns them
    // in the create RPC itself.
    const delegation = this.delegation
    const optedIn = delegation !== undefined && (await this.nativeSubagentsEnabled(String(request.agentId)))
    let preparedId: RuntimeSessionId | undefined
    const live = await createExternalSession(this.lifecycleDeps(), {
      agentId: request.agentId,
      cwd: request.cwd,
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      ...(request.modelSelection === undefined ? {} : { modelSelection: request.modelSelection }),
      ...(delegation === undefined || !optedIn
        ? {}
        : {
            prepareTools: async (sessionId) => {
              await delegation.attachAndGrant(sessionId)
              preparedId = sessionId
            },
          }),
    }).catch(async (error: unknown) => {
      // The runtime may fail after prepareTools but before returning a live
      // owner. Only clean up grants issued by this specific attempt.
      if (preparedId !== undefined) await delegation?.revokeAndDetach(preparedId).catch(() => {})
      throw error
    })
    if (delegation !== undefined && optedIn) {
      try {
        await delegation.writeAccessRecord(live.session, true)
      } catch (error: unknown) {
        await delegation.revokeAndDetach(live.session.id as unknown as RuntimeSessionId).catch(() => {})
        // dispose() only detaches for a later resume. A rejected creation
        // must also close the native session and retire its durable binding.
        await live.runtime.close().catch((closeError: unknown) => {
          this.hostCtx.logger.warn(
            `external session "${live.session.id}" rollback close failed: ${String(closeError)}`,
          )
        })
        await live.dispose().catch(() => {})
        this.hostCtx.logger.warn(
          `external session "${live.session.id}" delegation access record failed at creation: ${String(error)}`,
        )
        throw error
      }
    }
    await this.attachToWorkspaceOnce(live.session)
    this.live.set(live.session.id, live)
    return live
  }

  /**
   * Whether one runtime's configuration opts new sessions into native
   * subagent delegation. Hosts without the native-integration service treat
   * every runtime as opted out.
   */
  private async nativeSubagentsEnabled(runtimeId: string): Promise<boolean> {
    const native = this.hostCtx.get('externalAgentNative') as
      { nativeSubagentsEnabled?: (id: string) => Promise<boolean> } | undefined
    if (native?.nativeSubagentsEnabled === undefined) return false
    try {
      return await native.nativeSubagentsEnabled(runtimeId)
    } catch {
      return false
    }
  }

  /**
   * Cancel one harness-owned child session by its DSH session id (ADR-0016).
   * Resolves the owning live external session through the deterministic child
   * projection, then delegates to the runtime handle — unknown ids read
   * `NOT_FOUND`, non-cancellable ones `UNSUPPORTED`.
   */
  async cancelChildSession(dshChildId: SessionId): Promise<void> {
    for (const live of this.live.values()) {
      const externalId = live.children.externalIdForDshId(String(dshChildId))
      if (externalId === undefined) continue
      await live.runtime.cancelChildSession(brandId<ExternalSessionId>(externalId))
      return
    }
    throw new RuntimeError('NOT_FOUND', `no live harness-owned child session "${dshChildId}"`, {
      details: { sessionId: String(dshChildId) },
    })
  }

  /**
   * Enable or revoke native-subagent delegation for one live external
   * session (ADR-0015 decision 3).
   *
   * On a blank session, save the choice and defer MCP setup to the first prompt.
   * Once history exists, only a successful turn permits lazy re-attach.
   *
   * Disable takes effect immediately: grants are revoked and the tools
   * detach; running children keep running.
   */
  async setNativeSubagents(
    sessionId: SessionId,
    enabled: boolean,
  ): Promise<{ enabled: boolean; exposure: string }> {
    this.assertStarted()
    const delegation = this.delegation
    if (delegation === undefined) throw new Error('externalAgentDsh integration is not started')
    const live = this.live.get(sessionId)
    if (live === undefined) {
      throw new RuntimeError('NOT_FOUND', `no live external session "${sessionId}"`, {
        details: { sessionId },
      })
    }
    // Start the first operation synchronously to reserve maintenance or
    // revoke immediately. Later requests must see the preceding ledger write,
    // even when that operation failed or the caller did not await it.
    const previous = this.delegationWrites.get(live)
    const apply = () => this.updateDelegation(live, delegation, enabled)
    const write = previous ? previous.then(apply, apply) : apply()
    this.delegationWrites.set(live, write)
    try {
      return await write
    } finally {
      if (this.delegationWrites.get(live) === write) this.delegationWrites.delete(live)
    }
  }

  private async updateDelegation(
    live: LiveExternalAgent,
    delegation: NativeSubagentDelegation,
    enabled: boolean,
  ): Promise<{ enabled: boolean; exposure: string }> {
    const sessionId = live.session.id
    if (this.live.get(sessionId) !== live) throw new RuntimeError('NOT_FOUND', 'Session is no longer live')
    const runtimeSessionId = sessionId as unknown as RuntimeSessionId
    if (!enabled) {
      // Repeated off requests must preserve a pending connection refresh.
      if (!delegation.ledgerFor(live.session).enabled && !delegation.hasGrants(runtimeSessionId))
        return { enabled: false, exposure: 'detached' }
      if (delegation.hasGrants(runtimeSessionId)) this.pendingDelegationRemoval.add(live)
      const blank = this.turnHistory(live.session) === 'blank'
      // Revocation cannot edit an ACP prompt already in flight. Rebuild
      // the negotiated connection before the next submission.
      live.agent.deferToolSetup(
        this.pendingDelegationRemoval.has(live)
          ? async (signal) => {
              await this.refreshDelegation(live, blank, false, signal)
              this.pendingDelegationRemoval.delete(live)
            }
          : undefined,
      )
      await delegation.revokeAndDetach(runtimeSessionId)
      await delegation.writeAccessRecord(live.session, false)
      return { enabled: false, exposure: 'detached' }
    }
    const history = this.turnHistory(live.session)
    const snapshot = live.runtime.snapshot()
    if (
      snapshot.binding.resumeStrategy === 'none' &&
      (history !== 'blank' || !snapshot.canRefreshBlankSession)
    ) {
      throw new RuntimeError(
        'UNSUPPORTED',
        `the harness of external session "${sessionId}" cannot resume sessions; ` +
          `enable native subagents on the harness so new sessions start with them`,
        { details: { sessionId } },
      )
    }
    if (history === 'incomplete') {
      throw new RuntimeError('INVALID_STATE', 'Finish a turn successfully before enabling DSH subagents.', {
        details: { sessionId },
      })
    }
    // The re-attach transaction runs as maintenance: the agent refuses when
    // busy and holds the driver meanwhile, so no prompt can slip between the
    // idle check and the detach. A refusal surfaces as the same INVALID_STATE
    // the former upfront check produced.
    let transaction: Promise<void>
    try {
      transaction = live.agent.runMaintenance(async () => {
        if (history === 'blank') {
          await delegation.writeAccessRecord(live.session, true)
          live.agent.deferToolSetup(async (signal) => {
            if (!delegation.ledgerFor(live.session).enabled) return
            await delegation.attachAndGrant(runtimeSessionId)
            try {
              // Revocation may race asynchronous tool attachment.
              if (!delegation.ledgerFor(live.session).enabled) {
                await delegation.revokeAndDetach(runtimeSessionId)
                return
              }
              await this.refreshDelegation(live, true, true, signal)
              this.pendingDelegationRemoval.delete(live)
            } catch (error) {
              await delegation.revokeAndDetach(runtimeSessionId).catch(() => {})
              throw error
            }
          })
          return
        }
        await delegation.attachAndGrant(runtimeSessionId)
        try {
          await delegation.writeAccessRecord(live.session, true)
          await live.runtime.detach()
          this.pendingDelegationRemoval.delete(live)
        } catch (error: unknown) {
          // Half-enabled is never a valid end state: the grant dies with the
          // transaction so ledger, grants and attachment never disagree.
          await delegation.revokeAndDetach(runtimeSessionId).catch(() => {})
          throw error
        }
      })
    } catch {
      throw new RuntimeError(
        'INVALID_STATE',
        `external session "${sessionId}" is busy; native subagents can only be enabled while it is idle`,
        { details: { sessionId } },
      )
    }
    await transaction
    return { enabled: true, exposure: 'pending' }
  }

  // An ACP child can be announced before session/new completes. Such a
  // parent has no DSH turns yet but its native identity must be preserved.
  private async refreshDelegation(
    live: LiveExternalAgent,
    blank: boolean,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted()
    const snapshot = live.runtime.snapshot()
    if (snapshot.state === 'detached') return
    if (blank && snapshot.canRefreshBlankSession) {
      await live.runtime.refreshBlankSession({ signal, allowEmpty: !enabled })
    } else if (snapshot.binding.resumeStrategy !== 'none') {
      await live.runtime.detach()
    } else if (enabled) {
      throw new RuntimeError('UNSUPPORTED', 'Cannot replace a session with children or resume this harness')
    }
    // Without resume, revocation still takes effect on the live connection.
  }

  private turnHistory(session: Session): 'blank' | 'completed' | 'incomplete' {
    let started = false
    try {
      for (const event of session.ownEvents()) {
        if (event.type === 'turn/start') started = true
        if (event.type !== 'turn/end') continue
        started = true
        if (event.data.reason.kind === 'completed') return 'completed'
      }
    } catch {
      return 'incomplete'
    }
    return started ? 'incomplete' : 'blank'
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
