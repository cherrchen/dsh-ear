/**
 * `ExternalAgent`: a plugin-owned `Agent` (ADR-0004) that drives one
 * `RuntimeSessionHandle` instead of the native model loop.
 *
 * Turn driving uses the DSH inbox as the queue: the driver claims at most one
 * next-turn message per turn, writes the native `turn/start`, `step/start`,
 * and `user/message` events, submits to the runtime, waits for the runtime's own `turn.ended`,
 * and closes with a mapped `turn/end`. The runtime queue therefore never
 * holds more than the in-flight submit. Each harness submission is logged as
 * one step so the durable inbox settles consumed claims; assistant, tool,
 * request, and model events are never written — external output lands as
 * `plugin:` records.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  Inbox,
  InboxTarget,
  Model,
  ModelSelection,
} from '@deepseek-ai/dsh-agent'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEventInput, TurnEndCancelCause, TurnEndReason } from '@deepseek-ai/dsh-session'
import type { ReasoningEffortId, UserMessage } from '@deepseek-ai/dsh-llm'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import type { Scope, ScopeKey } from '@deepseek-ai/dsh-scope'
import { isRuntimeError, RuntimeError, unsupported } from '@dsh-ear/contracts'
import type {
  ConfigOption,
  InputContent,
  RuntimeEventEnvelope,
  RuntimeSessionHandle,
  TurnOutcome,
} from '@dsh-ear/contracts'
// Type-only: pulls the `ctx.approval` Context merge (optional host service).
import type {} from '@deepseek-ai/dsh-user-approval'
import type { SessionRecordWriter } from '../persistence/plugin-records.ts'
import { ExternalAgentApprovals } from './approvals.ts'
import { ExternalInbox } from './inbox.ts'
import type { InboxProjectionState } from './inbox.ts'
import { createExternalModel, EXTERNAL_MODEL_PROVIDER } from './model.ts'
import {
  applyHarnessSelection,
  effortOptionOf,
  HarnessSelectionSupport,
  modelOptionOf,
} from './harness-selection.ts'
import { userMessageToInput } from './content.ts'
import { cancelCauseFor, turnEndReasonFor } from './outcomes.ts'

/** Everything the agent needs that its owner (the lifecycle transaction) supplies. */
export interface ExternalAgentDeps {
  /** Host (service) context the agent scope and dispatch hang off. */
  readonly hostCtx: Context
  /** The announced DSH session this agent drives. */
  readonly session: Session
  /** Live runtime session handle (lazy attach allowed). */
  readonly runtime: RuntimeSessionHandle
  /** Agent definition id — the model label on the external descriptor. */
  readonly agentDefinitionId: string
  /** `turnBoundaryOf(session).lastTurn` captured before construction. */
  readonly lastTurn: number
  /** Session-projection reader for the `'inbox'` key. */
  readonly readInbox: () => InboxProjectionState
  /** Plugin-record writer for this session. */
  readonly records: SessionRecordWriter
  /**
   * Virtual model selection this session was created/resumed with (Phase B).
   * Written to the session log by the transaction after the agent is
   * announced; exposed here so `model.current()` is correct immediately.
   */
  readonly modelSelection?: ModelSelection
  readonly selectionSupport?: HarnessSelectionSupport
  /**
   * Declared virtual model ids for this session's runtime, when the runtime
   * configuration declares any. `undefined` means "no declaration"; the
   * harness config option then decides.
   */
  readonly declaredModels?: (providerId: string) => readonly string[] | undefined
  /**
   * Pull-only subagent inbound (ADR-0015 decision 7): a message whose source
   * is `agent-message` or `subagent-settled` from a child this session's
   * delegation ledger registered is accepted here and becomes a ledger
   * fact ONLY — never an inbox entry, never a harness turn. The hook
   * returns whether it accepted the message; a refusal falls through to
   * the existing behaviour.
   */
  readonly onSubagentMessage?: (
    senderChildId: string,
    kind: 'agent-message' | 'subagent-settled',
    text: string,
    stopReason?: string,
  ) => boolean
  /**
   * Open a Session for a selection this harness does not serve (a native model
   * or another harness) and resolve to its session id. Absent keeps
   * cross-runtime switching unsupported.
   */
  readonly handoff?: (selection: ModelSelection, cwd: string | undefined) => Promise<string>
  /** Resolve a harness-owned child session's display title (ADR-0016). */
  readonly childTitle?: (childSessionId: string) => string | undefined
}

interface TurnEndWaiter {
  readonly expectedTurnId: string | undefined
  readonly resolve: (outcome: TurnOutcome) => void
  readonly reject: (error: unknown) => void
}

/**
 * Private scope parent every ExternalAgent key binds to at construction.
 * The agent-preset registry joins a preset generation by binding the agent
 * scope key under the generation key (`bindScopeParent` throws on an
 * already-bound key), so pre-binding makes `agentPresets.select` /
 * `recompose` fail for external sessions — a `agent-preset/selected` event
 * can never overwrite the session's unregistered preset sentinel. The key
 * carries no layers and nothing listens on it, so scope-chain consumers
 * (`generationFor`, `composedPreset`, `serviceFor`, event admission) observe
 * exactly the preset-free composition they saw before.
 */
