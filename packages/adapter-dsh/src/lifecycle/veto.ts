/**
 * The fail-closed creation veto (ADR-0004 decision 4, amended by ADR-0015
 * decision 5).
 *
 * A serial `agent/created` listener that rejects any agent which is NOT a
 * plugin-owned {@link ExternalAgent} when either:
 *   (a) its session id has a binding in the plugin store (any status) —
 *       "external session restored as native"; or
 *   (b) its session header's `parentSession` has a binding — a native
 *       child of an external session — UNLESS every one of the trusted
 *       delegation conditions holds (ADR-0015): the parent agent is live
 *       and an {@link ExternalAgent}, the parent session's delegation
 *       ledger registered this exact childId BEFORE the upstream call
 *       (the predicate owns that check), the child header's origin is
 *       `subagent`, and it is not a seeded session; or
 *   (d) its OWN log carries the `plugin:dsh-ear/child` ownership marker —
 *       a harness-owned child projection session (ADR-0016), which never
 *       publishes a native Agent; this also covers nested children whose
 *       direct parent has no binding; or
 *   (c) it is a seeded (fork/subagent) session whose inherited prefix
 *       carries one of this plugin's `plugin:` records — a native fork of
 *       an external session. Fork children get a fresh session id and no
 *       `parentSession` header (upstream only sets that for subagent
 *       lineage), so the copied prefix is the only durable evidence; the
 *       binding marker written at publication makes even a never-prompted
 *       external session detectable. A registered delegation child is not
 *       exempt here either: it is never seeded, so a seeded hit is always
 *       a fork.
 *
 * `agent/created` dispatch is serial and awaited, so throwing here rejects
 * `agents.announce`, rolls the creation transaction back in reverse, and
 * leaves the persisted log readable. The known limitation — when the plugin
 * is not loaded no listener exists — is documented upstream-seams §8.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { BindingStore } from '@dsh-ear/core'
import type { RuntimeSessionId } from '@dsh-ear/contracts'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { ExternalAgent } from '../agent/external-agent.ts'

/** Every record namespace this plugin can write into a session log. */
const EXTERNAL_RECORD_PREFIX = 'plugin:dsh-ear/'

/**
 * Whether one native child is a registered delegation of its external
 * parent session. The predicate owner (the delegation service) answers
 * from the parent's durable ledger: a `requested` ticket written BEFORE
 * the upstream start, never failed.
 */
export type DelegationAdmission = (parentSession: Session, childId: string) => boolean

/**
 * Install the veto listener on `ctx`. The returned disposer removes it
 * (owned by the installing effect).
 * @param admission - optional delegation admission predicate; absent means
 *   no native child of an external session is ever admitted.
 */
export function installCreationVeto(
  ctx: Context,
  bindings: BindingStore,
  admission?: DelegationAdmission,
): () => void {
  return ctx.on('agent/created', async ({ agent }) => {
    if (agent instanceof ExternalAgent) return
    const sessionId = agent.id
    const binding = await bindings.get(sessionId as unknown as RuntimeSessionId)
    if (binding !== undefined) {
      throw new Error(
        `refusing to publish a native agent for session "${sessionId}": ` +
          `an external-session binding exists (status "${binding.status}", ` +
          `runtime "${binding.runtimeId}"); external sessions are owned by ` +
          `@dsh-ear/adapter-dsh and must be resumed through it`,
      )
    }
    const parent = agent.session.header.parentSession
    if (parent !== undefined) {
      const parentBinding = await bindings.get(parent as unknown as RuntimeSessionId)
      if (parentBinding !== undefined && !isAdmittedDelegation(ctx, agent, parent, admission)) {
        throw new Error(
          `refusing to publish native child "${sessionId}" of external session ` +
            `"${String(parent)}": it is not a registered delegation child ` +
            `(origin, seed, live parent, and ledger ticket must all hold); ` +
            `forks and unregistered children of external sessions are not supported`,
        )
      }
    }
    if (agent.session.header.isSeeded === true) {
      const marker = firstExternalRecord(agent.session)
      if (marker !== undefined) {
        throw new Error(
          `refusing to publish native fork "${sessionId}": its inherited ` +
            `prefix carries external-session record "${marker.type}" at seq ` +
            `${marker.seq}; forks of external sessions are not supported`,
        )
      }
    }
    // Rule (d) — ADR-0016: a harness-owned child projection session never
    // publishes a native Agent. The ownership marker travels in the child's
    // own log, so this also covers nested children whose direct parent has
    // no binding (rule (b) cannot see them).
    if (hasHarnessChildMarker(agent.session)) {
      throw new Error(
        `refusing to publish a native agent for session "${sessionId}": ` +
          `its own log carries the harness-owned child marker ` +
          `"plugin:dsh-ear/child"; harness-owned child sessions are read-only ` +
          `projections owned by @dsh-ear/adapter-dsh`,
      )
    }
  })
}

/** Whether the session's own log carries the ADR-0016 ownership marker. */
function hasHarnessChildMarker(session: Session): boolean {
  try {
    for (const event of session.ownEvents()) {
      const record = pluginRecordOf(event)
      if (record?.type !== 'plugin:dsh-ear/child') continue
      const data = record.data as { kind?: unknown } | undefined
      if (data?.kind === 'marker') return true
    }
  } catch {
    // An unreadable log cannot prove ownership; the other rules still stand.
  }
  return false
}

/**
 * The trusted path of ADR-0015 decision 5: admit exactly when ALL hold —
 * the parent agent is live and a plugin-owned ExternalAgent, the child's
 * origin is `subagent`, it is not seeded, and the parent's delegation
 * ledger registered this exact child id before the upstream start.
 */
function isAdmittedDelegation(
  ctx: Context,
  agent: { readonly session: Session },
  parentId: NonNullable<Session['header']['parentSession']>,
  admission: DelegationAdmission | undefined,
): boolean {
  if (admission === undefined) return false
  const header = agent.session.header
  if (header.origin !== 'subagent') return false
  if (header.isSeeded === true) return false
  const parentAgent = ctx.agents.get(parentId)
  if (!(parentAgent instanceof ExternalAgent)) return false
  return admission(parentAgent.session, String(agent.session.id))
}

/**
 * First plugin record inside the fork-inherited prefix, if any. The scan is
 * bounded to `[0, inheritedEventCount)` — the verbatim copy of the source
 * log — so a native session's own events are never inspected. Seeded
 * creation is per-session (not a hot path), so the linear scan is cheap
 * enough; it early-exits on the first match.
 */
function firstExternalRecord(session: Session): SessionEvent | undefined {
  for (const event of session.snapshotEvents(SessionLogOffset(0), session.inheritedEventCount)) {
    if (event.type.startsWith(EXTERNAL_RECORD_PREFIX)) return event
  }
  return undefined
}
