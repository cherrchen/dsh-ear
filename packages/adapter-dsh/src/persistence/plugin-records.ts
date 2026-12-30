/**
 * The ONE module allowed to call `appendPluginRecord` (ADR-0007 restricted
 * dependency). Every external-harness observation the DSH integration wants
 * durable-but-non-authoritative lives here as a `plugin:`-namespaced record.
 *
 * Readers must tolerate missing records and unknown payload shapes: the
 * binding authority is the plugin's own storage domain, never the session
 * log. Replayed runtime events (`envelope.replay === true`) are NOT recorded
 * — the DSH log already holds that history from the original attach.
 *
 * Delta coalescing: consecutive `message.delta` / `reasoning.delta` events
 * whose content is a single text block and that share (type, turnId,
 * messageId, role) merge into one record whose text accumulates. The pending
 * delta flushes on a merge-key change, any non-delta record, `endTurn()`,
 * `flush()`, `close()`, or after {@link DELTA_FLUSH_MS} without new deltas —
 * so a token stream costs a handful of records, not one per token.
 */

import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { Session } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import type {
  AgentCapabilities,
  ConfigOption,
  RuntimeBinding,
  RuntimeEvent,
  RuntimeEventEnvelope,
} from '@dsh-ear/contracts'

// appendPluginRecord calls Session.#appendRecord. Even byte-identical module
// copies have different private brands. Choose once BEFORE append, never retry
// a failed publication or share one mutable "current host" across profiles.
const writers = new WeakMap<object, typeof appendPluginRecord>()

export function registerSessionRecordStore(store: typeof import('@deepseek-ai/dsh-session-store')): void {
  writers.set(store.Session.prototype, store.appendPluginRecord)
}

function writerFor(session: Session): typeof appendPluginRecord {
  return writers.get(Object.getPrototypeOf(session)) ?? appendPluginRecord
}

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    /** Coalesced or point-in-time external output: deltas, tool calls, plans. */
    'plugin:dsh-ear/output': ExternalAgentRecord
    /** The runtime's own turn outcome detail, recorded beside the native turn/end. */
    'plugin:dsh-ear/turn': ExternalAgentRecord
    /** Permission request lifecycle as reported by the harness. */
    'plugin:dsh-ear/permission': ExternalAgentRecord
    /** Session-level facts: config options, commands, info, usage, extensions. */
    'plugin:dsh-ear/session': ExternalAgentRecord
    /** Latest `session.state` reported by the runtime. */
    'plugin:dsh-ear/status': ExternalAgentRecord
    /** Capabilities negotiated at the most recent attach. */
    'plugin:dsh-ear/capabilities': ExternalCapabilitiesRecord
    /**
     * The durable external-ownership marker, written once right after the
     * creation/resume transaction publishes the agent. Because fork seeds
     * copy the source prefix verbatim, this record is what lets the creation
     * veto recognize a native fork of an external session — the child id
     * itself has no binding.
     */
    'plugin:dsh-ear/binding': ExternalBindingRecord
    /**
     * Promotion marker: a native blank Session selected a virtual
     * external-runtime model and this plugin replaced it with an external
     * Session in the same workspace. Written to the NATIVE session log (the
     * promotion source), not to the external session, so the client can
     * navigate and a repeated selection stays idempotent.
     */
    'plugin:dsh-ear/promotion': ExternalPromotionRecord
    /**
     * Handoff marker: an EXTERNAL session's native-picker selection asked for
     * a model outside its harness, so the plugin opened another Session for
     * it. Written to the external session log so the client can navigate; the
     * external session itself stays in history.
     */
    'plugin:dsh-ear/handoff': ExternalHandoffRecord
    /**
     * Delegation ledger fact (ADR-0015): one external session's native-
     * subagent access grants, start tickets, lifecycle outcomes, and child
     * messages. Written to the EXTERNAL parent session log; the ledger fold
     * rebuilds the delegation state from it after a host restart.
     */
    'plugin:dsh-ear/delegation': ExternalDelegationRecord
    /**
     * Harness-owned child session facts (ADR-0016): the `marker` kind is the
     * ownership record the creation veto rule (d) reads — a session whose own
     * log carries it must never publish a native Agent. `snapshot` kinds carry
     * each harness-reported activity change verbatim; `disconnected` is the
     * only projector-local display state, never harness-reported.
     */
    'plugin:dsh-ear/child': ExternalChildRecord
  }
}

/** Harness-owned child session record (ADR-0016), discriminated by `kind`. */
export type ExternalChildRecord =
  | {
      readonly kind: 'marker'
      readonly source: 'harness'
      /** Runtime session id of the external root session. */
      readonly rootSessionId: string
      /** The harness's own session id for this child. */
      readonly externalSessionId: string
      readonly agentDefinitionId: string
    }
  | {
      readonly kind: 'snapshot'
      readonly activity: 'running' | 'requires-action' | 'idle' | 'unknown' | 'unconfirmed' | 'disconnected'
      readonly stopReason?: string
      readonly error?: { readonly message: string; readonly code?: string }
      readonly cancellable: boolean
      readonly title?: string
      readonly description?: string
    }

