/**
 * Native-subagent delegation (ADR-0015): the three controlled tools an
 * enabled external session can call to delegate work to DSH-NATIVE
 * subagents. DSH stays the execution authority — this module only resolves
 * the model/preset/depth the same way the native delegation tool does,
 * reserves and registers the child identity in the delegation ledger
 * BEFORE calling upstream, and reports results pull-only through the
 * status tool. Nothing is ever pushed into a paid harness turn.
 *
 * One instance per host, owned by the integration service. Tools are
 * registered once on the shared contributor; per-session access is the
 * attach+grant pair recorded in the session's own ledger.
 *
 * @module @dsh-ear/adapter-dsh/subagents/delegation
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { brandId } from '@dsh-ear/contracts'
import type {
  ContributedToolId,
  ContributedToolName,
  ExternalAgentRuntimeApi,
  JsonObject,
  RuntimeSessionId,
  ToolContributor,
  ToolContributorId,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolGrant,
  ToolRegistration,
} from '@dsh-ear/contracts'
import { writeDelegationRecord } from '../persistence/plugin-records.ts'
import type { ExternalDelegationRecord } from '../persistence/plugin-records.ts'
import { ExternalAgent } from '../agent/external-agent.ts'
import {
  DELEGATION_OUTPUT_CAP,
  DELEGATION_MESSAGE_CAP,
  DelegationLedger,
  capDelegationText,
  delegationPromptHash,
} from './ledger.ts'
import type { DelegationTask } from './ledger.ts'

/** The contributor identity every delegation tool is registered under. */
export const DELEGATION_CONTRIBUTOR = 'dsh-ear.native-subagents'

/** Tool names exposed to the harness. */
export const DELEGATION_TOOL_NAMES = {
  start: 'dsh_subagent_start',
  status: 'dsh_subagent_status',
  cancel: 'dsh_subagent_cancel',
} as const

export const DELEGATION_INSTRUCTIONS =
  'When delegating, use only dsh_subagent_start. Never use built-in harness subagents or spawn agents via shell. ' +
  'Read results with dsh_subagent_status (use wait_seconds while running). Stop tasks with dsh_subagent_cancel. ' +
  'If DSH delegation is unavailable, report it instead of falling back to another agent.'

/** Upstream provider every delegation targets: the in-process continuable backend. */
const SPAWN_PROVIDER = 'spawn'

/**
 * Structural face of the upstream `ctx.subagents` service. Reached through
 * `ctx.get` because the package is an optional host mount, never a peer.
 */
export interface SubagentsFace {
  startActivation(spec: {
    readonly provider: string
    readonly label: string
    readonly name?: string
    readonly childId: SessionId
    readonly prompt: readonly { readonly type: 'text'; readonly text: string }[]
    readonly parent: Agent
    readonly signal: AbortSignal
    readonly delivery: 'caller'
    readonly agentOptions?: {
      readonly provider?: string
      readonly model?: string
      readonly reasoningEffort?: string
    }
    readonly agentPreset?: string
    readonly maxDepth?: number
  }): Promise<SubagentActivationFace>
  interrupt(childId: SessionId, authority: { readonly kind: 'ancestor'; readonly agent: Agent }): void
  resolveMaxDepth(configured?: number): number | undefined
  getProvider(name: string): { readonly continuable?: true } | undefined
  drainDescendants(parents: readonly Agent[]): Promise<void>
}

/** The activation slice delegation consumes. */
export interface SubagentActivationFace {
  readonly childId: SessionId
  readonly name: string
  readonly result: Promise<{
    readonly output: readonly { readonly type: string; readonly text?: string }[]
    readonly stopReason: string
    readonly diagnostic?: string
  }>
  dispose(): Promise<void>
}

/** Structural face of the host's subagent model-selection setting. */
interface SubagentModelSelectionFace {
  defaultRoute(): { readonly provider: string; readonly model: string } | undefined
}

/** Structural face of the host's agent-preset registry. */
interface AgentPresetsFace {
  readonly defaultId: string | undefined
}

/** Structural face of the host's deployment default-model service. */
interface AgentDefaultModelFace {
  currentSelection(): ModelSelection
}

/** Everything the delegation owner needs, supplied by the integration service. */
export interface DelegationDeps {
  readonly hostCtx: Context
  readonly runtime: ExternalAgentRuntimeApi
  /** Whether a provider id is a currently routed virtual external runtime. */
  readonly isVirtualProvider: (provider: string) => boolean
  /** Resolve the live external agent for a session id, when it is one. */
  readonly liveAgentOf: (sessionId: SessionId) => ExternalAgent | undefined
  readonly warn: (message: string) => void
}

