/**
 * Plugin-owned creation/resume transactions (ADR-0004 decision 2), mirroring
 * the public steps of the native agent-loop transaction without the loop:
 *
 * create: `sessions.prepare` → `sessionPersistence.create` → initialize
 *   (`sessions.enter/announce` → `agents.enter/announce`)
 * resume: `sessionPersistence.open('write')` → `read` →
 *   `interruptedTurnClosers` append → `sessions.prepare(seed+meta)` → same
 *   initialize with `source: 'resume'`.
 *
 * Every step uses package-entry exports only. Rollback runs in reverse and
 * never leaves a half-published session or agent.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentRegistry, ModelSelection, SessionStartSource } from '@deepseek-ai/dsh-agent'
import { SessionId, interruptedTurnClosers, SessionPreparation } from '@deepseek-ai/dsh-session'
import type { Session, SessionStore } from '@deepseek-ai/dsh-session'
import type {
  SessionPersistence,
  SessionHandle as PersistenceHandle,
} from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { InboxState } from '@deepseek-ai/dsh-agent'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { randomUUID } from 'node:crypto'
import { RuntimeError } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  ExternalAgentRuntimeApi,
  RuntimeBinding,
  RuntimeSessionHandle,
  RuntimeSessionId,
} from '@dsh-ear/contracts'
import { ExternalAgent } from '../agent/external-agent.ts'
import { applyHarnessSelection } from '../agent/harness-selection.ts'
import { SessionRecordWriter } from '../persistence/plugin-records.ts'
import type { OpenedBindingStore } from '../persistence/binding-store.ts'

/** Host services the transactions need, resolved once by the owning service. */
export interface LifecycleDeps {
  readonly hostCtx: Context
  readonly sessions: SessionStore
  readonly agents: AgentRegistry
  readonly persistence: SessionPersistence | undefined
  readonly bindings: OpenedBindingStore
  readonly inboxHandle: ProjectionHandle<InboxState>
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
}

/** A fully published external agent plus its ordered teardown. */
export interface LiveExternalAgent {
  readonly agent: ExternalAgent
  readonly session: Session
  readonly runtime: RuntimeSessionHandle
  readonly binding: RuntimeBinding
  /** Ordered teardown: agent → registries → persistence → scope. */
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
  },
): Promise<LiveExternalAgent> {
  const sessionId = request.sessionId ?? mintExternalSessionId()
  const runtime = await deps.runtime.createSession({
    agentId: request.agentId,
    cwd: request.cwd,
    sessionId: sessionId as unknown as RuntimeSessionId,
    host: { kind: 'dsh', ref: sessionId },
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
    agentId: AgentDefinitionId
    modelSelection?: ModelSelection
  },
): Promise<LiveExternalAgent> {
  const session = deps.sessions.prepare(request.sessionId, {
    meta: { cwd: request.cwd, agentPreset: EXTERNAL_SESSION_AGENT_PRESET },
  })
  using _preparation = SessionPreparation.create(session)
  const handle = await createHandle(deps, session)
  try {
    return await initialize(deps, {
      session,
      handle,
      runtime: request.runtime,
      source: 'startup',
      agentDefinitionId: request.agentId,
      binding: await requireBinding(deps, request.sessionId),
      ...(request.modelSelection === undefined
        ? {}
        : { modelSelection: request.modelSelection, writeModelSelection: true }),
    })
  } catch (error: unknown) {
    await handle?.close().catch(() => {})
    throw error
  }
}

async function requireBinding(deps: LifecycleDeps, sessionId: SessionId): Promise<RuntimeBinding> {
  const binding = await deps.bindings.store.get(sessionId as unknown as RuntimeSessionId)
  if (binding === undefined) {
    throw new RuntimeError('INTERNAL', `runtime session "${sessionId}" has no persisted binding`)
  }
  return binding
}

async function createHandle(deps: LifecycleDeps, session: Session): Promise<PersistenceHandle | undefined> {
  const persistence = deps.persistence
  if (persistence === undefined) return undefined
  return persistence.create(session.header, {
    inheritedEventCount: session.inheritedEventCount,
  })
}

/**
 * Re-attach one persisted external session: runtime resume (lazy) →
 * persistence write ownership → read + crash repair → prepare(seed) →
 * initialize with `source: 'resume'`. Failures detach the runtime handle and
 * leave the binding `active` so a later attempt can retry; the fail-closed
 * veto covers the unregistered window.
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
  const persistence = deps.persistence
  if (persistence === undefined) {
    await runtime.detach().catch(() => {})
    throw new Error(`cannot resume external session "${sessionId}": session persistence is not configured`)
  }
  let handle: PersistenceHandle | undefined
  try {
    handle = await persistence.open(sessionId, 'write')
    const coldRead = await handle.read(0)
    const persisted = coldRead.events
    const closers = interruptedTurnClosers(persisted)
    if (closers.length > 0) await handle.append(closers)
    const session = deps.sessions.prepare(sessionId, {
      seed: [...persisted, ...closers],
      meta: structuredClone(handle.header),
      inheritedEventCount: handle.inheritedEventCount,
      eventState: coldRead.eventState,
    })
    using _preparation = SessionPreparation.create(session)
    return await initialize(deps, {
      session,
      handle,
      runtime,
      source: 'resume',
      agentDefinitionId: binding.agentDefinitionId,
      binding,
      ...(lastModelSelection(persisted) === undefined
        ? {}
        : { modelSelection: lastModelSelection(persisted) as ModelSelection }),
    })
  } catch (error: unknown) {
    await handle?.close().catch(() => {})
    await runtime.detach().catch(() => {})
    throw error
  }
}

interface InitializeOptions {
  readonly session: Session
  readonly handle: PersistenceHandle | undefined
  readonly runtime: RuntimeSessionHandle
  readonly source: SessionStartSource
  readonly agentDefinitionId: AgentDefinitionId
  readonly binding: RuntimeBinding
  /** Virtual model selection recorded (resume) or to record (create). */
  readonly modelSelection?: ModelSelection
  /** Whether this transaction appends the selection (create) or it already exists (resume). */
  readonly writeModelSelection?: boolean
}

