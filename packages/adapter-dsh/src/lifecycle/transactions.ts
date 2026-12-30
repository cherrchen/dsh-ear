/**
 * Plugin-owned creation/resume transactions (ADR-0004 decision 2), mirroring
 * the public steps of the native agent-loop transaction without the loop:
 *
 * create: `sessionData.create` → `sessions.prepare(data, create)` → initialize
 *   (`data.flush` → `sessions.enter/announce` → `agents.enter/announce`)
 * resume: require a mounted persistence backend → `sessionData.open(write)`
 *   (read + interrupted-turn repair owned by upstream) →
 *   `sessions.prepare(data, restore)` → `data.flush` → same initialize with
 *   `source: 'resume'`.
 *
 * Every step uses package-entry exports only. Rollback runs in reverse and
 * never leaves a half-published session or agent.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentRegistry, ModelSelection, SessionStartSource } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { pluginRecordOf, SessionPreparation } from '@deepseek-ai/dsh-session-store'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { randomUUID } from 'node:crypto'
import { RuntimeError } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  ExternalAgentRuntimeApi,
  RuntimeBinding,
  RuntimeEventEnvelope,
  RuntimeSessionHandle,
  RuntimeSessionId,
} from '@dsh-ear/contracts'
import { ExternalAgent } from '../agent/external-agent.ts'
import type { InboxProjectionState } from '../agent/inbox.ts'
import { applyHarnessSelection, HarnessSelectionSupport } from '../agent/harness-selection.ts'
import { type ExternalAgentRecord, SessionRecordWriter } from '../persistence/plugin-records.ts'
import { HarnessChildrenProjector } from '../subagents/harness-children.ts'
import type { OpenedBindingStore } from '../persistence/binding-store.ts'

/** Host services the transactions need, resolved once by the owning service. */
export interface LifecycleDeps {
  readonly hostCtx: Context
  readonly sessions: SessionStore
  readonly agents: AgentRegistry
  readonly sessionData: SessionDataService
  readonly bindings: OpenedBindingStore
  readonly inboxHandle: ProjectionHandle<InboxProjectionState>
  readonly runtime: ExternalAgentRuntimeApi
  /**
   * Declared virtual model ids per provider id (Phase B). Absent when the
   * native-integration service is not mounted; the ExternalAgent then relies
   * on the harness config option alone for same-runtime switches.
   */
  readonly declaredModels?: (providerId: string) => readonly string[] | undefined
  /**
   * Open a Session for a model an external session's harness does not serve.
   * Supplied by the integration service; absent keeps cross-runtime switching
   * unsupported.
   */
  readonly handoff?: (selection: ModelSelection, cwd: string | undefined) => Promise<string>
  /**
   * Native-subagent delegation wiring (ADR-0015). Absent disables every
   * delegation concern: no inbound hook, no drain, no re-grant on resume.
   */
  readonly delegation?: {
    /** Pull-only inbound hook handed to every ExternalAgent. */
    readonly onSubagentMessage: (
      session: Session,
      senderChildId: string,
      kind: 'agent-message' | 'subagent-settled',
      text: string,
      stopReason?: string,
    ) => boolean
    /** Drain descendants before agent disposal; failures are contained inside. */
    readonly drain: (agent: ExternalAgent) => Promise<void>
    /** Release the live ledger after all agent activity has stopped. */
    readonly release: (id: SessionId) => Promise<void>
    /**
     * Re-attach and re-grant the delegation tools for a resumed session whose
     * latest access record is enabled; runs BEFORE the lazy first attach.
     */
    readonly restoreAccess: (session: Session) => Promise<void>
  }
}

/** A fully published external agent plus its ordered teardown. */
export interface LiveExternalAgent {
  readonly agent: ExternalAgent
  readonly session: Session
  readonly runtime: RuntimeSessionHandle
  readonly binding: RuntimeBinding
  /** Harness-owned child projection tree (ADR-0016). */
  readonly children: HarnessChildrenProjector
  /** Ordered teardown: children → agent → scope → Session data close → registries. */
  dispose(): Promise<void>
}

/**
 * The `agentPreset` sentinel every external session records in its creation
 * header. It is deliberately NOT a registered preset id: when the plugin is
 * absent, the native session controller's resume path resolves the recorded
 * preset through `agentPresets.resolve` and fails closed with
 * `agent-preset/not-found` instead of restoring the session as a native
 * agent (second fail-closed layer behind the `agent/created` veto, ADR-0004).
 * The plugin never registers this id; nothing may select it for real.
 *
 * The value is also the session header's human-readable mode label: the
 * native agent-preset label renders an unknown id literally, so the sentinel
 * is the plugin's bare name rather than a subpath-like `dsh-ear/external`.
 * The external harness's own display name is rendered by this plugin's
 * header badge once the session has started.
 */
