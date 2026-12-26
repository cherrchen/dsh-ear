/**
 * Harness-owned child session projector (ADR-0016): one instance per live
 * external session, fed from the runtime event stream. For every child the
 * harness announces it materializes a real DSH session — durable header
 * (`origin: 'subagent'`, `parentSession`, unregistered preset sentinel),
 * `subagent/descriptor`, ownership marker, and the parent's
 * `subagent/catalog` entry — so the native subagent UI renders it read-only.
 * No Agent is ever created: `follow()` never activates subagent-origin
 * sessions, and veto rule (d) refuses any that appears anyway.
 *
 * Only observed facts are recorded. Turn boundaries derive from reported
 * work start/stop: `turn/start` opens on `running`/`requires-action` or the
 * first live content while no turn is open; `turn/end` closes on `idle` with
 * the least-claiming honest reason (an absent stop reason means the harness
 * never said the work completed — `interrupted`, not `completed`).
 * `unknown` never touches the open turn: it is not a task outcome.
 * `disconnected` is a projector-local display state written when the feed
 * is severed (parent detach/failure/close, dispose, or crash repair at
 * resume) — never a harness-reported fact.
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionStore } from '@deepseek-ai/dsh-session'
import type { TurnEndReason } from '@deepseek-ai/dsh-session'
import type { SessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { SessionPreparation } from '@deepseek-ai/dsh-session-store'
import type { ChildSessionSnapshot, RuntimeEvent, RuntimeEventEnvelope } from '@dsh-ear/contracts'
import { EXTERNAL_SESSION_AGENT_PRESET } from '../lifecycle/transactions.ts'
import { SessionRecordWriter, writeChildRecord } from '../persistence/plugin-records.ts'

/** Widened event view: upstream-owned types (`subagent/*`) augment the map in
 * packages this plugin never imports, so reads treat every event structurally. */
type AnyEvent = { readonly type: string; readonly data?: unknown }

function eventsOf(session: Session): readonly AnyEvent[] {
  return session.snapshotEvents() as unknown as readonly AnyEvent[]
}

function appendEvent(session: Session, type: string, data: unknown): void {
  // The typed overloads key off SessionEventMap members; `subagent/*` types
  // augment it only inside upstream packages this plugin never imports.
  ;(session.append as (type: string, data: unknown) => void)(type, data)
}

const DSH_ID_PREFIX = 'harness-child-'
const SUBAGENT_DESCRIPTOR_VERSION = 3
const DESCRIPTOR_PROVIDER = 'dsh-ear:harness'

/** Deterministic DSH session id for one harness-owned child. */
export function harnessChildDshId(rootDshSessionId: string, externalChildId: string): SessionId {
  const digest = createHash('sha256')
    .update(rootDshSessionId)
    .update('\0')
    .update(externalChildId)
    .digest('hex')
  return SessionId(`${DSH_ID_PREFIX}${digest.slice(0, 32)}`)
}

export interface HarnessChildrenDeps {
  readonly hostCtx: Context
  /** The external parent session (the tree root this projector serves). */
  readonly rootSession: Session
  readonly agentDefinitionId: string
  readonly sessions: SessionStore
  readonly sessionData: SessionDataService
}

type Activity = ChildSessionSnapshot['activity'] | 'disconnected'

interface ChildState {
  readonly externalId: string
  readonly dshId: SessionId
  /** External id of the parent child; `undefined` when the root is the parent. */
  readonly parentExternalId: string | undefined
  activity: Activity
  stopReason: string | undefined
  error: { message: string; code?: string } | undefined
  cancellable: boolean
  title: string | undefined
  description: string | undefined
  cwd: string | undefined
  /** `pending` until materialization finishes; `failed` contains creation. */
  phase: 'pending' | 'live' | 'failed'
  session: Session | undefined
  data: SessionData | undefined
  writer: SessionRecordWriter | undefined
  detachStore: (() => void) | undefined
  turnOpen: boolean
  currentTurn: number
  nextTurn: number
  disconnected: boolean
  /** Whether this child had DSH history before the current attachment. */
  skipReplayContent: boolean
  /** Serialization chain: every mutation of this child appends here. */
  chain: Promise<void>
}