const EXTERNAL_AGENT_SCOPE_PARENT: ScopeKey = {}

/**
 * The plugin-owned Agent. Construct only inside the creation/resume
 * transaction after the session is prepared; the owner performs
 * `sessions.enter/announce` + `agents.enter/announce` around it.
 */
export class ExternalAgent implements Agent {
  readonly id: Session['id']

  readonly options: AgentOptions
  readonly session: Session
  readonly model: Model
  readonly inbox: Inbox
  readonly ctx: Context

  private readonly scope: Scope
  private readonly dispatch: AgentEventDispatch
  private readonly inboxImpl: ExternalInbox
  private readonly unsubscribeRuntime: () => void

  /** The virtual model selection currently recorded on this session. */
  private selection: Readonly<ModelSelection> | undefined
  private phase: 'idle' | 'running' = 'idle'
  private nextTurnNumber: number
  private driver: Promise<void> | undefined
  private pendingToolSetup: ((signal: AbortSignal) => Promise<void>) | undefined
  private preparing: AbortController | undefined
  private maintenance:
    | { readonly promise: Promise<unknown>; readonly settled: Promise<void>; readonly abort: AbortController }
    | undefined
  private disposing = false
  private disposePromise: Promise<void> | undefined
  /** One cross-runtime handoff at a time: a second pick before the first lands is ignored. */
  private handoffInFlight = false
  /**
   * A same-runtime pick the harness could not accept yet (detached runtime:
   * no advertised options). Retried right before the next submit, when the
   * attach has advertised them.
   */
  private selectionApplyPending = false
  private readonly selectionSupport: HarnessSelectionSupport
  private pickerRevision = 0
  /**
   * The last selection the harness actually accepted (durable starting point:
   * `deps.modelSelection`). Rollbacks restore this, never the pick a chained
   * failure already replaced.
   */
  private appliedSelection: Readonly<ModelSelection> | undefined
  /**
   * Serial tail of same-harness config writes: a pick never races the write of
   * the previous pick, and a submit joins the tail so no prompt reaches the
   * harness before the pending switch landed (or failed).
   */
  private configWrites: Promise<void> = Promise.resolve()
  /**
   * Latched when a selection the durable log shows may not match what the
   * harness actually holds (a refused switch whose rollback also failed, or a
   * pending-selection retry the harness rejected). Submits fail closed until a
   * later config write succeeds and clears it. Never cleared by a rollback to
   * a stale pick alone.
   */
  private configUncertain = false

  private activeTurn: number | undefined
  private pendingCancelCause: TurnEndCancelCause | undefined
  private readonly approvals: ExternalAgentApprovals
  /**
   * The most recent `turn.ended` seen. A turn end can land in the same tick
   * as a steering wake — before the next race iteration registers its
   * waiter — so waiters must be able to observe an already-recorded end.
   */
  private lastTurnEnd: { readonly turnId: string; readonly outcome: TurnOutcome } | undefined
  private terminalFailure: Extract<TurnOutcome, { kind: 'failed' }> | undefined
  private readonly turnEndWaiters = new Set<TurnEndWaiter>()
  private readonly runtimeIdleWaiters = new Set<() => void>()
  private readonly nextStepWaiters = new Set<() => void>()
  private readonly idleWaiters = new Set<() => void>()

  constructor(private readonly deps: ExternalAgentDeps) {
    this.id = deps.session.id
    this.session = deps.session
    this.options = Object.freeze({
      provider: EXTERNAL_MODEL_PROVIDER,
      model: deps.agentDefinitionId,
    })
    this.selectionSupport = deps.selectionSupport ?? new HarnessSelectionSupport()
    const advertised = deps.runtime.configOptions()
    this.selectionSupport.observe(advertised)
    this.selection = deps.modelSelection
    // Creation can publish a session even when the initial write failed.
    // Require confirmation before sending the first prompt in that case.
    this.selectionApplyPending =
      !!this.selection && !this.selectionSupport.matches(advertised, this.selection)
    this.appliedSelection = this.selectionApplyPending ? undefined : this.selection
    this.model = createExternalModel({
      providerId: deps.agentDefinitionId,
      current: () => this.selection,
      declaredModels: () => this.deps.declaredModels?.(this.deps.agentDefinitionId),
      configOptions: () => this.deps.runtime.configOptions(),
      apply: (selection) => {
        this.applyModelSelection(selection)
      },
      assertSelectable: () => {
        if (this.disposing) {
          throw new RuntimeError(
            'INVALID_STATE',
            `external agent "${this.id}" is disposed; model selection is closed`,
          )
        }
        if (this.phase === 'running' || this.handoffInFlight || this.maintenance !== undefined) {
          throw new RuntimeError(
            'INVALID_STATE',
            `external agent "${this.id}" is busy; model selection only applies while it is idle`,
          )
        }
      },
      ...(deps.handoff === undefined
        ? {}
        : {
            handoff: (selection: ModelSelection) => {
              this.beginHandoff(selection)
            },
          }),
    })
    this.dispatch = agentEvents(deps.hostCtx, this)
    this.scope = createScope(deps.hostCtx, this)
    // Claim the scope parent link before any preset registry can: external
    // sessions are preset-free by contract, and a successful
    // `agentPresets.select` would append `agent-preset/selected` over the
    // header's unregistered sentinel (see EXTERNAL_SESSION_AGENT_PRESET).
    bindScopeParent(this, EXTERNAL_AGENT_SCOPE_PARENT)
    this.ctx = this.scope.ctx
    this.nextTurnNumber = deps.lastTurn + 1
    this.inboxImpl = new ExternalInbox(deps.readInbox, deps.session, this.dispatch, (target) => {
      // Only next-step arrivals can satisfy a mid-turn steering wait; a
      // next-turn append must not wake the steer race.
      if (target === 'next-step') this.wakeNextStepWaiters()
    })
    this.inbox = this.inboxImpl
    this.approvals = new ExternalAgentApprovals({
      ask: async ({ toolName, reason, signal }) => {
        const approval = deps.hostCtx.get('approval')
        if (approval === undefined) {
          throw new Error('no approval service is mounted on this host')
        }
        return approval.request({ agent: this, toolName, reason, signal })
      },
      respond: (requestId, outcome) => {
        deps.runtime.respondToPermission(requestId, outcome)
      },
      label: deps.agentDefinitionId,
      warn: (message) => deps.hostCtx.logger.warn(message),
      ...(deps.childTitle === undefined ? {} : { childTitle: deps.childTitle }),
    })
    this.unsubscribeRuntime = deps.runtime.subscribe((envelope) => this.onRuntimeEvent(envelope))
    this.syncCapabilities()
  }