/**
 * The delegation owner. Created once by the integration service; the veto
 * predicate and the pull-only inbound hook close over it.
 */
export class NativeSubagentDelegation {
  private readonly contributor: ToolContributor
  private readonly registrations: ToolRegistration[] = []
  private readonly ledgers = new Map<SessionId, DelegationLedger>()
  /** In-flight starts per session+requestId: identical concurrent calls share one upstream start. */
  private readonly inFlight = new Map<
    string,
    { readonly promptHash: string; readonly promise: Promise<ToolExecutionResult> }
  >()
  /** Waiters parked in a status call, woken by settlement/message events. */
  private readonly waiters = new Map<SessionId, Set<() => void>>()
  /**
   * Live upstream activation handles per session+childId, held from
   * publication until the result settles. Cancellation disposes through
   * this handle — `interrupt` alone is a no-op while the child has no
   * current turn, which would let the cancelled run happen anyway.
   */
  private readonly activations = new Map<string, SubagentActivationFace>()
  /**
   * Starts whose upstream call has not resolved yet, per session+childId.
   * A cancel landing in this window aborts the start's own signal; the
   * start continuation then rolls back or disposes right after publication.
   */
  private readonly pendingStarts = new Map<
    string,
    { readonly controller: AbortController; readonly settled: Promise<void> }
  >()
  /** Issued grants per session+tool, for exact revocation on disable. */
  private readonly grants = new Map<string, ToolGrant[]>()
  /** Serial tail of ledger writes per session, so record order mirrors causality. */
  private readonly writeTails = new Map<SessionId, Promise<void>>()
  private readonly toolIds: readonly ContributedToolId[]