export const EXTERNAL_SESSION_AGENT_PRESET = 'dsh-ear'

/** Mint the shared DSH/runtime session identity for a new external session. */
export function mintExternalSessionId(): SessionId {
  return SessionId(`external-${randomUUID()}`)
}

/**
 * Child announcements can precede the create response. Keep just the child
 * stream and connection boundaries until the parent accepts catalog writes.
 * A partial stream cannot be projected safely, so overflow rejects creation.
 */
class PendingChildEvents {
  private readonly events: RuntimeEventEnvelope[] = []
  private unsubscribe: (() => void) | undefined
  private overflow = false

  readonly observe = (subscribe: RuntimeSessionHandle['subscribe']): void => {
    this.unsubscribe = subscribe((envelope) => {
      const type = envelope.event.type
      if (type !== 'child-session.updated' && type !== 'child-session.event' && type !== 'session.state')
        return
      if (this.events.length >= 1024) {
        this.overflow = true
        return
      }
      this.events.push(envelope)
    })
  }

  flush(projector: HarnessChildrenProjector): void {
    if (this.overflow)
      throw new RuntimeError('RUNTIME_FAILED', 'child event buffer overflow during session creation')
    for (const envelope of this.events) projector.handleEvent(envelope)
    this[Symbol.dispose]()
  }

  [Symbol.dispose](): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.events.length = 0
  }
}

/**
 * Create one external session end-to-end: runtime session first (no DSH side
 * effects), then the DSH publication transaction. Any failure after the
 * runtime create closes the runtime session (binding → `closed`).
 */
export async function createExternalSession(
  deps: LifecycleDeps,
  request: {
    agentId: AgentDefinitionId
    cwd: string
    sessionId?: SessionId
    /** Virtual model selection the user picked in the native picker. */
    modelSelection?: ModelSelection
    /**
     * Tool preparation hook threaded into `runtime.createSession` — runs
     * before the native session RPC so contributed tools are exposed at
     * session creation (ADR-0015 delegation opt-in).
     */
    prepareTools?: (sessionId: RuntimeSessionId) => Promise<void>
  },
): Promise<LiveExternalAgent> {
  const sessionId = request.sessionId ?? mintExternalSessionId()
  using pending = new PendingChildEvents()
  const runtime = await deps.runtime.createSession({
    prepareEvents: pending.observe,
    agentId: request.agentId,
    cwd: request.cwd,
    sessionId: sessionId as unknown as RuntimeSessionId,
    host: { kind: 'dsh', ref: sessionId },
    ...(request.prepareTools === undefined ? {} : { prepareTools: request.prepareTools }),
  })
  if (request.modelSelection !== undefined) {
    // The harness owns the actual model/effort vocabulary: write the user's
    // pick before the first prompt, but never fail the session over it — the
    // durable selection below is still the one the picker shows.
    try {
      await applyHarnessSelection(runtime, request.modelSelection)
    } catch (error: unknown) {
      deps.hostCtx.logger.warn(
        `external session "${sessionId}": applying the selected model to the harness failed: ${String(error)}`,
      )
    }
  }
  try {
    return await publishCreated(deps, {
      pending,
      sessionId,
      cwd: request.cwd,
      runtime,
      agentId: request.agentId,
      ...(request.modelSelection === undefined ? {} : { modelSelection: request.modelSelection }),
    })
  } catch (error: unknown) {
    await runtime.close().catch(() => {})
    throw error
  }
}

async function publishCreated(
  deps: LifecycleDeps,
  request: {
    sessionId: SessionId
    cwd: string
    runtime: RuntimeSessionHandle
    pending: PendingChildEvents
    agentId: AgentDefinitionId
    modelSelection?: ModelSelection
  },
): Promise<LiveExternalAgent> {
  const binding = await requireBinding(deps, request.sessionId)
  const data = await deps.sessionData.create(request.sessionId, {
    cwd: request.cwd,
    agentPreset: EXTERNAL_SESSION_AGENT_PRESET,
  })
  let session: Session
  try {
    session = deps.sessions.prepare(data, { mode: 'create' })
  } catch (error: unknown) {
    await data.close().catch(() => {})
    throw error
  }
  using preparation = SessionPreparation.create(session)
  return await initialize(deps, {
    session: preparation.session,
    data,
    runtime: request.runtime,
    source: 'startup',
    pending: request.pending,
    agentDefinitionId: request.agentId,
    binding,
    ...(request.modelSelection === undefined
      ? {}
      : { modelSelection: request.modelSelection, writeModelSelection: true }),
  })
}

async function requireBinding(deps: LifecycleDeps, sessionId: SessionId): Promise<RuntimeBinding> {
  const binding = await deps.bindings.store.get(sessionId as unknown as RuntimeSessionId)
  if (binding === undefined) {
    throw new RuntimeError('INTERNAL', `runtime session "${sessionId}" has no persisted binding`)
  }
  return binding
}