  get status(): AgentStatus {
    return this.phase
  }

  // ------------------------------------------------------------------
  // Agent contract: input admission
  // ------------------------------------------------------------------

  /**
   * Pull-only subagent inbound admission. A message a registered child
   * addressed to this agent settles into the delegation ledger through the
   * injected hook and stops here: no inbox entry, no driver wake, no paid
   * harness turn (ADR-0015 decision 7).
   */
  private admitSubagentMessage(message: UserMessage): boolean {
    const source = message.source as
      | {
          readonly kind?: unknown
          readonly senderSessionId?: unknown
          readonly stopReason?: unknown
        }
      | undefined
    if (source?.kind !== 'agent-message' && source?.kind !== 'subagent-settled') return false
    if (typeof source.senderSessionId !== 'string' || this.deps.onSubagentMessage === undefined) return false
    const text = message.content
      .filter((block) => block.type === 'text')
      .map((block) => (block as { text: string }).text)
      .join('\n')
    return this.deps.onSubagentMessage(
      source.senderSessionId,
      source.kind,
      text,
      typeof source.stopReason === 'string' ? source.stopReason : undefined,
    )
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    this.assertAlive()
    if (this.admitSubagentMessage(message)) return
    this.assertAcceptingInput()
    if (this.handoffInFlight) {
      throw new RuntimeError(
        'INVALID_STATE',
        `external agent "${this.id}" is handing this session off to another runtime; input is refused`,
      )
    }
    this.inboxImpl.splice(target, Number.POSITIVE_INFINITY, 0, [message])
    if (wakeup) this.wake()
  }

  followup(message: UserMessage): void {
    this.send(message, 'next-turn', true)
  }

  steer(message: UserMessage): void {
    this.assertAlive()
    if (this.admitSubagentMessage(message)) return
    this.assertAcceptingInput()
    if (this.handoffInFlight) {
      throw new RuntimeError(
        'INVALID_STATE',
        `external agent "${this.id}" is handing this session off to another runtime; input is refused`,
      )
    }
    const steering = this.deps.runtime.capabilities()?.session.steering
    const reason =
      steering !== undefined && steering.supported === false
        ? steering.reason
        : 'the harness did not negotiate turn steering'
    if (steering === undefined || steering.supported !== true) {
      throw unsupported('steer', reason)
    }
    // Durable parking in the steering queue; the driver delivers it into the
    // running turn at the next opportunity (never silently as a new turn).
    this.inboxImpl.append('next-step', message)
    this.wake()
  }

  inject(message: UserMessage): void {
    this.assertAlive()
    // The subagent manager may deliver through `inject` while the tree is
    // closing; pull-only admission applies to every inbound channel.
    if (this.admitSubagentMessage(message)) return
    throw unsupported('inject', 'external agent sessions have no model-visible injection channel')
  }

  // ------------------------------------------------------------------
  // Agent contract: lifecycle
  // ------------------------------------------------------------------

  cancel(cause: AgentCancelCause, options?: CancelOptions): void {
    if (this.disposing) return
    const keepInbox = options?.keepInbox === true
    if (!keepInbox) this.inboxImpl.clear()
    if (this.maintenance !== undefined) this.maintenance.abort.abort()
    // The abort cause belongs to the HOST turn, not the runtime one: record
    // it whenever a host turn is open — even when the input never left the
    // runtime queue (the lazy re-attach window), where there is nothing to
    // cancel on the wire but the phantom turn still closes aborted with
    // this cause.
    if (this.activeTurn !== undefined && this.pendingCancelCause === undefined) {
      this.pendingCancelCause = cancelCauseFor(cause)
      this.preparing?.abort()
    }
    const state = this.deps.runtime.snapshot().state
    if (state === 'running' || state === 'starting') {
      void this.deps.runtime.cancel({ clearQueue: !keepInbox }).catch((error: unknown) => {
        this.deps.hostCtx.logger.warn(`external agent "${this.id}": runtime cancel failed: ${String(error)}`)
      })
    }
  }