/**
 * One recorded runtime event. `event` is the contracts {@link RuntimeEvent}
 * verbatim (JSON-safe by construction); delta records carry the merged event
 * with concatenated text.
 *
 * `stream` identifies one uninterrupted delta run: every coalesced delta
 * record belonging to the same text/reasoning stream carries the same value,
 * so readers can fold the run back into a single message even though the
 * writer flushed it as several records. A mapped non-delta record, a merge-key
 * change, or a turn end starts a new stream. Absent on non-delta records.
 */
export interface ExternalAgentRecord {
  readonly event: RuntimeEvent
  readonly stream?: string
}

/** The promotion marker carried by the promotion record. */
export interface ExternalPromotionRecord {
  /** External session created for the promoted native Session; absent on failure. */
  readonly sessionId?: string
  /** Failure text when the promotion (or the switch) was refused. */
  readonly error?: string
  /** Runtime/definition that was selected. */
  readonly agentDefinitionId: string
  /** Virtual model id that triggered the promotion. */
  readonly model: string
}

/** The handoff marker carried by the handoff record. */
export interface ExternalHandoffRecord {
  /** Session opened for the selected model, when the handoff succeeded. */
  readonly sessionId?: string
  /** Failure text when the target session could not be created. */
  readonly error?: string
  /** Provider the user selected outside this harness. */
  readonly provider: string
  /** Model the user selected outside this harness. */
  readonly model: string
}

/** The capability snapshot carried by the capabilities record. */
export interface ExternalCapabilitiesRecord {
  readonly capabilities: AgentCapabilities
}

/**
 * One delegation ledger fact (ADR-0015). A single record type with a
 * discriminated `kind` keeps one durable namespace for the whole lifecycle:
 *
 * - `access`: the session's tool access was enabled or revoked;
 * - `requested`: a start ticket, appended BEFORE the upstream call — the
 *   append is a gate, so a failed write fails the start;
 * - `started`: the upstream activation published the child;
 * - `settled`: the child reached a terminal state with its result;
 * - `failed`: the start itself failed (never written for a settled child);
 * - `message`: the child addressed the parent through `send_message`.
 */
export type ExternalDelegationRecord =
  | { readonly kind: 'access'; readonly enabled: boolean }
  | {
      readonly kind: 'requested'
      readonly childId: string
      readonly requestId?: string
      readonly label: string
      readonly name?: string
      readonly promptHash: string
    }
  | { readonly kind: 'started'; readonly childId: string; readonly name: string }
  | {
      readonly kind: 'settled'
      readonly childId: string
      readonly stopReason: string
      readonly output: string
      readonly truncated?: boolean
      readonly diagnostic?: string
    }
  | { readonly kind: 'failed'; readonly childId: string; readonly error: string; readonly code?: string }
  | {
      readonly kind: 'message'
      readonly childId: string
      readonly text: string
      readonly truncated?: boolean
    }

/**
 * The binding snapshot carried by the ownership marker. Ids are plain
 * strings (the branded contract ids stringify losslessly); the plugin's
 * binding store remains the authority — this record only proves "the log
 * this prefix came from belonged to an external session".
 */
export interface ExternalBindingRecord {
  readonly binding: {
    readonly sessionId: string
    readonly runtimeId: string
    readonly agentDefinitionId: string
    readonly externalSessionId?: string
    readonly resumeStrategy: string
    readonly status: string
    readonly revision: number
  }
}

const RECORD_TYPE = {
  output: 'plugin:dsh-ear/output',
  turn: 'plugin:dsh-ear/turn',
  permission: 'plugin:dsh-ear/permission',
  session: 'plugin:dsh-ear/session',
  status: 'plugin:dsh-ear/status',
  capabilities: 'plugin:dsh-ear/capabilities',
  binding: 'plugin:dsh-ear/binding',
  promotion: 'plugin:dsh-ear/promotion',
  handoff: 'plugin:dsh-ear/handoff',
  delegation: 'plugin:dsh-ear/delegation',
  child: 'plugin:dsh-ear/child',
} as const

type RecordType = (typeof RECORD_TYPE)[keyof typeof RECORD_TYPE]

/** Flush window for coalesced deltas. */
export const DELTA_FLUSH_MS = 250

/**
 * Write the promotion marker onto the NATIVE session that selected a virtual
 * external-runtime model. Kept in this module because ADR-0007 confines
 * `appendPluginRecord` callers to it.
 * @param session - the promoted native session (must already be announced).
 * @param record - external session id + selected runtime/model.
 * @param onError - report the original failure to the host log.
 * @returns whether the marker was written; append failures are contained.
 */