  constructor(private readonly deps: DelegationDeps) {
    this.contributor = deps.runtime.tools.contributor(brandId<ToolContributorId>(DELEGATION_CONTRIBUTOR))
    const start = this.contributor.register(
      {
        name: brandId<ContributedToolName>(DELEGATION_TOOL_NAMES.start),
        sessionInstructions: DELEGATION_INSTRUCTIONS,
        description:
          DELEGATION_INSTRUCTIONS +
          ' ' +
          'Returns once the subagent accepted the task; fetch its result with dsh_subagent_status. ' +
          'The subagent works independently — do not poll in tight loops; wait with wait_seconds instead.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            description: { type: 'string', description: 'A short (3-5 word) task label, for display.' },
            prompt: { type: 'string', description: 'The complete task instructions for the subagent.' },
            name: {
              type: 'string',
              description:
                'Optional short unique name: lower-case letters, digits, hyphens; starts with a letter; at most 32 characters.',
            },
            request_id: {
              type: 'string',
              description:
                'Optional idempotence key: a repeated call with the identical task returns the same subagent.',
            },
          },
          required: ['description', 'prompt'],
        },
        timeoutMs: 60_000,
      },
      (args, context) => this.guarded(() => this.startTask(args, context)),
    )
    const status = this.contributor.register(
      {
        name: brandId<ContributedToolName>(DELEGATION_TOOL_NAMES.status),
        description:
          'Read the state and result of one delegated subagent task, or of all of them. ' +
          'With wait_seconds, resolves as soon as the task reaches a terminal state or a new child message arrives, ' +
          'or when the wait elapses — never use it in a tight polling loop.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: {
              type: 'string',
              description: 'The subagent id returned by dsh_subagent_start; omit to list all tasks.',
            },
            wait_seconds: {
              type: 'number',
              description: 'Optional wait up to 45 seconds for a terminal state or a new message.',
            },
          },
        },
        timeoutMs: 60_000,
      },
      (args, context) => this.guarded(() => this.statusOf(args, context)),
    )
    const cancel = this.contributor.register(
      {
        name: brandId<ContributedToolName>(DELEGATION_TOOL_NAMES.cancel),
        description:
          'Ask a delegated subagent to stop. Idempotent: a finished task reports its terminal state unchanged.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: 'The subagent id returned by dsh_subagent_start.' },
          },
          required: ['id'],
        },
        timeoutMs: 60_000,
      },
      (args, context) => this.guarded(() => this.cancelTask(args, context)),
    )
    this.registrations.push(start, status, cancel)
    this.toolIds = [start.toolId, status.toolId, cancel.toolId]
  }

  /** Unregister everything (plugin unload). */
  async dispose(): Promise<void> {
    for (const registration of this.registrations.splice(0)) await registration.dispose()
  }

  // ------------------------------------------------------------------
  // Ledger access
  // ------------------------------------------------------------------

  /**
   * The ledger of one session, folding it from the durable log on first
   * access. Live writes apply through {@link record} afterwards, so the
   * fold runs exactly once per materialization; a dropped entry re-folds
   * from the log, which already holds every fact the previous incarnation
   * wrote.
   */
  ledgerFor(session: Session): DelegationLedger {
    const existing = this.ledgers.get(session.id)
    if (existing !== undefined) return existing
    const folded = DelegationLedger.fold(session)
    this.ledgers.set(session.id, folded)
    return folded
  }

  /** Whether the ledger is already materialized for one session (no fold). */
  peekLedger(sessionId: SessionId): DelegationLedger | undefined {
    return this.ledgers.get(sessionId)
  }

  hasGrants(id: RuntimeSessionId): boolean {
    return this.toolIds.some((toolId) => this.grants.has(grantKey(id, toolId)))
  }

  /** Final disposal only. A transport detach keeps its ledger and tool access. */
  async releaseSession(sessionId: SessionId): Promise<void> {
    const id = sessionId as unknown as RuntimeSessionId
    if (this.hasGrants(id)) {
      await this.revokeAndDetach(id)
    }
    await this.writeTails.get(sessionId)
    this.ledgers.delete(sessionId)
    this.writeTails.delete(sessionId)
    for (const wake of this.waiters.get(sessionId) ?? []) wake()
    this.waiters.delete(sessionId)
  }

  /**
   * Append one fact to the session ledger: durable record first, then the
   * in-memory fold, serialized per session so the two never disagree about
   * order. `gate` failures propagate (the caller abandons the operation);
   * every later fact is best-effort — the runtime truth is upstream's.
   */
  private async record(
    session: Session,
    fact: ExternalDelegationRecord,
    mode: 'gate' | 'best-effort',
  ): Promise<void> {
    // A late activation result after disposal must not rebuild a released
    // ledger or recreate a write tail. Only a gate can open the ledger.
    const ledger = mode === 'gate' ? this.ledgerFor(session) : this.ledgers.get(session.id)
    if (ledger === undefined) return
    const tail = this.writeTails.get(session.id) ?? Promise.resolve()
    const next = tail.then(() => {
      const written = writeDelegationRecord(session, fact, mode, (error: unknown) => {
        this.deps.warn(
          `delegation ledger record failed for session "${String(session.id)}": ${String(error)}`,
        )
      })
      if (written) ledger.apply(fact)
    })
    this.writeTails.set(
      session.id,
      next.catch(() => {}),
    )
    await next
    this.wake(session.id)
  }

  /** Wake every parked status waiter of one session. */
  private wake(sessionId: SessionId): void {
    for (const wake of this.waiters.get(sessionId) ?? []) wake()
  }

  // ------------------------------------------------------------------
  // Access grant lifecycle
  // ------------------------------------------------------------------

  /**
   * Attach and grant the three tools to one session. Used inside
   * `prepareTools` at creation and before the lazy re-attach on resume —
   * the harness only learns MCP servers at session creation/load.
   */
  async attachAndGrant(sessionId: RuntimeSessionId): Promise<void> {
    try {
      for (const toolId of this.toolIds) {
        await this.contributor.attach(sessionId, toolId)
        const grant = this.contributor.grant(sessionId, toolId)
        const key = grantKey(sessionId, toolId)
        const list = this.grants.get(key) ?? []
        list.push(grant)
        this.grants.set(key, list)
      }
    } catch (error: unknown) {
      // A partial attach is never a valid end state: revoke whatever landed
      // and detach the rest before the caller sees the failure.
      await this.revokeAndDetach(sessionId).catch(() => {})
      throw error
    }
  }

  /** Revoke every outstanding grant, then detach; takes effect immediately. */
  async revokeAndDetach(sessionId: RuntimeSessionId): Promise<void> {
    for (const toolId of this.toolIds) {
      const key = grantKey(sessionId, toolId)
      for (const grant of this.grants.get(key) ?? []) this.contributor.revoke(grant.grantId)
      this.grants.delete(key)
    }
    for (const toolId of this.toolIds) {
      await this.contributor.detach(sessionId, toolId).catch(() => {})
    }
  }

  // ------------------------------------------------------------------
  // Pull-only inbound (ADR-0015 decision 7)
  // ------------------------------------------------------------------

  /**
   * The hook ExternalAgent calls for `agent-message` / `subagent-settled`
   * sources. Accepts exactly when the sender is a registered child of this
   * session — everything else falls through to the existing behaviour.
   * An accepted message becomes a ledger fact and NOTHING else: no inbox
   * entry, no harness turn.
   */
  readonly acceptSubagentMessage = (
    session: Session,
    senderChildId: string,
    kind: 'agent-message' | 'subagent-settled',
    text: string,
    stopReason?: string,
  ): boolean => {
    const ledger = this.ledgers.get(session.id)
    if (ledger === undefined || !ledger.isRegisteredChild(senderChildId)) return false
    if (kind === 'agent-message') {
      const capped = capDelegationText(text, DELEGATION_MESSAGE_CAP)
      void this.record(
        session,
        {
          kind: 'message',
          childId: senderChildId,
          text: capped.text,
          ...(capped.truncated ? { truncated: true } : {}),
        },
        'best-effort',
      ).catch(() => {})
      return true
    }
    // subagent-settled: a follow-up run the native UI drove ended; its
    // result updates the task the same way an owned activation would.
    const capped = capDelegationText(text, DELEGATION_OUTPUT_CAP)
    void this.record(
      session,
      {
        kind: 'settled',
        childId: senderChildId,
        stopReason: stopReason ?? 'completed',
        output: capped.text,
        ...(capped.truncated ? { truncated: true } : {}),
      },
      'best-effort',
    ).catch(() => {})
    return true
  }

  // ------------------------------------------------------------------
  // Creation-veto predicate (ADR-0015 decision 5)
  // ------------------------------------------------------------------

  /**
   * Whether the childId holds a registered, never-failed ticket in the
   * ledger of the given parent session. Folds the parent's durable log when
   * the ledger is not in memory, so a cold-resumed child is admitted.
   */
  isRegisteredDelegation(parentSession: Session, childId: string): boolean {
    return this.ledgerFor(parentSession).isRegisteredChild(childId)
  }

  /**
   * Drain every descendant of a disposing external agent. Bounded by
   * upstream's own teardown only; failures are logged, never thrown —
   * disposal must complete. Parked status waiters resolve with the
   * interrupted state rather than hanging the agent's idle wait.
   */
  async drain(agent: Agent): Promise<void> {
    const subagents = this.subagents()
    if (subagents !== undefined) {
      try {
        await subagents.drainDescendants([agent])
      } catch (error: unknown) {
        this.deps.warn(`external agent "${String(agent.id)}": draining subagents failed: ${String(error)}`)
      }
    }
    const ledger = this.ledgers.get(agent.id)
    ledger?.closeInterrupted()
    const prefix = `${String(agent.id)}\x1f`
    for (const key of this.activations.keys()) {
      if (key.startsWith(prefix)) this.activations.delete(key)
    }
    for (const [key, pending] of this.pendingStarts) {
      if (key.startsWith(prefix)) {
        pending.controller.abort()
        this.pendingStarts.delete(key)
      }
    }
    this.wake(agent.id)
  }

  /**
   * Record the session's delegation access state. Written at creation
   * opt-in and by the per-session toggle; the resume path folds the latest
   * record to decide whether the tools re-attach.
   */
  async writeAccessRecord(session: Session, enabled: boolean): Promise<void> {
    await this.record(session, { kind: 'access', enabled }, 'gate')
  }

  // ------------------------------------------------------------------
  // Tool handlers
  // ------------------------------------------------------------------

  /** Contain every handler failure into an isError result with a stable `code: message` text. */
  private async guarded(run: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> {
    try {
      return await run()
    } catch (error: unknown) {
      return errorResult(errorText(error))
    }
  }

  private async startTask(args: JsonObject, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    const description = stringArg(args, 'description', true) as string
    const prompt = stringArg(args, 'prompt', true) as string
    const name = stringArg(args, 'name', false)
    const requestId = stringArg(args, 'request_id', false)
    const sessionId = context.sessionId as unknown as SessionId
    const { agent, session } = this.requireAgent(sessionId)
    const ledger = this.ledgerFor(session)
    if (!ledger.enabled) {
      return errorResult('UNAUTHORIZED: native subagent delegation is not enabled for this session')
    }
    const promptHash = delegationPromptHash(`${description}\x1f${prompt}\x1f${name ?? ''}`)

    if (requestId !== undefined) {
      const existing = ledger.list().find((task) => task.requestId === requestId)
      if (existing !== undefined) {
        if (existing.promptHash !== promptHash) {
          return errorResult(
            `CONFLICT: request_id "${requestId}" was already used for a different task in this session`,
          )
        }
        // Identical repeat: join the in-flight start or report the task.
        const pending = this.inFlight.get(inFlightKey(sessionId, requestId))
        if (pending !== undefined) return pending.promise
        return jsonResult(taskView(existing))
      }
      const pending = this.inFlight.get(inFlightKey(sessionId, requestId))
      if (pending !== undefined) {
        if (pending.promptHash !== promptHash) {
          return errorResult(
            `CONFLICT: request_id "${requestId}" was already used for a different task in this session`,
          )
        }
        return pending.promise
      }
    }

    const startPromise = this.startTaskUnchecked({
      description,
      prompt,
      ...(name === undefined ? {} : { name }),
      ...(requestId === undefined ? {} : { requestId }),
      promptHash,
      agent,
      session,
      ledger,
      signal: context.signal,
    })
    if (requestId === undefined) return startPromise
    this.inFlight.set(inFlightKey(sessionId, requestId), { promptHash, promise: startPromise })
    try {
      return await startPromise
    } finally {
      this.inFlight.delete(inFlightKey(sessionId, requestId))
    }
  }

  private async startTaskUnchecked(inputs: {
    readonly description: string
    readonly prompt: string
    readonly name?: string
    readonly requestId?: string
    readonly promptHash: string
    readonly agent: ExternalAgent
    readonly session: Session
    readonly ledger: DelegationLedger
    readonly signal: AbortSignal
  }): Promise<ToolExecutionResult> {
    const { agent, session, ledger, signal } = inputs
    const { description, prompt, name, requestId, promptHash } = inputs

    const subagents = this.subagents()
    if (subagents === undefined) {
      return errorResult('UNAVAILABLE: the host does not provide the subagent service')
    }
    const provider = subagents.getProvider(SPAWN_PROVIDER)
    if (provider === undefined || provider.continuable !== true) {
      return errorResult(
        `UNAVAILABLE: the "${SPAWN_PROVIDER}" subagent provider is not registered or not continuable`,
      )
    }

    const route = this.resolveRoute()
    if (!('provider' in route)) return route.error
    const maxDepth = subagents.resolveMaxDepth(undefined)
    const presets = this.deps.hostCtx.get('agentPresets') as AgentPresetsFace | undefined

    // Reserve the child identity and write the ticket BEFORE calling
    // upstream: the veto admits exactly this (parent, childId) pair, and a
    // failed gate append abandons the start without touching upstream.
    const childId = SessionId(`session-${randomUUID()}`)
    const key = activationKey(session.id, String(childId))
    // The start's own signal rides alongside the tool execution's: a cancel
    // landing while upstream is still publishing aborts only this start,
    // and an abandoned execution never leaves a running orphan behind.
    const controller = new AbortController()
    const startSignal = AbortSignal.any([signal, controller.signal])
    const startSettled = Promise.withResolvers<void>()
    this.pendingStarts.set(key, { controller, settled: startSettled.promise })
    try {
      try {
        await this.record(
          session,
          {
            kind: 'requested',
            childId: String(childId),
            ...(requestId === undefined ? {} : { requestId }),
            label: description,
            ...(name === undefined ? {} : { name }),
            promptHash,
          },
          'gate',
        )
      } catch (error: unknown) {
        return errorResult(errorText(error))
      }

      let activation: SubagentActivationFace
      try {
        activation = await subagents.startActivation({
          provider: SPAWN_PROVIDER,
          label: description,
          ...(name === undefined ? {} : { name }),
          childId,
          prompt: [{ type: 'text', text: prompt }],
          parent: agent,
          signal: startSignal,
          delivery: 'caller',
          agentOptions: {
            provider: route.provider,
            model: route.model,
            ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
          },
          ...(presets?.defaultId === undefined ? {} : { agentPreset: presets.defaultId }),
          ...(maxDepth === undefined ? {} : { maxDepth }),
        })
      } catch (error: unknown) {
        if (startSignal.aborted) {
          // Aborted before publication: upstream rolled the unpublished
          // start back, so the ticket closes cancelled rather than failed.
          await this.record(
            session,
            { kind: 'settled', childId: String(childId), stopReason: 'aborted', output: '' },
            'best-effort',
          )
          return jsonResult({ id: String(childId), state: 'cancelled' })
        }
        const code = errorCode(error)
        await this.record(
          session,
          {
            kind: 'failed',
            childId: String(childId),
            error: errorText(error),
            ...(code === undefined ? {} : { code }),
          },
          'best-effort',
        )
        return errorResult(errorText(error))
      }

      // A cancel that landed while upstream was publishing wins the race:
      // dispose right after publication so the child never runs a task its
      // owner already cancelled.
      if (startSignal.aborted) {
        await activation.dispose().catch((error: unknown) => {
          this.deps.warn(`subagent "${String(childId)}" dispose after aborted start failed: ${String(error)}`)
        })
        await this.record(
          session,
          { kind: 'settled', childId: String(childId), stopReason: 'aborted', output: '' },
          'best-effort',
        )
        return jsonResult({ id: String(childId), state: 'cancelled' })
      }

      this.activations.set(key, activation)
      await this.record(
        session,
        { kind: 'started', childId: String(childId), name: activation.name },
        'best-effort',
      )

      // The activation result settles the ledger exactly once; upstream
      // resolves (never rejects) for child-level failure, so a rejection is
      // an infrastructure fault and still lands as a terminal fact.
      void activation.result.then(
        (result) => {
          this.activations.delete(key)
          const text = result.output
            .filter((block) => block.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text as string)
            .join('\n')
          const capped = capDelegationText(text, DELEGATION_OUTPUT_CAP)
          return this.record(
            session,
            {
              kind: 'settled',
              childId: String(childId),
              stopReason: result.stopReason,
              output: capped.text,
              ...(capped.truncated ? { truncated: true } : {}),
              ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
            },
            'best-effort',
          ).catch(() => {})
        },
        (error: unknown) => {
          this.activations.delete(key)
          const task = ledger.get(String(childId))
          if (task === undefined || (task.state !== 'starting' && task.state !== 'running')) return undefined
          return this.record(
            session,
            {
              kind: 'settled',
              childId: String(childId),
              stopReason: 'error',
              output: '',
              diagnostic: errorText(error),
            },
            'best-effort',
          ).catch(() => {})
        },
      )

      const task = ledger.get(String(childId))
      return jsonResult({
        id: String(childId),
        name: activation.name,
        state: task?.state ?? 'running',
      })
    } finally {
      this.pendingStarts.delete(key)
      startSettled.resolve()
    }
  }

  private async statusOf(args: JsonObject, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    const id = stringArg(args, 'id', false)
    const waitSeconds = numberArg(args, 'wait_seconds')
    if (waitSeconds !== undefined && (waitSeconds < 0 || waitSeconds > 45)) {
      return errorResult('INVALID_INPUT: wait_seconds must be between 0 and 45')
    }
    const sessionId = context.sessionId as unknown as SessionId
    const { session } = this.requireAgent(sessionId)
    const ledger = this.ledgerFor(session)
    if (!ledger.enabled) {
      return errorResult('UNAUTHORIZED: native subagent delegation is not enabled for this session')
    }
    if (id !== undefined && ledger.get(id) === undefined) {
      return errorResult(`NOT_FOUND: no delegated subagent "${id}" in this session`)
    }

    if (waitSeconds !== undefined && waitSeconds > 0) {
      await this.waitForChange(session, ledger, id, waitSeconds, context.signal)
    }

    if (id !== undefined) {
      const task = ledger.get(id) as DelegationTask
      return jsonResult(taskView(task, { deliverMessages: true }))
    }
    return jsonResult({ tasks: ledger.list().map((task) => taskView(task, { deliverMessages: true })) })
  }

  /**
   * Park until a watched task changes (terminal state or a new unread
   * message), the wait elapses, or the execution is aborted. Never throws:
   * timeout and abortion both yield the current state — the tool contract
   * resolves honestly either way.
   */
  private async waitForChange(
    session: Session,
    ledger: DelegationLedger,
    id: string | undefined,
    waitSeconds: number,
    signal: AbortSignal,
  ): Promise<void> {
    const interesting = (): boolean => {
      const tasks =
        id === undefined
          ? ledger.list()
          : ledger.get(id) === undefined
            ? []
            : [ledger.get(id) as DelegationTask]
      return tasks.some(
        (task) =>
          task.state === 'completed' ||
          task.state === 'failed' ||
          task.state === 'cancelled' ||
          task.state === 'interrupted' ||
          task.messages.some((message) => !message.read),
      )
    }
    if (interesting()) return
    await new Promise<void>((resolve) => {
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.waiters.get(session.id)?.delete(wake)
        resolve()
      }
      const wake = () => {
        if (this.ledgers.get(session.id) !== ledger || interesting()) finish()
      }
      const onAbort = () => finish()
      const timer = setTimeout(finish, waitSeconds * 1_000)
      timer.unref?.()
      let set = this.waiters.get(session.id)
      if (set === undefined) {
        set = new Set()
        this.waiters.set(session.id, set)
      }
      set.add(wake)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async cancelTask(args: JsonObject, context: ToolExecutionContext): Promise<ToolExecutionResult> {
    const id = stringArg(args, 'id', true) as string
    const sessionId = context.sessionId as unknown as SessionId
    const { agent, session } = this.requireAgent(sessionId)
    const ledger = this.ledgerFor(session)
    if (!ledger.enabled) {
      return errorResult('UNAUTHORIZED: native subagent delegation is not enabled for this session')
    }
    const task = ledger.get(id)
    if (task === undefined) {
      return errorResult(`NOT_FOUND: no delegated subagent "${id}" in this session`)
    }
    if (task.state === 'starting' || task.state === 'running') {
      const key = activationKey(session.id, id)
      const pending = this.pendingStarts.get(key)
      if (pending !== undefined) {
        // The start is still in flight: aborting its signal makes the start
        // continuation roll back or dispose right after publication, and it
        // records the cancelled fact before settling.
        pending.controller.abort()
        await boundedWait(pending.settled, context.signal)
      }
      // Re-read after the start window: the abort can lose the race against
      // a start that had already passed its checkpoint — the activation is
      // tracked by then and the dispose path below still carries the cancel.
      const current = ledger.get(id) ?? task
      if (current.state === 'starting' || current.state === 'running') {
        const activation = this.activations.get(key)
        if (activation !== undefined) {
          // A run WE started is cancelled through its activation handle:
          // dispose stops this exact activation even while the child has no
          // current turn — the window where an ancestor interrupt is a no-op
          // and the child would run anyway. Awaited, bounded by the
          // execution's own signal; a rejection is contained because the
          // ledger fact matters more than the teardown detail.
          let disposeRejected = false
          const disposal = activation.dispose().then(
            () => undefined,
            (error: unknown) => {
              disposeRejected = true
              this.deps.warn(`subagent "${id}" dispose on cancel failed: ${String(error)}`)
            },
          )
          await boundedWait(disposal, context.signal)
          // Upstream resolves the activation result inside the close, so the
          // settlement write is already chained once disposal is observed —
          // flush the session's write tail before concluding anything. The
          // synthetic fact below is therefore written only when the real
          // settlement genuinely is not coming; it can never overwrite the
          // child's real partial output.
          await boundedWait(this.writeTails.get(session.id) ?? Promise.resolve(), context.signal)
          const after = ledger.get(id)
          if (
            !disposeRejected &&
            !context.signal.aborted &&
            after !== undefined &&
            (after.state === 'starting' || after.state === 'running')
          ) {
            await this.record(
              session,
              { kind: 'settled', childId: id, stopReason: 'aborted', output: '' },
              'best-effort',
            )
          }
        } else {
          // No handle: a native-UI follow-up run or a child this host did
          // not start — the ancestor interrupt is the only authority left.
          const subagents = this.subagents()
          if (subagents === undefined) {
            return errorResult('UNAVAILABLE: the host does not provide the subagent service')
          }
          subagents.interrupt(SessionId(id), { kind: 'ancestor', agent })
        }
      }
    }
    const current = ledger.get(id) ?? task
    return jsonResult({ id, state: current.state })
  }

  // ------------------------------------------------------------------
  // Resolution helpers
  // ------------------------------------------------------------------

  /** The exact live external agent for one session; every other caller is unknown. */
  private requireAgent(sessionId: SessionId): { agent: ExternalAgent; session: Session } {
    const agent = this.deps.liveAgentOf(sessionId)
    if (agent === undefined) {
      throw codedError('NOT_FOUND', `no external session "${String(sessionId)}"`)
    }
    return { agent, session: agent.session }
  }

  private subagents(): SubagentsFace | undefined {
    const face = this.deps.hostCtx.get('subagents') as SubagentsFace | undefined
    if (face === undefined || typeof face.startActivation !== 'function') return undefined
    return face
  }

  /**
   * The child model route: the user's subagent default route when set,
   * including explicit virtual routes. Only real deployment defaults
   * are eligible for implicit fallback.
   */
  private resolveRoute():
    | { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
    | { readonly error: ToolExecutionResult } {
    const settings = this.deps.hostCtx.get('subagentModelSelection') as SubagentModelSelectionFace | undefined
    const subagentDefault = settings?.defaultRoute?.()
    if (subagentDefault !== undefined) {
      return { provider: subagentDefault.provider, model: subagentDefault.model }
    }
    const defaults = this.deps.hostCtx.get('agentDefaultModel') as AgentDefaultModelFace | undefined
    const current = defaults?.currentSelection?.()
    if (
      current === undefined ||
      current.provider === undefined ||
      current.model === undefined ||
      this.deps.isVirtualProvider(current.provider)
    ) {
      return {
        error: errorResult(
          'MODEL_UNAVAILABLE: no real model is available for a native subagent; ' +
            'configure the subagent default route or the deployment default model',
        ),
      }
    }
    return {
      provider: current.provider,
      model: current.model,
      ...(current.reasoningEffort === undefined ? {} : { reasoningEffort: current.reasoningEffort }),
    }
  }
}

function grantKey(sessionId: RuntimeSessionId, toolId: ContributedToolId): string {
  return `${String(sessionId)}\x1f${String(toolId)}`
}

/** In-flight share key for one session+requestId pair. */
function inFlightKey(sessionId: SessionId, requestId: string): string {
  return `${String(sessionId)}\x1f${requestId}`
}
/** Activation/pending-start key for one session+childId pair. */
function activationKey(sessionId: SessionId, childId: string): string {
  return `${String(sessionId)}\x1f${childId}`
}

/**
 * Await `promise` unless the execution signal fires first. Never rejects:
 * the caller decides what an unobserved outcome means, and the underlying
 * operation continues either way.
 */
function boundedWait(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
    void promise.then(done, done)
  })
}

/** The model-facing view of one task; delivering messages marks them read. */
function taskView(task: DelegationTask, options?: { deliverMessages?: boolean }): JsonObject {
  const view: Record<string, unknown> = {
    id: task.childId,
    state: task.state,
    label: task.label,
    ...(task.name === undefined ? {} : { name: task.name }),
    ...(task.stopReason === undefined ? {} : { stopReason: task.stopReason }),
    ...(task.output === undefined ? {} : { output: task.output }),
    ...(task.truncated === true ? { truncated: true } : {}),
    ...(task.diagnostic === undefined ? {} : { diagnostic: task.diagnostic }),
    ...(task.error === undefined ? {} : { error: task.error }),
    ...(task.code === undefined ? {} : { code: task.code }),
  }
  if (options?.deliverMessages === true) {
    const undelivered = task.messages.filter((message) => !message.read)
    if (undelivered.length > 0) {
      view.messages = undelivered.map((message) => ({
        text: message.text,
        ...(message.truncated ? { truncated: true } : {}),
      }))
      for (const message of undelivered) message.read = true
    }
  }
  return view as JsonObject
}

function jsonResult(value: JsonObject): ToolExecutionResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value,
  }
}

function errorResult(text: string): ToolExecutionResult {
  return { content: [{ type: 'text', text }], isError: true, structuredContent: { error: text } }
}

function errorText(error: unknown): string {
  const code = errorCode(error)
  const message = error instanceof Error ? error.message : String(error)
  return code === undefined ? message : `${code}: ${message}`
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return undefined
}

function codedError(code: string, message: string): Error {
  const error = new Error(message)
  ;(error as { code?: string }).code = code
  return error
}

function stringArg(args: JsonObject, key: string, required: boolean): string | undefined {
  const value = args[key]
  if (value === undefined || value === '') {
    if (required) throw codedError('INVALID_INPUT', `missing required argument "${key}"`)
    return undefined
  }
  if (typeof value !== 'string') throw codedError('INVALID_INPUT', `argument "${key}" must be a string`)
  return value
}

function numberArg(args: JsonObject, key: string): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number') throw codedError('INVALID_INPUT', `argument "${key}" must be a number`)
  return value
}