  whenIdle(): Promise<void> {
    if (this.quiescent()) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve)
    })
  }

  /** Replace or cancel the setup reserved for the next actual submission. */
  deferToolSetup(setup: ((signal: AbortSignal) => Promise<void>) | undefined): void {
    this.pendingToolSetup = setup
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertAlive()
    if (this.phase !== 'idle' || this.maintenance !== undefined || this.handoffInFlight) {
      throw new Error(`agent "${this.id}" cannot run maintenance while a turn, task or handoff is active`)
    }
    const abort = new AbortController()
    let resolveSettled!: () => void
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve
    })
    const promise = (async (): Promise<T> => {
      try {
        return await task(abort.signal)
      } finally {
        this.maintenance = undefined
        resolveSettled()
        // A real send already woke the driver, which waits on settled.
        // Waking here would mark an untouched Hero session as running.
        this.checkIdle()
      }
    })()
    this.maintenance = { promise, settled, abort }
    return promise
  }

  /**
   * Stop the driver, detach the runtime session (the binding stays
   * `active`), and flush records. Registry/session/persistence teardown is
   * the owner's job and runs after this resolves.
   */
  async dispose(): Promise<void> {
    this.disposePromise ??= (async () => {
      // Cancel FIRST (disposing still false): clears the inbox unless asked
      // to keep it, aborts maintenance, and asks the runtime to end the turn
      // so its `turn.ended` still closes the native turn as `aborted`.
      this.cancel({ kind: 'disposed' })
      this.disposing = true
      this.approvals.cancelAll()
      this.wakeNextStepWaiters()
      for (const wake of this.runtimeIdleWaiters) wake()
      this.runtimeIdleWaiters.clear()
      await this.driver?.catch(() => {})
      await this.maintenance?.promise.catch(() => {})
      // Orphaned turn waits can no longer be satisfied; release them.
      for (const waiter of this.turnEndWaiters) {
        waiter.reject(new Error(`agent "${this.id}" disposed during turn`))
      }
      this.turnEndWaiters.clear()
      this.deps.records.close()
      this.unsubscribeRuntime()
      try {
        await this.deps.runtime.detach()
      } catch (error: unknown) {
        this.deps.hostCtx.logger.warn(`external agent "${this.id}": runtime detach failed: ${String(error)}`)
      }
      // Quiescence is reached (or impossible); never leave waiters hanging.
      for (const resolve of this.idleWaiters) resolve()
      this.idleWaiters.clear()
    })()
    return this.disposePromise
  }

  /** Restore the unopened-step claim crash repair settled as interrupted. */
  restoreInterruptedClaims(): void {
    this.inboxImpl.restoreInterrupted()
  }

  /** The agent-scoped scope, for owners that nest it in a composite effect. */
  get agentScope(): Scope {
    return this.scope
  }

  // ------------------------------------------------------------------
  // Driver
  // ------------------------------------------------------------------

  private assertAlive(): void {
    if (this.disposing) {
      throw new Error(`agent "${this.id}" is disposed`)
    }
  }

  private assertAcceptingInput(): void {
    const failure = this.terminalFailure?.failure
    if (failure) throw new RuntimeError(failure.code, failure.message)
  }

  /** Serialize explicit settings writes with picker changes. Attach snapshots
   * alone must never overwrite a user's pick with the harness default. */
  setConfigOption(optionId: string, value: string): Promise<readonly ConfigOption[]> {
    const revision = this.pickerRevision
    const write = this.configWrites.then(async () => {
      this.assertAlive()
      const runtime = this.deps.runtime
      const before = runtime.configOptions()
      const changesSelection =
        modelOptionOf(before)?.id === optionId || effortOptionOf(before)?.id === optionId
      const options = await runtime.setConfigOption(optionId, value)
      if (!changesSelection) return options
      const model = modelOptionOf(options)?.currentValue ?? this.selection?.model
      const effort = effortOptionOf(options)?.currentValue
      if (options.find((option) => option.id === optionId)?.currentValue !== value)
        throw new RuntimeError('INVALID_STATE', 'Harness did not confirm the requested setting')
      // A fixed-model harness may expose only an effort control.
      if (!model) return options
      const selection: ModelSelection = {
        provider: this.deps.agentDefinitionId,
        model,
        // The id was read back from the harness's own effort control.
        ...(effort ? { reasoningEffort: effort as ReasoningEffortId } : {}),
      }
      this.selectionSupport.confirm(options, selection)
      // A newer picker change is already in the log. Keep the acknowledged
      // value as its rollback target without overwriting the newer pick.
      this.appliedSelection = selection
      if (revision === this.pickerRevision) {
        this.session.append([['model/selection', selection]])
        this.selection = selection
        this.selectionApplyPending = false
        this.configUncertain = false
      }
      return options
    })
    this.configWrites = write.then(
      () => {},
      () => {},
    )
    return write
  }

  /**
   * Record a same-runtime model switch: append the durable `model/selection`
   * (the native picker's projection reads it), then apply the harness config
   * asynchronously — the model option, then the reasoning level. A failed
   * harness apply reverts the durable selection so the picker never claims a
   * model the harness did not accept.
   */
  private applyModelSelection(selection: ModelSelection): void {
    this.assertAlive()
    // While `configUncertain` a re-pick of the same selection must still queue
    // a write — it is the only way to confirm (and clear) the harness state.
    if (
      !this.configUncertain &&
      this.selection?.provider === selection.provider &&
      this.selection.model === selection.model &&
      this.selection.reasoningEffort === selection.reasoningEffort
    ) {
      return
    }
    this.session.append([['model/selection', selection]])
    this.pickerRevision++
    this.selection = selection
    this.selectionApplyPending = false
    // The apply plus its outcome handling live INSIDE the awaited tail: a
    // submit joining `configWrites` therefore also waits for a failed write's
    // rollback, and each rollback restores `appliedSelection` — the last pick
    // the harness actually accepted — never one a chained failure already
    // replaced. The tail never rejects — a refused write that cannot be
    // rolled back latches `configUncertain`, and submits fail closed on that
    // latch instead; a later successful pick clears it. Rejecting the tail
    // would leak an unobserved rejection and poison every future pick.
    this.configWrites = this.configWrites.then(async () => {
      try {
        const match = await applyHarnessSelection(this.deps.runtime, selection)
        if (match === 'unavailable' && this.selection === selection) {
          this.selectionApplyPending = true
        } else if (match !== 'unavailable') {
          this.appliedSelection = selection
          this.configUncertain = false
        }
      } catch (error: unknown) {
        this.deps.hostCtx.logger.warn(
          `external agent "${this.id}": harness model switch to "${selection.model}" failed: ${String(error)}`,
        )
        // Identity, not model equality: a newer pick that happens to share the
        // model id still owns the selection and must not be reverted over.
        if (this.selection !== selection) return
        const previous = this.appliedSelection
        this.selection = previous
        if (previous === undefined) {
          // Nothing applied before this pick — what the harness holds is
          // unknown, so submits must fail closed until a write succeeds.
          this.configUncertain = true
          return
        }
        try {
          this.session.append([['model/selection', previous]])
        } catch {
          // The durable picker stays stale, never wrong about the harness.
        }
        // A partial apply may have left the model option switched while the
        // effort write failed: drive the harness back to the last accepted
        // selection (a no-op when its advertised values never drifted). A
        // failed rollback leaves the applied state unconfirmed — latch
        // `configUncertain` so submits fail closed rather than running under
        // a model the harness may not hold.
        try {
          await applyHarnessSelection(this.deps.runtime, previous)
        } catch (rollbackError: unknown) {
          this.deps.hostCtx.logger.warn(
            `external agent "${this.id}": rolling back to "${previous.model}" failed: ${String(rollbackError)}`,
          )
          this.configUncertain = true
        }
      }
    })
  }

  /**
   * Ask the owning integration to open a Session for a selection this harness
   * does not serve, then record the marker the browser navigates on. The
   * external session itself stays in history; a failure records its message so
   * the composer can show it instead of failing the selection RPC.
   */
  private beginHandoff(selection: ModelSelection): void {
    if (this.disposing || this.handoffInFlight) return
    const handoff = this.deps.handoff
    if (handoff === undefined) {
      throw unsupported(
        'model.select',
        `cross-runtime model switching is not supported: this external session is routed to "${this.deps.agentDefinitionId}"`,
      )
    }
    this.handoffInFlight = true
    void (async () => {
      try {
        const target = await handoff(selection, this.session.header.cwd)
        this.deps.records.writeHandoff({
          sessionId: target,
          provider: selection.provider,
          model: selection.model,
        })
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        this.deps.records.writeHandoff({
          error: message,
          provider: selection.provider,
          model: selection.model,
        })
        this.deps.hostCtx.logger.warn(
          `external agent "${this.id}": handoff to "${selection.provider}/${selection.model}" failed: ${message}`,
        )
      } finally {
        this.handoffInFlight = false
      }
    })()
  }

  private wake(): void {
    this.ensureDriver()
  }

  private wakeNextStepWaiters(): void {
    for (const wake of this.nextStepWaiters) wake()
    this.nextStepWaiters.clear()
  }

  private ensureDriver(): void {
    if (this.disposing || this.driver !== undefined) return
    this.phase = 'running'
    this.emitStatus()
    this.driver = this.drive()
      .catch((error: unknown) => {
        this.deps.hostCtx.logger.warn(`external agent "${this.id}": driver failed: ${String(error)}`)
      })
      .finally(() => {
        this.driver = undefined
        this.phase = 'idle'
        this.emitStatus()
        this.checkIdle()
      })
  }

  private emitStatus(): void {
    this.dispatch.emit('agent/status', { status: this.status })
  }

  private async drive(): Promise<void> {
    for (;;) {
      if (this.disposing) return
      const maintenance = this.maintenance
      if (maintenance !== undefined) {
        await maintenance.settled
        continue
      }
      const state = this.deps.runtime.snapshot().state
      if (state === 'closing' || state === 'closed' || state === 'failed') return
      if (state === 'running' || state === 'starting') {
        await this.waitRuntimeIdle()
        continue
      }
      if (!this.inboxImpl.hasPending) return
      await this.runTurn()
    }
  }

  private waitRuntimeIdle(): Promise<void> {
    const state = this.deps.runtime.snapshot().state
    if (state !== 'running' && state !== 'starting') return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.runtimeIdleWaiters.add(resolve)
    })
  }

  private waitNextStep(): Promise<void> {
    if (this.inboxImpl.nextStep.length > 0 || this.disposing) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.nextStepWaiters.add(resolve)
    })
  }

  private waitTurnEnd(expectedTurnId: string | undefined): Promise<TurnOutcome> {
    if (
      expectedTurnId !== undefined &&
      this.lastTurnEnd !== undefined &&
      this.lastTurnEnd.turnId === expectedTurnId
    ) {
      return Promise.resolve(this.lastTurnEnd.outcome)
    }
    // A failed lazy attachment can beat the queued submit receipt.
    if (this.terminalFailure) return Promise.resolve(this.terminalFailure)
    return new Promise<TurnOutcome>((resolve, reject) => {
      const waiter: TurnEndWaiter = { expectedTurnId, resolve, reject }
      this.turnEndWaiters.add(waiter)
    })
  }

  /**
   * One native turn: claim the inbox head, write `turn/start` +
   * `user/message`, submit to the runtime, deliver any mid-turn steering,
   * then close with the mapped outcome.
   */
  private async runTurn(): Promise<void> {
    const turn = this.nextTurnNumber++
    this.session.append([['turn/start', { turn }]])
    const claimed = this.inboxImpl.claim('next-turn', turn)
    this.activeTurn = turn
    this.preparing = new AbortController()
    const { signal } = this.preparing
    this.pendingCancelCause = undefined
    let stepOpen = false
    const returnClaimsBeforeStepClose = (): void => {
      if (stepOpen) return
      try {
        this.inboxImpl.returnClaims()
      } catch (returnError: unknown) {
        // The original failure is the turn ending; a failed return is only
        // diagnostic because the Session may already be unwritable.
        this.deps.hostCtx.logger.warn(
          `external agent "${this.id}": returning unopened-step input failed: ${String(returnError)}`,
        )
      }
    }
    const close = async (reason: TurnEndReason): Promise<void> => {
      await this.closeTurn(turn, reason, stepOpen ? 1 : undefined)
      stepOpen = false
    }
    try {
      const input = await this.claimedToInput(claimed)
      if (input.length === 0) {
        await close({
          kind: 'error',
          error: {
            message: 'external runtimes do not support empty continuation prompts',
            code: 'UNSUPPORTED',
          },
        })
        return
      }
      let receiptTurnId: string | undefined
      try {
        // A same-harness config write in flight must land before the prompt:
        // the tail is already settled-or-swallowed so this never throws.
        // The user's configuration write outlives this turn. Stop only
        // releases this waiter. Future turns still join the same write tail.
        if (!signal.aborted) {
          const stopped = Promise.withResolvers<void>()
          const stop = () => stopped.resolve()
          signal.addEventListener('abort', stop, { once: true })
          await Promise.race([this.configWrites, stopped.promise])
          signal.removeEventListener('abort', stop)
        }
        // A cancel that landed while the tail was pending never reaches the
        // harness: close the claimed host turn as aborted with its cause.
        if (this.pendingCancelCause !== undefined) {
          await close({ kind: 'aborted', reason: this.takeCancelCause() ?? { kind: 'user' } })
          return
        }
        // A config write whose rollback also failed leaves the applied model
        // unconfirmed — fail closed instead of submitting under a model the
        // harness may not hold. Closed like the empty-input path (no claim
        // return): a returned claim would be re-driven into the same failing
        // check forever.
        if (this.configUncertain) {
          await close({
            kind: 'error',
            error: { message: 'Runtime model selection is unconfirmed', code: 'INVALID_STATE' },
          })
          return
        }
        // One harness submission is the external agent's single model-step
        // boundary. The inbox projection settles its claim at `step/start`;
        // without it crash recovery would re-drive input the harness already
        // consumed.
        this.session.append([['step/start', { turn, step: 1 }]])
        stepOpen = true
        if (claimed.length > 0) {
          const inputs: SessionEventInput[] = claimed.map((message): SessionEventInput => [
            'user/message',
            message,
            { surfaceOp: 'append' },
          ])
          this.session.append(inputs)
        }
        // Only after the step has claimed real input. A failed setup ends
        // this turn once, without requeueing or silently omitting tools.
        const setup = this.pendingToolSetup
        if (setup !== undefined) {
          await setup(signal)
          if (this.pendingToolSetup === setup) this.pendingToolSetup = undefined
          if (this.pendingCancelCause !== undefined || this.disposing) {
            await close({ kind: 'aborted', reason: this.takeCancelCause() ?? { kind: 'user' } })
            return
          }
        }
        const runtime = this.deps.runtime
        // Keep the claimed input on the host until the connection is ready.
        // A queued receipt during lazy attach is not a running turn, so Stop
        // with keepInbox would otherwise leave this very prompt in the queue.
        if (runtime.snapshot().state === 'detached') {
          await runtime.attach(signal)
          this.selectionApplyPending = this.selection !== undefined
        }
        if (this.selectionApplyPending && !this.pendingCancelCause && !this.disposing) {
          await this.applyPendingSelection(signal)
        }
        if (this.pendingCancelCause !== undefined || this.disposing) {
          await close({ kind: 'aborted', reason: this.takeCancelCause() ?? { kind: 'user' } })
          return
        }
        if (this.configUncertain)
          throw new RuntimeError('INVALID_STATE', 'Runtime model selection is unconfirmed')
        if (runtime.snapshot().state !== 'idle')
          throw new RuntimeError('INVALID_STATE', 'Runtime disconnected before submission')
        this.preparing = undefined
        const receipt = await runtime.submit(input, { mode: 'queue' })
        receiptTurnId = receipt.turnId
        // A cancel can race the submit receipt. A repeated cancel of an
        // already-running turn is idempotent.
        if (this.pendingCancelCause !== undefined) {
          void this.deps.runtime.cancel({ clearQueue: false }).catch((error: unknown) => {
            this.deps.hostCtx.logger.warn(
              `external agent "${this.id}": runtime cancel failed: ${String(error)}`,
            )
          })
        }
      } catch (error: unknown) {
        returnClaimsBeforeStepClose()
        const cause = this.takeCancelCause()
        await close(cause ? { kind: 'aborted', reason: cause } : errorToReason(error))
        return
      }
      const outcome = await this.awaitRuntimeTurnEnd(receiptTurnId)
      await close(turnEndReasonFor(outcome, this.takeCancelCause()))
    } catch (error: unknown) {
      // Structural failures (session append, driver bugs) still close the
      // native turn so the log never holds an open turn/start. If the harness
      // step never opened, the claimed input first returns to the durable
      // inbox; `clear()` suppresses that return for an explicit cancel.
      returnClaimsBeforeStepClose()
      try {
        await close(errorToReason(error))
      } catch {
        // The session itself is gone; nothing more can be written.
      }
      throw error
    } finally {
      this.preparing = undefined
      this.activeTurn = undefined
    }
  }

  /**
   * Retry a same-runtime pick the harness could not accept at selection time.
   * The attach performed for this submit has advertised its options by now;
   * a harness that still advertises none leaves the flag set for the next try.
   */
  private async applyPendingSelection(signal: AbortSignal): Promise<void> {
    const selection = this.selection
    if (selection === undefined) return
    try {
      const match = await applyHarnessSelection(this.deps.runtime, selection, {
        waitMs: 2_000,
        signal,
        support: this.selectionSupport,
      })
      if (match !== 'unavailable') {
        this.selectionApplyPending = false
        this.appliedSelection = selection
        this.configUncertain = false
      }
    } catch (error: unknown) {
      signal.throwIfAborted()
      this.deps.hostCtx.logger.warn(
        `external agent "${this.id}": applying the pending model selection failed: ${String(error)}`,
      )
      // A retry the harness actually rejected means its state never matched
      // the durable pick — latch unconfirmed; the caller's post-retry check
      // fails this turn closed without re-driving the claimed input.
      this.configUncertain = true
    }
  }

  /** Convert claimed messages; conversion failure becomes an error turn. */
  private async claimedToInput(claimed: readonly UserMessage[]): Promise<InputContent[]> {
    const parts: InputContent[] = []
    for (const message of claimed) {
      parts.push(...(await userMessageToInput(this.deps.hostCtx, message)))
    }
    return parts
  }

  /**
   * Wait for the runtime's `turn.ended`, delivering parked `next-step`
   * steering into the running turn as `steer` submits meanwhile.
   */
  private async awaitRuntimeTurnEnd(receiptTurnId: string | undefined): Promise<TurnOutcome> {
    const expected = receiptTurnId
    for (;;) {
      if (this.disposing) {
        // Disposing: steering is moot (the inbox was cleared and the runtime
        // was asked to cancel). A turn the runtime started always ends —
        // cancel, completion, failure and process exit all emit it before
        // `detach()` runs, and `waitTurnEnd` replays an end that already
        // arrived — so when one is or was running, wait for it and let
        // `turnEndReasonFor` record the honest `aborted` close instead of a
        // spurious `error`. `running` with a queued input means that input
        // started by now, so the same guarantee applies.
        if (expected !== undefined || this.deps.runtime.snapshot().state === 'running') {
          return this.waitTurnEnd(expected)
        }
        // No turn is running: the input never left the runtime queue (the
        // lazy re-attach was still in flight) and the dispose-time cancel
        // already discarded the queue, so no `turn.ended` can ever arrive —
        // waiting would deadlock the teardown against the waiter rejection
        // that only runs after the driver settles. The phantom host turn
        // (`turn/start` was written optimistically at submit) closes as
        // cancelled, which is exactly what happened to the input.
        return { kind: 'cancelled' }
      }
      const ended = this.waitTurnEnd(expected).then(
        (outcome) => ({ kind: 'ended' as const, outcome }),
        (error: unknown) => ({ kind: 'wait-failed' as const, error }),
      )
      const steered = this.waitNextStep().then(() => ({ kind: 'steer' as const }))
      const winner = await Promise.race([ended, steered])
      if (winner.kind === 'ended') return winner.outcome
      if (winner.kind === 'wait-failed') throw winner.error
      // A next-step message arrived mid-turn: deliver it as steering.
      const message = this.inboxImpl.nextStep[0]
      if (message === undefined) continue
      this.inboxImpl.splice('next-step', 0, 1, [])
      try {
        const input = await userMessageToInput(this.deps.hostCtx, message)
        const receipt = await this.deps.runtime.submit(input, { mode: 'steer' })
        if (receipt.disposition === 'steered' || receipt.disposition === 'started') {
          this.session.append([['user/message', message, { surfaceOp: 'append' }]])
          this.dispatch.emit('agent/inbox/claimed', { message, turn: this.activeTurn ?? 0 })
        } else {
          // 'queued' means the runtime parked it; keep it pending for the
          // next turn instead of losing it.
          this.inboxImpl.prepend('next-step', message)
        }
      } catch (error: unknown) {
        this.inboxImpl.prepend('next-step', message)
        this.deps.hostCtx.logger.warn(
          `external agent "${this.id}": steering delivery failed: ${String(error)}`,
        )
      }
    }
  }

  private takeCancelCause(): TurnEndCancelCause | undefined {
    const cause = this.pendingCancelCause
    this.pendingCancelCause = undefined
    return cause
  }

  /** Flush coalesced records, close the harness step when present, and append `turn/end`. */
  private async closeTurn(turn: number, reason: TurnEndReason, step?: number): Promise<void> {
    this.deps.records.endTurn()
    this.session.append(
      step === undefined
        ? [['turn/end', { turn, reason }]]
        : [
            ['step/end', { turn, step }],
            ['turn/end', { turn, reason }],
          ],
    )
  }

  // ------------------------------------------------------------------
  // Runtime event intake
  // ------------------------------------------------------------------

  private onRuntimeEvent(envelope: RuntimeEventEnvelope): void {
    this.deps.records.write(envelope)
    const event = envelope.event
    if (envelope.replay !== true) {
      if (event.type === 'config.updated') {
        this.selectionSupport.observe(event.options)
      }
      if (event.type === 'permission.requested') this.approvals.offer(event.request)
      else if (event.type === 'permission.resolved') this.approvals.onResolved(event.requestId)
    }
    if (event.type === 'session.state') {
      if (event.state === 'failed') {
        // Failure clears unstarted inputs without ever producing turn.ended.
        this.terminalFailure = {
          kind: 'failed',
          failure: event.failure ?? { code: 'RUNTIME_FAILED', message: 'External session failed' },
        }
        for (const waiter of this.turnEndWaiters) waiter.resolve(this.terminalFailure)
        this.turnEndWaiters.clear()
        // The runtime cleared its queue. Discard the host's pending turns
        // through durable cancellation splices too, or whenIdle cannot settle.
        this.inboxImpl.clear()
      }
      if (event.state === 'idle' || event.state === 'detached' || event.state === 'failed') {
        for (const wake of this.runtimeIdleWaiters) wake()
        this.runtimeIdleWaiters.clear()
      }
      if (event.state === 'failed' || event.state === 'closed' || event.state === 'closing') {
        this.approvals.cancelAll()
      }
      this.syncCapabilities()
      this.checkIdle()
      return
    }
    if (event.type === 'turn.ended') {
      this.deps.records.endTurn()
      this.approvals.cancelTurn(String(event.turnId))
      const outcome = event.outcome
      this.lastTurnEnd = { turnId: outcomeTurnId(event), outcome }
      for (const waiter of [...this.turnEndWaiters]) {
        if (waiter.expectedTurnId === undefined || waiter.expectedTurnId === outcomeTurnId(event)) {
          this.turnEndWaiters.delete(waiter)
          waiter.resolve(outcome)
        }
      }
      this.checkIdle()
    }
  }

  /** Record the negotiated capability set whenever it becomes (or changes) observable. */
  private syncCapabilities(): void {
    const capabilities = this.deps.runtime.capabilities()
    if (capabilities !== undefined) this.deps.records.writeCapabilities(capabilities)
  }

  private quiescent(): boolean {
    if (this.disposing) return false
    if (this.phase !== 'idle' || this.maintenance !== undefined) return false
    if (this.inboxImpl.hasPending) return false
    const state = this.deps.runtime.snapshot().state
    return state !== 'running' && state !== 'starting'
  }

  private checkIdle(): void {
    if (!this.quiescent()) return
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
  }
}

function outcomeTurnId(event: Extract<RuntimeEventEnvelope['event'], { type: 'turn.ended' }>): string {
  return event.turnId
}

function errorToReason(error: unknown): TurnEndReason {
  if (isRuntimeError(error)) {
    return { kind: 'error', error: { message: error.message, code: error.code } }
  }
  return {
    kind: 'error',
    error: {
      message: error instanceof Error ? error.message : String(error),
      code: 'UNKNOWN',
    },
  }
}