/**
 * Re-attach one persisted external session: runtime resume (lazy) → mounted
 * persistence check → Session data write ownership (upstream-owned read and
 * crash repair) → prepare(restore) → initialize with `source: 'resume'`.
 * Failures detach the runtime handle and leave the binding `active` so a later
 * attempt can retry; the fail-closed veto covers the unregistered window.
 */
export async function resumeExternalSession(
  deps: LifecycleDeps,
  sessionId: SessionId,
): Promise<LiveExternalAgent> {
  const binding = await deps.bindings.store.get(sessionId as unknown as RuntimeSessionId)
  if (binding === undefined) {
    throw new RuntimeError('NOT_FOUND', `no external session binding for "${sessionId}"`)
  }
  const runtime = await deps.runtime.resumeSession(sessionId as unknown as RuntimeSessionId, {
    attach: 'lazy',
  })
  using pending = new PendingChildEvents()
  pending.observe((listener) => runtime.subscribe(listener))
  if (deps.hostCtx.get('sessionPersistence') === undefined) {
    await runtime.detach().catch(() => {})
    throw new Error(`cannot resume external session "${sessionId}": session persistence is not configured`)
  }
  let data: SessionData | undefined
  let preparation: SessionPreparation | undefined
  let handedOff = false
  try {
    data = await deps.sessionData.open(sessionId, { mode: 'write' })
    const persisted = await data.readEvents()
    // A lazy handle has no config yet. Recover the controls previously
    // advertised for this session, even if its last snapshot omitted one.
    const selectionSupport = new HarnessSelectionSupport()
    let selection: ModelSelection | undefined
    for (const event of persisted) {
      if (event.type === 'model/selection') selection = event.data
      const record = pluginRecordOf(event)
      if (record?.type !== 'plugin:dsh-ear/session') continue
      const fact = (record.data as ExternalAgentRecord | undefined)?.event
      if (fact?.type === 'config.updated' && Array.isArray(fact.options))
        selectionSupport.observe(fact.options.filter((option) => option?.id !== undefined))
    }
    preparation = SessionPreparation.create(deps.sessions.prepare(data, { mode: 'restore' }))
    await data.flush()
    const owned = data
    data = undefined
    handedOff = true
    const live = await initialize(deps, {
      session: preparation.session,
      data: owned,
      runtime,
      source: 'resume',
      selectionSupport,
      pending,
      agentDefinitionId: binding.agentDefinitionId,
      binding,
      ...(selection === undefined ? {} : { modelSelection: selection }),
    })
    // Delegation access survives restarts through the session's own ledger:
    // when the latest access record is enabled, the tools re-attach and
    // re-grant here — before the first input triggers the lazy re-attach,
    // so the harness learns them at session/load (ADR-0015 decision 3).
    // Contained: a re-grant failure must not reject the resume of an
    // already-published agent — the session simply comes back without the
    // delegation tools and the next toggle/access write can retry.
    if (deps.delegation !== undefined) {
      try {
        await deps.delegation.restoreAccess(live.session)
      } catch (error: unknown) {
        deps.hostCtx.logger.warn(
          `external session "${live.session.id}" delegation access restore failed; ` +
            `resuming without the delegation tools: ${String(error)}`,
        )
      }
    }
    return live
  } catch (error: unknown) {
    if (!handedOff) {
      await data?.close().catch(() => {})
      await runtime.detach().catch(() => {})
    }
    throw error
  } finally {
    preparation?.[Symbol.dispose]()
  }
}

interface InitializeOptions {
  readonly session: Session
  readonly data: SessionData
  readonly runtime: RuntimeSessionHandle
  readonly pending: PendingChildEvents
  readonly source: SessionStartSource
  readonly agentDefinitionId: AgentDefinitionId
  readonly binding: RuntimeBinding
  /** Virtual model selection recorded (resume) or to record (create). */
  readonly modelSelection?: ModelSelection
  readonly selectionSupport?: HarnessSelectionSupport
  /** Whether this transaction appends the selection (create) or it already exists (resume). */
  readonly writeModelSelection?: boolean
}

/**
 * The shared publication tail: construct the agent, flush the constructor
 * suffix, enter+announce the session, enter+announce the agent. Rollback runs
 * in reverse order and closes the Session data exactly once.
 */