export function markPromotedSession(
  session: Session,
  record: ExternalPromotionRecord,
  onError?: (error: unknown) => void,
): boolean {
  try {
    writerFor(session)(session, RECORD_TYPE.promotion, record)
    return true
  } catch (error) {
    onError?.(error)
    return false
  }
}

/**
 * Write one delegation ledger fact onto the EXTERNAL parent session.
 * Unlike every other record this one can be a GATE: a `requested` ticket
 * must be durable before the upstream start runs, so the caller decides
 * whether a failure is contained (`best-effort`) or propagated.
 * @param session - the external parent session.
 * @param record - the ledger fact.
 * @param mode - `gate` rethrows the append failure; `best-effort` reports it.
 * @returns whether the record was written.
 */
export function writeDelegationRecord(
  session: Session,
  record: ExternalDelegationRecord,
  mode: 'gate' | 'best-effort',
  onError?: (error: unknown) => void,
): boolean {
  try {
    writerFor(session)(session, RECORD_TYPE.delegation, record)
    return true
  } catch (error) {
    if (mode === 'gate') throw error
    onError?.(error)
    return false
  }
}

/**
 * Write one harness-child record onto the CHILD projection session
 * (ADR-0016). Always best-effort: the harness remains the authority and a
 * rejected append must never break the parent session.
 * @returns whether the record was written.
 */
export function writeChildRecord(
  session: Session,
  record: ExternalChildRecord,
  onError?: (error: unknown) => void,
): boolean {
  try {
    writerFor(session)(session, RECORD_TYPE.child, record)
    return true
  } catch (error) {
    onError?.(error)
    return false
  }
}

type DeltaEvent = Extract<RuntimeEvent, { type: 'message.delta' | 'reasoning.delta' }>

/** Text carried by one delta event, or `undefined` for non-text events. */
function deltaText(event: RuntimeEvent): string | undefined {
  if (event.type !== 'message.delta' && event.type !== 'reasoning.delta') return undefined
  return event.content.type === 'text' ? event.content.text : undefined
}

interface PendingDelta {
  readonly mergeKey: string
  readonly recordType: RecordType
  readonly stream: string
  event: RuntimeEvent
  timer: ReturnType<typeof setTimeout>
}

function isTextDelta(event: RuntimeEvent): event is DeltaEvent {
  return deltaText(event) !== undefined
}

function deltaMergeKey(event: DeltaEvent): string {
  return [
    event.type,
    event.turnId ?? '',
    event.messageId ?? '',
    event.type === 'message.delta' ? event.role : '',
  ].join('')
}

function withMergedText(event: DeltaEvent, text: string): RuntimeEvent {
  return { ...event, content: { type: 'text', text } }
}

function recordTypeFor(event: RuntimeEvent): RecordType | undefined {
  switch (event.type) {
    case 'message.delta':
    case 'reasoning.delta':
    case 'tool.observed':
    case 'plan.updated':
    case 'session.message':
      return RECORD_TYPE.output
    case 'turn.ended':
      return RECORD_TYPE.turn
    case 'permission.requested':
    case 'permission.resolved':
      return RECORD_TYPE.permission
    case 'config.updated':
    case 'commands.updated':
    case 'session.info':
    case 'usage.reported':
    case 'extension':
      return RECORD_TYPE.session
    case 'session.state':
      return RECORD_TYPE.status
    // turn.started duplicates the native turn/start fact.
    default:
      return undefined
  }
}

/**
 * Per-session plugin-record writer. One instance per live ExternalAgent;
 * `close()` flushes the pending delta and stops the timer.
 */
export class SessionRecordWriter {
  private pending: PendingDelta | undefined
  private closed = false
  /** Merge key of the currently open delta stream; `undefined` between runs. */
  private streamKey: string | undefined
  private streamId = ''
  private streamSeq = 0
  private readonly instanceId = randomUUID()
  private lastCapabilitiesJson: string | undefined
  private lastConfigOptionsJson: string | undefined

  constructor(
    private readonly session: Session,
    private readonly flushMs: number = DELTA_FLUSH_MS,
    private readonly onBindingError?: (error: unknown) => void,
  ) {}

  /**
   * Record one delivered runtime event. Replay envelopes and unmapped types
   * are ignored; everything else lands as a `plugin:` record. A mapped
   * non-delta record ends the open delta stream.
   */
  write(envelope: RuntimeEventEnvelope): void {
    if (this.closed || envelope.replay === true) return
    const event = envelope.event
    const recordType = recordTypeFor(event)
    if (recordType === undefined) return
    if (isTextDelta(event)) {
      this.writeDelta(recordType, event)
      return
    }
    this.flushPending()
    this.streamKey = undefined
    this.append(recordType, event)
  }