function isActiveish(activity: Activity): boolean {
  return (
    activity === 'running' ||
    activity === 'requires-action' ||
    activity === 'unknown' ||
    activity === 'unconfirmed'
  )
}

/**
 * Map one reported idle stop reason to the native `turn/end` reason. The
 * least-claiming honest kind wins: `end_turn` is the only completed the
 * harness actually claimed; an absent stop reason means completion is NOT
 * known, so the turn closes `interrupted` — the reason that asserts nothing
 * about the outcome — never `completed`.
 */
export function childTurnEndReason(
  stopReason: string | undefined,
  error: { message: string; code?: string } | undefined,
): TurnEndReason {
  if (stopReason === 'end_turn') return { kind: 'completed' }
  if (stopReason === 'cancelled') return { kind: 'aborted', reason: { kind: 'user' } }
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  if (stopReason === 'error') {
    return {
      kind: 'error',
      error: { message: error?.message ?? 'child session error', code: error?.code ?? 'UNKNOWN' },
    }
  }
  if (stopReason === 'refusal') {
    return {
      kind: 'error',
      error: { message: error?.message ?? 'the harness child refused the turn', code: 'REFUSED' },
    }
  }
  if (stopReason === 'max_turn_requests') {
    return {
      kind: 'error',
      error: { message: 'the harness child exceeded its turn request budget', code: 'MAX_TURN_REQUESTS' },
    }
  }
  return { kind: 'interrupted' }
}

export class HarnessChildrenProjector {
  private readonly deps: HarnessChildrenDeps
  private readonly children = new Map<string, ChildState>()
  private disposed = false
  private disposePromise: Promise<void> | undefined

  constructor(deps: HarnessChildrenDeps) {
    this.deps = deps
  }

  private warn(message: string, error?: unknown): void {
    this.deps.hostCtx.logger.warn(
      `harness-children "${String(this.deps.rootSession.id)}": ${message}${error === undefined ? '' : `: ${String(error)}`}`,
    )
  }

  /** Root session id string — the deterministic-id input. */
  private get rootId(): string {
    return String(this.deps.rootSession.id)
  }

  /** Display title of one known child, for approval ask reasons. */
  childTitle(externalChildId: string): string | undefined {
    const entry = this.children.get(externalChildId)
    return entry?.title ?? entry?.description
  }

  /** The harness external id of the child projecting onto `dshId`, if live-tracked here. */
  externalIdForDshId(dshId: string): string | undefined {
    for (const entry of this.children.values()) {
      if (entry.dshId === dshId) return entry.externalId
    }
    return undefined
  }

  // ------------------------------------------------------------------
  // Event feed (runtime subscription of the owning ExternalAgent)
  // ------------------------------------------------------------------

  /** Feed one runtime envelope; the projector owns every child-scoped fact. */
  handleEvent(envelope: RuntimeEventEnvelope): void {
    if (this.disposed) return
    const event = envelope.event
    const replay = envelope.replay === true
    if (event.type === 'child-session.updated') {
      this.onSnapshot(event.child, replay)
      return
    }
    if (event.type === 'child-session.event') {
      this.onChildEvent(String(event.childId), event.event, replay)
      return
    }
    if (event.type === 'session.state' && !replay) {
      if (event.state === 'detached' || event.state === 'failed' || event.state === 'closed') {
        this.markAllDisconnected()
      }
    }
  }