/** The most recent durable `model/selection` payload, if any. */
function lastModelSelection(events: readonly { type: string; data: unknown }[]): ModelSelection | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'model/selection') return event.data as ModelSelection
  }
  return undefined
}

/**
 * The shared publication tail: construct the agent, enter+announce the
 * session, enter+announce the agent. Rollback runs in reverse order.
 */
async function initialize(deps: LifecycleDeps, options: InitializeOptions): Promise<LiveExternalAgent> {
  const { session, handle, runtime, source } = options
  const lastTurn = deps.agents.turnBoundaryOf(session).lastTurn
  const records = new SessionRecordWriter(session)
  const agent = new ExternalAgent({
    hostCtx: deps.hostCtx,
    session,
    runtime,
    agentDefinitionId: options.agentDefinitionId,
    lastTurn,
    readInbox: deps.inboxHandle.readerFor(session),
    records,
    ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
    ...(deps.declaredModels === undefined ? {} : { declaredModels: deps.declaredModels }),
    ...(deps.handoff === undefined ? {} : { handoff: deps.handoff }),
  })
  let detachSession: (() => void) | undefined
  let detachAgent: (() => void) | undefined
  let scope: Scope | undefined
  try {
    detachSession = deps.sessions.enter(session)
    deps.sessions.announce(session)
    scope = agent.agentScope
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
  } catch (error: unknown) {
    // Reverse rollback: agent detach → session detach → handle close →
    // agent-level teardown (driver/records/runtime detach) → scope.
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
    await handle?.close().catch(() => {})
    await agent.dispose().catch(() => {})
    await scope?.dispose().catch(() => {})
    throw error
  }
  const live = {
    agent,
    session,
    runtime,
    binding: options.binding,
    async dispose(): Promise<void> {
      await agent.dispose()
      try {
        detachAgent?.()
      } finally {
        try {
          detachSession?.()
        } finally {
          try {
            await handle?.close()
          } finally {
            await scope?.dispose()
          }
        }
      }
    },
  }
  return live
}