async function initialize(deps: LifecycleDeps, options: InitializeOptions): Promise<LiveExternalAgent> {
  const { session, data, runtime, source } = options
  let agent: ExternalAgent | undefined
  let detachSession: (() => void) | undefined
  let detachAgent: (() => void) | undefined
  let scope: Scope | undefined
  // The harness-children projector (ADR-0016) is fed from the same runtime
  // stream as the agent but owns every child-scoped fact; parent recording
  // is untouched. It materializes before the agent so the approval bridge
  // can name child titles in its ask reasons.
  const projector = new HarnessChildrenProjector({
    hostCtx: deps.hostCtx,
    rootSession: session,
    agentDefinitionId: options.agentDefinitionId,
    sessions: deps.sessions,
    sessionData: deps.sessionData,
  })
  let unsubscribeProjector: () => void
  try {
    const lastTurn = deps.agents.turnBoundaryOf(session).lastTurn
    const records = new SessionRecordWriter(session, undefined, (error) => {
      deps.hostCtx.logger.warn(`external session "${session.id}" binding record failed: ${String(error)}`)
    })
    agent = new ExternalAgent({
      hostCtx: deps.hostCtx,
      session,
      runtime,
      agentDefinitionId: options.agentDefinitionId,
      lastTurn,
      readInbox: deps.inboxHandle.readerFor(session),
      records,
      ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
      ...(options.selectionSupport ? { selectionSupport: options.selectionSupport } : {}),
      ...(deps.declaredModels === undefined ? {} : { declaredModels: deps.declaredModels }),
      ...(deps.handoff === undefined ? {} : { handoff: deps.handoff }),
      childTitle: (childSessionId) => projector.childTitle(childSessionId),
      ...(deps.delegation === undefined
        ? {}
        : {
            onSubagentMessage: (
              senderChildId: string,
              kind: 'agent-message' | 'subagent-settled',
              text: string,
              stopReason?: string,
            ) => deps.delegation?.onSubagentMessage(session, senderChildId, kind, text, stopReason) === true,
          }),
    })
    scope = agent.agentScope
    // Constructor seed and restore markers must reach storage before store
    // entry hands live-event persistence to the mounted backend.
    await data.flush()
    detachSession = deps.sessions.enter(session)
    deps.sessions.announce(session)
    // Writes are open after announce; only crash repair can have left an
    // interrupted unopened-step claim, so a fresh session makes this a no-op.
    agent.restoreInterruptedClaims()
    detachAgent = deps.agents.enter(agent)
    await deps.agents.announce(agent, source)
    // The ownership marker lands only after a fully published agent, so a
    // vetoed or failed announce leaves no marker in a rolled-back log.
    records.markBound(options.binding)
    // The virtual model selection is a native event (not a plugin record):
    // the native picker projects it, so an external session shows the model
    // the user actually picked. Only the create transaction writes it; on
    // resume it is already in the replayed prefix.
    if (options.modelSelection !== undefined && options.writeModelSelection === true) {
      session.append([['model/selection', options.modelSelection]])
    }
    // Same window for the attach-advertised config snapshot: eager attach
    // emitted `config.updated` before this writer existed; lazy attach will
    // emit the event itself on first input. Only non-empty sets record.
    const advertised = options.runtime.configOptions()
    if (advertised.length > 0) records.writeConfigOptions(advertised)
    // Crash repair (ADR-0016): children still active when the previous host
    // died are marked disconnected; replayed history is never re-recorded.
    if (source === 'resume') await projector.repairAfterResume()
    // Switch subscriptions synchronously after publication and crash repair.
    options.pending.flush(projector)
    unsubscribeProjector = runtime.subscribe((envelope) => projector.handleEvent(envelope))
  } catch (error: unknown) {
    // Reverse rollback: agent quiescence (including runtime detach) →
    // scope → Session data close → registries.
    await projector.dispose().catch(() => {})
    if (agent === undefined) await runtime.detach().catch(() => {})
    else await agent.dispose().catch(() => {})
    await scope?.dispose().catch(() => {})
    await data.close().catch(() => {})
    try {
      detachAgent?.()
    } catch {
      // Rollback best-effort; the primary error wins.
    }
    try {
      detachSession?.()
    } catch {
      // Rollback best-effort.
    }
    throw error
  }
  const live = {
    agent,
    session,
    runtime,
    binding: options.binding,
    children: projector,
    async dispose(): Promise<void> {
      // Harness-owned children close leaf-first BEFORE the parent's teardown
      // (ADR-0016): the projector's dispose also serves as the disconnect
      // trigger for still-active children.
      unsubscribeProjector()
      await projector.dispose()
      // Descendants drain BEFORE the agent's own teardown: a disposed parent
      // cannot be the ancestor authority of a live child, and the drain's
      // interrupt admission needs the exact live agent (ADR-0015 decision 8).
      if (deps.delegation !== undefined) await deps.delegation.drain(agent)
      try {
        await agent.dispose().finally(() => deps.delegation?.release(session.id))
      } finally {
        try {
          await scope?.dispose()
        } finally {
          try {
            await data.close()
          } finally {
            try {
              detachAgent?.()
            } finally {
              detachSession?.()
            }
          }
        }
      }
    },
  }
  return live
}