  private entryFor(snapshot: ChildSessionSnapshot): ChildState {
    const externalId = String(snapshot.id)
    let entry = this.children.get(externalId)
    if (entry === undefined) {
      entry = {
        externalId,
        dshId: harnessChildDshId(this.rootId, externalId),
        parentExternalId: snapshot.parentId === undefined ? undefined : String(snapshot.parentId),
        activity: snapshot.activity,
        stopReason: snapshot.stopReason,
        error: snapshot.error,
        cancellable: snapshot.cancellable,
        title: snapshot.title,
        description: snapshot.description,
        cwd: snapshot.cwd,
        phase: 'pending',
        session: undefined,
        data: undefined,
        writer: undefined,
        detachStore: undefined,
        turnOpen: false,
        currentTurn: 0,
        nextTurn: 1,
        disconnected: false,
        skipReplayContent: false,
        chain: Promise.resolve(),
      }
      this.children.set(externalId, entry)
      return entry
    }
    return entry
  }

  /** Snapshot field updates, applied strictly inside the serialization chain. */
  private applySnapshotFields(entry: ChildState, snapshot: ChildSessionSnapshot): void {
    if (snapshot.title !== undefined) entry.title = snapshot.title
    if (snapshot.description !== undefined) entry.description = snapshot.description
    if (snapshot.cwd !== undefined) entry.cwd = snapshot.cwd
    entry.activity = snapshot.activity
    entry.stopReason = snapshot.stopReason
    entry.error = snapshot.error
    entry.cancellable = snapshot.cancellable
  }

  /** Serialize one mutation of `entry` behind its chain; failures are contained. */
  private enqueue(entry: ChildState, work: () => Promise<void>): void {
    entry.chain = entry.chain.then(work).catch((error: unknown) => {
      this.warn(`child "${entry.externalId}" projection step failed`, error)
    })
  }

  private onSnapshot(snapshot: ChildSessionSnapshot, replay: boolean): void {
    const entry = this.entryFor(snapshot)
    if (this.disposed) return
    if (replay) {
      this.enqueue(entry, async () => this.applyReplayedSnapshot(entry, snapshot))
      return
    }
    this.enqueue(entry, async () => this.applyLiveSnapshot(entry, snapshot))
  }

  private onChildEvent(childId: string, event: RuntimeEvent, replay: boolean): void {
    const entry = this.children.get(childId)
    if (!entry) {
      this.warn(`event for unannounced child "${childId}" dropped`)
      return
    }
    this.enqueue(entry, async () => this.writeContent(entry, event, replay))
  }

  // ------------------------------------------------------------------
  // Snapshot application
  // ------------------------------------------------------------------

  private async applyLiveSnapshot(entry: ChildState, snapshot: ChildSessionSnapshot): Promise<void> {
    if (this.disposed) return
    this.applySnapshotFields(entry, snapshot)
    if (!(await this.ensureMaterialized(entry))) return
    // A live report revives the feed: the child is observably connected again.
    entry.disconnected = false
    this.writeSnapshotRecord(entry, snapshot.activity)
    const running = snapshot.activity === 'running' || snapshot.activity === 'requires-action'
    if (running && !entry.turnOpen) {
      this.openTurn(entry)
    }
    if (snapshot.activity === 'idle' && entry.turnOpen) {
      this.closeTurn(entry, childTurnEndReason(snapshot.stopReason, snapshot.error))
    }
    if (running || snapshot.activity === 'idle') {
      this.emitStatus(entry, running)
    }
  }

  private async applyReplayedSnapshot(entry: ChildState, snapshot: ChildSessionSnapshot): Promise<void> {
    if (this.disposed || entry.skipReplayContent) return
    this.applySnapshotFields(entry, snapshot)
    // Even a child with existing DSH history materializes (reopened, never
    // re-cataloged): later live content must land on the log and nested
    // children need their parent's projection session to exist.
    const wasLive = entry.phase === 'live'
    if (!(await this.ensureMaterialized(entry)) || entry.skipReplayContent || wasLive) return
    // Never-seen child: activity stays 'unconfirmed'; the snapshot record
    // says exactly that.
    this.writeSnapshotRecord(entry, 'unconfirmed')
  }

  // ------------------------------------------------------------------
  // Content
  // ------------------------------------------------------------------