  /** Flush any pending delta and close the open delta stream; called when a runtime turn ends. */
  endTurn(): void {
    this.flushPending()
    this.streamKey = undefined
  }

  /** Flush pending state without closing; safe to call repeatedly. */
  flush(): void {
    this.flushPending()
  }

  /** Flush and stop; idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.flushPending()
  }

  /**
   * Write the durable external-ownership marker. Called once by the
   * lifecycle transaction after `agents.announce` completes (plugin records
   * require a finished creation announcement). Best-effort like every
   * record: a rejected append is contained — the binding store stays the
   * authority, the marker only travels into fork seeds.
   */
  markBound(binding: RuntimeBinding): void {
    if (this.closed) return
    try {
      writerFor(this.session)(this.session, RECORD_TYPE.binding, {
        binding: {
          sessionId: String(binding.sessionId),
          runtimeId: String(binding.runtimeId),
          agentDefinitionId: String(binding.agentDefinitionId),
          ...(binding.externalSessionId === undefined
            ? {}
            : { externalSessionId: String(binding.externalSessionId) }),
          resumeStrategy: binding.resumeStrategy,
          status: binding.status,
          revision: binding.revision,
        },
      })
    } catch (error) {
      this.onBindingError?.(error)
      // Contained: the marker is a durable hint, never a gate.
    }
  }

  /**
   * Record the handoff marker on the EXTERNAL session: the native picker
   * selected a model outside this harness and a target Session was opened (or
   * failed to open). The browser navigates to it; the external session stays
   * in history.
   */
  writeHandoff(record: ExternalHandoffRecord): void {
    if (this.closed) return
    try {
      writerFor(this.session)(this.session, RECORD_TYPE.handoff, record)
    } catch {
      // Contained: the marker is a navigation hint, never a gate.
    }
  }

  /**
   * Record the config options advertised at attach. Eager attach resolves
   * before the agent subscribes, so the `config.updated` runtime event never
   * reaches this writer — the lifecycle publishes the snapshot once the
   * session accepts records (same honesty rule as capabilities: only when
   * the value changes). Lazy attach instead emits the event itself.
   */
  writeConfigOptions(options: readonly ConfigOption[]): void {
    if (this.closed) return
    const json = JSON.stringify(options)
    if (json === this.lastConfigOptionsJson) return
    this.lastConfigOptionsJson = json
    try {
      writerFor(this.session)(this.session, RECORD_TYPE.session, {
        event: { type: 'config.updated', options: [...options] },
      })
    } catch {
      // Contained like every record: config options are a durable hint.
    }
  }

  /**
   * Record the capability set negotiated at the current attach. Written only
   * when the value actually changes (lazy attach negotiates after the agent
   * exists, so the first `session.state` of a fresh attach is the trigger).
   */
  writeCapabilities(capabilities: AgentCapabilities): void {
    if (this.closed) return
    const json = JSON.stringify(capabilities)
    if (json === this.lastCapabilitiesJson) return
    this.lastCapabilitiesJson = json
    try {
      writerFor(this.session)(this.session, RECORD_TYPE.capabilities, { capabilities })
    } catch {
      // Contained like every record: capabilities are a durable hint.
    }
  }

  private writeDelta(recordType: RecordType, event: DeltaEvent): void {
    const mergeKey = deltaMergeKey(event)
    const pending = this.pending
    if (pending !== undefined && pending.mergeKey === mergeKey && pending.recordType === recordType) {
      clearTimeout(pending.timer)
      const accumulated = (deltaText(pending.event) ?? '') + (deltaText(event) ?? '')
      pending.event = withMergedText(event, accumulated)
      pending.timer = this.armTimer(pending)
      return
    }
    this.flushPending()
    if (this.streamKey !== mergeKey) {
      this.streamKey = mergeKey
      this.streamId = `${this.instanceId}:${++this.streamSeq}`
    }
    const created = {
      mergeKey,
      recordType,
      stream: this.streamId,
      event,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
    }
    created.timer = this.armTimer(created)
    this.pending = created
  }

  private armTimer(pending: PendingDelta): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (this.pending === pending) this.flushPending()
    }, this.flushMs)
    timer.unref?.()
    return timer
  }

  private flushPending(): void {
    const pending = this.pending
    if (pending === undefined) return
    this.pending = undefined
    clearTimeout(pending.timer)
    this.append(pending.recordType, pending.event, pending.stream)
  }

  private append(recordType: RecordType, event: RuntimeEvent, stream?: string): void {
    // Records are best-effort durable hints; a rejected append (e.g. session
    // already detached during teardown) must not break the event pipeline.
    try {
      writerFor(this.session)(this.session, recordType, stream === undefined ? { event } : { event, stream })
    } catch {
      // Contained: plugin records never gate the driver or the runtime.
    }
  }
}
