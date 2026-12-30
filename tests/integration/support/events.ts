/**
 * Shared session-event readers for the real-host integration lane. A live
 * (announced) session is read from its in-memory `Session.snapshotEvents()` —
 * always current, no persistence flush lag. A cold/unannounced session falls
 * back to paging the Remote `session.events` surface, which reads the
 * persisted log.
 */

import { service } from './host.ts'

export interface WireEvent {
  readonly seq: number
  readonly type: string
  readonly data: unknown
  readonly ignorable?: true
}

export interface SessionStateLike {
  readonly running: boolean
  readonly active: boolean
  readonly queue: readonly { readonly id: string; readonly rpcId?: string }[] | null
}

export async function readAllEvents(
  ctx: unknown,
  sc: any,
  sessionId: string,
  parentSessionId?: string,
): Promise<WireEvent[]> {
  const live = service<any>(ctx, 'sessions').get(sessionId) as
    | {
        snapshotEvents(): readonly { seq: number; type: string; data: unknown }[]
      }
    | undefined
  if (live !== undefined) {
    return live.snapshotEvents().map((event) => ({ seq: event.seq, type: event.type, data: event.data }))
  }
  // Cold subagent-origin sessions refuse the plain session address (upstream
  // validateAddress); the durable parent address is required. `unknown` mode
  // skips the mode match — the test reads facts, it does not classify.
  const address =
    parentSessionId === undefined
      ? { kind: 'session', sessionId }
      : { kind: 'subagent', parentSessionId, childSessionId: sessionId, mode: 'unknown' }
  const bySeq = new Map<number, WireEvent>()
  let beforeSeq: number | undefined
  for (let page = 0; page < 50; page += 1) {
    const request: Record<string, unknown> = {
      address,
      maxMessages: 500,
    }
    if (beforeSeq !== undefined) request.beforeSeq = beforeSeq
    const result = await sc.events(request, AbortSignal.timeout(60_000))
    const records = (result.records ?? []) as { type?: string; event?: WireEvent }[]
    let added = 0
    let minSeq = Number.POSITIVE_INFINITY
    for (const record of records) {
      const event = record.event
      if (event === undefined || bySeq.has(event.seq)) continue
      bySeq.set(event.seq, event)
      added += 1
      minSeq = Math.min(minSeq, event.seq)
    }
    if (result.hasMore !== true || added === 0) break
    beforeSeq = Number.isFinite(minSeq) ? minSeq : undefined
    if (beforeSeq === undefined) break
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

export function ofType(events: readonly WireEvent[], type: string): WireEvent[] {
  return events.filter((event) => event.type === type)
}

/** `reason.kind` of the latest `turn/end`, or `undefined` when absent. */
export function lastTurnEndKind(events: readonly WireEvent[]): string | undefined {
  const last = ofType(events, 'turn/end').at(-1)
  const reason = (last?.data as { reason?: { kind?: string } } | undefined)?.reason
  return reason?.kind
}

export function pluginRecords(events: readonly WireEvent[], kind: string): WireEvent[] {
  return ofType(events, `plugin:dsh-ear/${kind}`)
}

/** Every `plugin:…/output` record's inner runtime event type. */
export function outputEventTypes(events: readonly WireEvent[]): string[] {
  return pluginRecords(events, 'output').map(
    (record) => (record.data as { event?: { type?: string } }).event?.type ?? '',
  )
}

/** Concatenated text of every output record — for substring assertions. */
export function outputText(events: readonly WireEvent[]): string {
  return JSON.stringify(pluginRecords(events, 'output').map((record) => record.data))
}