  private writeContent(entry: ChildState, event: RuntimeEvent, replay: boolean): void {
    if (entry.phase !== 'live' || entry.writer === undefined) return
    if (replay && entry.skipReplayContent) return
    if (!replay) {
      // First live content while no turn is open starts the turn boundary.
      if (!entry.turnOpen && !entry.disconnected) {
        this.openTurn(entry)
        this.emitStatus(entry, true)
      }
    }
    // A session.message in the child from its parent (or another session)
    // renders as a message from another agent — the writer's output record
    // carries sender/recipient verbatim; it never becomes a user/message.
    const envelope: RuntimeEventEnvelope = {
      sessionId: entry.dshId as unknown as RuntimeEventEnvelope['sessionId'],
      seq: 0,
      at: Date.now(),
      event,
    }
    entry.writer.write(envelope)
  }

  // ------------------------------------------------------------------
  // Turn + status plumbing
  // ------------------------------------------------------------------

  private openTurn(entry: ChildState): void {
    if (entry.session === undefined || entry.turnOpen) return
    try {
      const turn = entry.nextTurn
      appendEvent(entry.session, 'turn/start', { turn })
      entry.currentTurn = turn
      entry.nextTurn = turn + 1
      entry.turnOpen = true
    } catch (error: unknown) {
      this.warn(`child "${entry.externalId}" turn/start append failed`, error)
    }
  }

  private closeTurn(entry: ChildState, reason: TurnEndReason): void {
    if (entry.session === undefined || !entry.turnOpen) return
    try {
      entry.writer?.endTurn()
      appendEvent(entry.session, 'turn/end', { turn: entry.currentTurn, reason })
      entry.turnOpen = false
    } catch (error: unknown) {
      this.warn(`child "${entry.externalId}" turn/end append failed`, error)
    }
  }

  private emitStatus(entry: ChildState, running: boolean): void {
    try {
      // The native list's running badge reads this public cordis event; the
      // projection sessions have no Agent to produce it (ADR-0016).
      ;(this.deps.hostCtx.emit as (event: string, ...args: unknown[]) => void)(
        'api-session/status',
        entry.dshId,
        running,
      )
    } catch (error: unknown) {
      this.warn(`child "${entry.externalId}" status emission failed`, error)
    }
  }

  private writeSnapshotRecord(entry: ChildState, activity: Activity): void {
    if (entry.session === undefined) return
    writeChildRecord(
      entry.session,
      {
        kind: 'snapshot',
        activity,
        ...(entry.stopReason === undefined ? {} : { stopReason: entry.stopReason }),
        ...(entry.error === undefined ? {} : { error: entry.error }),
        cancellable: entry.cancellable,
        ...(entry.title === undefined ? {} : { title: entry.title }),
        ...(entry.description === undefined ? {} : { description: entry.description }),
      },
      (error) => this.warn(`child "${entry.externalId}" snapshot record failed`, error),
    )
  }

  // ------------------------------------------------------------------
  // Disconnect
  // ------------------------------------------------------------------

  /** Mark every still-active child disconnected; idempotent per child. */
  markAllDisconnected(): void {
    for (const entry of this.children.values()) {
      // The whole decision queues behind everything already in flight:
      // snapshots still serialized ahead must land first, then cancel
      // authority dies with the feed and the outcome is evaluated.
      this.enqueue(entry, async () => {
        // The next load replays the history of this attachment too. Set
        // this inside the chain so the first import (possibly several
        // snapshots interleaved with content) finishes before suppression.
        if (entry.phase === 'live') entry.skipReplayContent = true
        entry.cancellable = false
        if (entry.disconnected) return
        if (entry.activity === 'idle') {
          // Idle children keep their durable outcome: the work already
          // ended and there is nothing left to disconnect. The snapshot
          // refresh only revokes the cancel authority the running record
          // may still carry.
          if (entry.phase === 'live') this.writeSnapshotRecord(entry, 'idle')
          return
        }
        // Active/unknown ones can no longer be confirmed — never infer
        // what the harness did not report.
        entry.disconnected = true
        if (entry.turnOpen) this.closeTurn(entry, { kind: 'interrupted' })
        if (entry.phase === 'live') {
          this.writeSnapshotRecord(entry, 'disconnected')
          this.emitStatus(entry, false)
        }
      })
    }
  }

