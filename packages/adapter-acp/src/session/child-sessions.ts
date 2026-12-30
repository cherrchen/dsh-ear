/**
 * Child-session registry: per root session, tracks harness-owned child
 * sessions announced through `subagent_update` (ACP v1 Subagents, ADR-0016).
 * Enforces announce-before-use, one fixed parent, and cycle/self/root
 * rejection; applies patch semantics (omitted keeps, `null` clears,
 * capabilities/state replace whole). Owns one {@link SessionProjection} per
 * child so tool-call and message ids never mix with the parent's.
 *
 * @module @dsh-ear/adapter-acp/session/child-sessions
 */

import type { SessionUpdate, StateUpdate, SubagentUpdate } from '@agentclientprotocol/sdk'
import type { ChildSessionSnapshot, ExternalSessionId, RuntimeEvent } from '@dsh-ear/contracts'
import { brandId } from '@dsh-ear/contracts'
import { SessionProjection, projectSessionUpdate } from '../projection/session-update.ts'

/** One tracked child. */
export interface ChildEntry {
  readonly id: string
  /** External id of the parent child, or `undefined` when the root is the parent. */
  readonly parentId: string | undefined
  readonly projection: SessionProjection
  title: string | undefined
  description: string | undefined
  cancellable: boolean
  activity: 'running' | 'requires-action' | 'idle' | 'unknown' | 'unconfirmed'
  stopReason: string | undefined
  error: { message: string; code?: string } | undefined
  cwd: string | undefined
  additionalDirectories: readonly string[] | undefined
  /** Raw state string when the state discriminator is not a protocol value. */
  stateRaw: string | undefined
}

export interface RegistryHooks {
  /** Register the child for connection-level routing; return false when the id is a known root. */
  registerChild(childId: string): boolean
  warn(message: string, details: Record<string, unknown>): void
}

function asExternal(id: string): ExternalSessionId {
  return brandId<ExternalSessionId>(id)
}

function mapActivity(
  state: StateUpdate | undefined,
): Pick<ChildEntry, 'activity' | 'stopReason' | 'error' | 'stateRaw'> {
  if (state === undefined) {
    return { activity: 'unconfirmed', stopReason: undefined, error: undefined, stateRaw: undefined }
  }
  switch (state.state) {
    case 'running':
      return { activity: 'running', stopReason: undefined, error: undefined, stateRaw: undefined }
    case 'requires_action':
      return { activity: 'requires-action', stopReason: undefined, error: undefined, stateRaw: undefined }
    case 'unknown':
      return { activity: 'unknown', stopReason: undefined, error: undefined, stateRaw: undefined }
    case 'idle': {
      const raw = state as { stopReason?: string | null; error?: { message?: string; code?: number } | null }
      const error =
        raw.stopReason === 'error' && raw.error !== null && raw.error !== undefined
          ? {
              message: typeof raw.error.message === 'string' ? raw.error.message : 'child session error',
              ...(raw.error.code === undefined ? {} : { code: String(raw.error.code) }),
            }
          : undefined
      return {
        activity: 'idle',
        stopReason: raw.stopReason ?? undefined,
        error,
        stateRaw: undefined,
      }
    }
    default:
      // Unknown or `_`-prefixed implementation-specific state: never guess.
      return {
        activity: 'unknown',
        stopReason: undefined,
        error: undefined,
        stateRaw: typeof state.state === 'string' ? state.state : 'unrecognized',
      }
  }
}

/**
 * The registry for one root session. Pure bookkeeping + validation; emission
 * stays with the owning {@link AcpSession}.
 */
export class ChildSessionRegistry {
  private readonly children = new Map<string, ChildEntry>()

  constructor(
    private readonly rootSessionId: string,
    private readonly hooks: RegistryHooks,
  ) {}

  get(childId: string): ChildEntry | undefined {
    return this.children.get(childId)
  }

  get hasChildren(): boolean {
    return this.children.size > 0
  }

  /** All currently known child ids (for routing lookups). */
  ids(): readonly string[] {
    return [...this.children.keys()]
  }

  /** Drop every tracked child — teardown never leaves stale ids cancellable. */
  clear(): void {
    this.children.clear()
  }

  /** Whether `candidate` is the root, the enclosing child, or an ancestor of it. */
  private isCycleOrSelf(candidate: string, enclosingChildId: string | undefined): boolean {
    if (candidate === this.rootSessionId) return true
    let cursor: string | undefined = enclosingChildId
    while (cursor !== undefined) {
      if (cursor === candidate) return true
      cursor = this.children.get(cursor)?.parentId
    }
    return false
  }