  // ------------------------------------------------------------------
  // Materialization
  // ------------------------------------------------------------------

  /** Whether the direct parent's catalog already names this child. */
  private isCataloged(entry: ChildState): boolean {
    const parent = this.dshParentSession(entry)
    if (parent === undefined) return false
    for (const event of eventsOf(parent)) {
      if (event.type === 'subagent/catalog') {
        const data = event.data as { childId?: unknown } | undefined
        if (data?.childId === entry.dshId) return true
      }
    }
    return false
  }

  /** The DSH session of the direct parent: root, or an already-live child. */
  private dshParentSession(entry: ChildState): Session | undefined {
    if (entry.parentExternalId === undefined) return this.deps.rootSession
    const parent = this.children.get(entry.parentExternalId)
    return parent?.session
  }

  /** Effective cwd: own → nearest ancestor → root (ADR-0016 inheritance). */
  private effectiveCwd(entry: ChildState): string {
    let cursor: ChildState | undefined = entry
    while (cursor !== undefined) {
      if (cursor.cwd !== undefined) return cursor.cwd
      cursor = cursor.parentExternalId === undefined ? undefined : this.children.get(cursor.parentExternalId)
    }
    return this.deps.rootSession.header.cwd ?? '/'
  }

  /**
   * Materialize the child's DSH session exactly once; nested children wait
   * for their parent's projection session. Reopening never re-catalogs.
   * @returns whether the child is live afterwards.
   */
  private async ensureMaterialized(entry: ChildState): Promise<boolean> {
    if (entry.phase === 'live') return true
    if (entry.phase === 'failed') return false
    // Nested children wait for their parent's projection session first.
    if (entry.parentExternalId !== undefined) {
      const parent = this.children.get(entry.parentExternalId)
      if (parent !== undefined) {
        await parent.chain
        if (parent.phase !== 'live') {
          entry.phase = 'failed'
          this.warn(`child "${entry.externalId}" parent projection unavailable; contained`)
          return false
        }
      }
    }
    try {
      const cataloged = this.isCataloged(entry)
      entry.skipReplayContent = cataloged
      if (cataloged) await this.reopen(entry)
      else await this.create(entry)
      entry.phase = 'live'
      return true
    } catch (error: unknown) {
      entry.phase = 'failed'
      // Creation failure is contained and logged; the parent never breaks.
      this.warn(`child "${entry.externalId}" creation failed; contained`, error)
      return false
    }
  }

  /** Fresh creation: data → prepare → enter → announce → descriptor/marker/catalog. */
  private async create(entry: ChildState): Promise<void> {
    const parent = this.dshParentSession(entry)
    if (parent === undefined) throw new Error('direct parent session unavailable')
    const parentDepth = (parent.header as { delegationDepth?: number }).delegationDepth ?? 0
    const data = await this.deps.sessionData.create(entry.dshId, {
      cwd: this.effectiveCwd(entry),
      parentSession: parent.id,
      origin: 'subagent',
      agentPreset: EXTERNAL_SESSION_AGENT_PRESET,
      delegationDepth: parentDepth + 1,
    })
    let session: Session
    try {
      session = this.deps.sessions.prepare(data, { mode: 'create' })
    } catch (error: unknown) {
      await data.close().catch(() => {})
      throw error
    }
    using preparation = SessionPreparation.create(session)
    session = preparation.session
    // Constructor markers must reach storage before store entry hands
    // live-event persistence to the mounted backend.
    await data.flush()
    entry.detachStore = this.deps.sessions.enter(session)
    this.deps.sessions.announce(session)
    try {
      // A store-owned Session accepts appends only after its creation
      // announcement completes — the same window upstream's agent factory uses
      // for the continuable descriptor. The descriptor identifies the child as
      // a one-shot subagent before the first content; cold reads key off it.
      appendEvent(session, 'subagent/descriptor', {
        version: SUBAGENT_DESCRIPTOR_VERSION,
        mode: 'one-shot',
        provider: DESCRIPTOR_PROVIDER,
        ...(entry.title === undefined && entry.description === undefined
          ? {}
          : { label: entry.title ?? entry.description ?? '' }),
      })
      entry.session = session
      entry.data = data
      entry.writer = new SessionRecordWriter(session, undefined, (error) =>
        this.warn(`child "${entry.externalId}" record write failed`, error),
      )
      // Ownership marker: veto rule (d) refuses any native Agent for this
      // log. Without it the child MUST NOT be published to the catalog — an
      // unmarked session would escape the veto entirely.
      const marked = writeChildRecord(session, {
        kind: 'marker',
        source: 'harness',
        rootSessionId: this.rootId,
        externalSessionId: entry.externalId,
        agentDefinitionId: this.deps.agentDefinitionId,
      })
      if (!marked) throw new Error('ownership marker write failed')
      // Parent catalog append: one-shot, version 1 — never a `name` key.
      try {
        appendEvent(parent, 'subagent/catalog', {
          version: 1,
          childId: entry.dshId,
          childCreatedAt: Date.now(),
          mode: 'one-shot',
          ...(entry.title === undefined && entry.description === undefined
            ? {}
            : { label: entry.title ?? entry.description ?? '' }),
        })
      } catch (error: unknown) {
        this.warn(`child "${entry.externalId}" catalog append failed`, error)
      }
    } catch (error: unknown) {
      // Creation failed after store entry: release everything the child
      // session holds so nothing half-published leaks.
      entry.writer?.close()
      entry.session = undefined
      entry.data = undefined
      entry.writer = undefined
      try {
        entry.detachStore?.()
      } catch {
        // detach failure is contained below either way
      }
      entry.detachStore = undefined
      await data.close().catch(() => {})
      throw error
    }
  }

  /** Reopen a cataloged child: never re-cataloged, never re-marked. */
  private async reopen(entry: ChildState): Promise<void> {
    const live = this.deps.sessions.get(entry.dshId)
    if (live !== undefined) {
      entry.session = live
      entry.writer ??= new SessionRecordWriter(live, undefined, (error) =>
        this.warn(`child "${entry.externalId}" record write failed`, error),
      )
      return
    }
    const data = await this.deps.sessionData.open(entry.dshId, { mode: 'write' })
    using preparation = SessionPreparation.create(this.deps.sessions.prepare(data, { mode: 'restore' }))
    const session = preparation.session
    await data.flush()
    entry.detachStore = this.deps.sessions.enter(session)
    this.deps.sessions.announce(session)
    entry.session = session
    entry.data = data
    entry.writer = new SessionRecordWriter(session, undefined, (error) =>
      this.warn(`child "${entry.externalId}" record write failed`, error),
    )
    // Replayed turns restored mid-turn are repaired by upstream cold reads;
    // the projector's own turn bookkeeping restarts closed — but numbering
    // continues where the persisted history stopped, never reusing a turn.
    entry.turnOpen = false
    let highestTurn = 0
    for (const event of eventsOf(session)) {
      if (event.type !== 'turn/start') continue
      const turn = (event.data as { turn?: number } | undefined)?.turn ?? 0
      if (turn > highestTurn) highestTurn = turn
    }
    entry.nextTurn = highestTurn + 1
  }

  // ------------------------------------------------------------------
  // Crash repair at resume
  // ------------------------------------------------------------------

  /**
   * Scan the persisted tree once at projector start: children whose last
   * snapshot was still active when the host died are marked disconnected and
   * their orphaned turn closes interrupted. Idle children need nothing —
   * their outcome is already durable.
   */
  async repairAfterResume(): Promise<void> {
    const scan = async (parent: Session): Promise<void> => {
      for (const event of eventsOf(parent)) {
        if (event.type !== 'subagent/catalog') continue
        const data = event.data as { childId?: unknown } | undefined
        const childId = typeof data?.childId === 'string' ? (data.childId as SessionId) : undefined
        if (childId === undefined || !childId.startsWith(DSH_ID_PREFIX)) continue
        await this.repairOne(childId)
      }
    }
    try {
      await scan(this.deps.rootSession)
    } catch (error: unknown) {
      this.warn('crash repair scan failed; contained', error)
    }
  }