  /**
   * Apply one `subagent_update` that arrived on `enclosingChildId` (undefined =
   * the root session). Returns the snapshot event to emit, or `undefined` when
   * the update was dropped with a warning.
   */
  applySubagentUpdate(
    update: SubagentUpdate,
    enclosingChildId: string | undefined,
    replaying: boolean,
  ): RuntimeEvent | undefined {
    const childId = update.sessionId
    const existing = this.children.get(childId)

    if (existing === undefined) {
      // Announcement of a new child.
      if (this.isCycleOrSelf(childId, enclosingChildId)) {
        this.hooks.warn('acp subagent_update rejected: self/cycle/root id', {
          childId,
          enclosing: enclosingChildId ?? this.rootSessionId,
        })
        return undefined
      }
      if (!this.hooks.registerChild(childId)) {
        this.hooks.warn('acp subagent_update rejected: child id is a known root session', { childId })
        return undefined
      }
      const entry: ChildEntry = {
        id: childId,
        parentId: enclosingChildId,
        projection: new SessionProjection(),
        title: undefined,
        description: undefined,
        cancellable: false,
        activity: 'unconfirmed',
        stopReason: undefined,
        error: undefined,
        cwd: undefined,
        additionalDirectories: undefined,
        stateRaw: undefined,
      }
      this.children.set(childId, entry)
      this.applyPatch(entry, replaying ? { ...update, capabilities: null, state: null } : update)
      return this.snapshotEvent(entry, enclosingChildId, replaying)
    }

    // Patch of a known child: the parent never moves.
    const currentParent = existing.parentId
    if (currentParent !== enclosingChildId) {
      this.hooks.warn('acp subagent_update rejected: reparenting is not allowed', {
        childId,
        from: currentParent ?? this.rootSessionId,
        to: enclosingChildId ?? this.rootSessionId,
      })
      return undefined
    }
    this.applyPatch(existing, replaying ? { ...update, capabilities: null, state: null } : update)
    return this.snapshotEvent(existing, enclosingChildId, replaying)
  }

  private applyPatch(entry: ChildEntry, update: SubagentUpdate): void {
    if (update.title !== undefined) entry.title = update.title ?? undefined
    if (update.description !== undefined) entry.description = update.description ?? undefined
    if (update.cwd !== undefined) entry.cwd = update.cwd ?? undefined
    if (update.additionalDirectories !== undefined) {
      entry.additionalDirectories = update.additionalDirectories ?? undefined
    }
    if (update.capabilities !== undefined) {
      // Replaced whole; cancel only when `cancel` is an object (even `{}`).
      entry.cancellable =
        update.capabilities !== null &&
        update.capabilities !== undefined &&
        typeof update.capabilities === 'object' &&
        update.capabilities.cancel !== null &&
        update.capabilities.cancel !== undefined &&
        typeof update.capabilities.cancel === 'object'
    }
    if (update.state !== undefined) {
      if (update.state === null) {
        // Cleared: activity unset/unconfirmed — never an idle inference.
        entry.activity = 'unconfirmed'
        entry.stopReason = undefined
        entry.error = undefined
        entry.stateRaw = undefined
      } else {
        const mapped = mapActivity(update.state)
        entry.activity = mapped.activity
        entry.stopReason = mapped.stopReason
        entry.error = mapped.error
        entry.stateRaw = mapped.stateRaw
      }
    }
  }

  private snapshotEvent(
    entry: ChildEntry,
    enclosingChildId: string | undefined,
    replaying: boolean,
  ): RuntimeEvent {
    // Replayed snapshots (pre-response history) are never live evidence:
    // activity degrades to 'unconfirmed' and cancel is never advertised.
    const unconfirmed = replaying
    const snapshot: ChildSessionSnapshot = {
      id: asExternal(entry.id),
      ...(enclosingChildId === undefined ? {} : { parentId: asExternal(enclosingChildId) }),
      ...(entry.title === undefined ? {} : { title: entry.title }),
      ...(entry.description === undefined ? {} : { description: entry.description }),
      activity: unconfirmed ? 'unconfirmed' : entry.activity,
      ...(entry.stopReason === undefined || unconfirmed ? {} : { stopReason: entry.stopReason }),
      ...(entry.error === undefined || unconfirmed ? {} : { error: entry.error }),
      cancellable: unconfirmed ? false : entry.cancellable,
      ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
      ...(entry.additionalDirectories === undefined
        ? {}
        : { additionalDirectories: entry.additionalDirectories }),
      ...(entry.stateRaw === undefined || unconfirmed ? {} : { details: { stateRaw: entry.stateRaw } }),
    }
    return { type: 'child-session.updated', child: snapshot }
  }
}

/**
 * Project one child-scoped `session/update` through the child's own
 * projection; returns wrapped events, or an empty list for update kinds that
 * must not surface for children (available commands).
 */
export function projectChildUpdate(entry: ChildEntry, update: SessionUpdate): RuntimeEvent[] {
  if (update.sessionUpdate === 'available_commands_update') return []
  const childId = asExternal(entry.id)
  return projectSessionUpdate(update, entry.projection).map((event) => ({
    type: 'child-session.event',
    childId,
    event,
  }))
}