  private async repairOne(dshId: SessionId): Promise<void> {
    let data: SessionData | undefined
    try {
      data = await this.deps.sessionData.open(dshId, { mode: 'write' })
      const events = (await data.readEvents()) as unknown as readonly AnyEvent[]
      let lastActivity: Activity | undefined
      let openTurn: number | undefined
      let nestedCatalog = false
      for (const event of events) {
        if (event.type === 'plugin:dsh-ear/child') {
          const record = event.data as { kind?: string; activity?: Activity } | undefined
          if (record?.kind === 'snapshot' && record.activity !== undefined) lastActivity = record.activity
        } else if (event.type === 'turn/start') {
          openTurn = (event.data as { turn?: number } | undefined)?.turn
        } else if (event.type === 'turn/end') {
          openTurn = undefined
        } else if (event.type === 'subagent/catalog') {
          nestedCatalog = true
        }
      }
      const needsRepair =
        lastActivity !== undefined &&
        lastActivity !== 'idle' &&
        lastActivity !== 'disconnected' &&
        isActiveish(lastActivity)
      if (!needsRepair && openTurn === undefined) {
        // Nothing to repair; recurse into nested catalogs still, cheaply.
        if (!nestedCatalog) return
      }
      using preparation = SessionPreparation.create(this.deps.sessions.prepare(data, { mode: 'restore' }))
      const session = preparation.session
      await data.flush()
      const detach = this.deps.sessions.enter(session)
      this.deps.sessions.announce(session)
      try {
        if (openTurn !== undefined) {
          appendEvent(session, 'turn/end', { turn: openTurn, reason: { kind: 'interrupted' } })
        }
        if (needsRepair) {
          writeChildRecord(
            session,
            { kind: 'snapshot', activity: 'disconnected', cancellable: false },
            (error) => this.warn(`child "${dshId}" repair snapshot failed`, error),
          )
        }
        // Nested children repair through their own catalog scan.
        for (const event of eventsOf(session)) {
          if (event.type !== 'subagent/catalog') continue
          const nested = event.data as { childId?: unknown } | undefined
          const nestedId = typeof nested?.childId === 'string' ? (nested.childId as SessionId) : undefined
          if (nestedId !== undefined && nestedId.startsWith(DSH_ID_PREFIX)) await this.repairOne(nestedId)
        }
      } finally {
        detach()
      }
    } catch (error: unknown) {
      this.warn(`child "${dshId}" crash repair failed; contained`, error)
    } finally {
      await data?.close().catch(() => {})
    }
  }

  // ------------------------------------------------------------------
  // Teardown — leaf-first
  // ------------------------------------------------------------------

  /** Close child data/sessions leaf-first, BEFORE the parent tears down. */
  async dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposePromise = (async () => {
      this.disposed = true
      this.markAllDisconnected()
      // Depth-first ordering: deeper entries close before their parents.
      const depthOf = (entry: ChildState): number => {
        let depth = 0
        let cursor = entry.parentExternalId
        while (cursor !== undefined) {
          depth += 1
          cursor = this.children.get(cursor)?.parentExternalId
        }
        return depth
      }
      const ordered = [...this.children.values()].sort((a, b) => depthOf(b) - depthOf(a))
      for (const entry of ordered) {
        await entry.chain.catch(() => {})
        if (entry.turnOpen) this.closeTurn(entry, { kind: 'interrupted' })
        entry.writer?.close()
        try {
          entry.detachStore?.()
        } catch (error: unknown) {
          this.warn(`child "${entry.externalId}" store detach failed`, error)
        }
        await entry.data?.close().catch((error: unknown) => {
          this.warn(`child "${entry.externalId}" data close failed`, error)
        })
      }
    })()
    return this.disposePromise
  }
}
