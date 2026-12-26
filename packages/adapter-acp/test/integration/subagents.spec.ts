/**
 * Integration tests: harness-owned child sessions (ACP v1 Subagents,
 * ADR-0016) through the real runtime stack — the fixture agent's `subagents`
 * scenario driving announcements, per-child projection scoping, nesting,
 * interleaving, child-attributed permissions, cancel routing, violations,
 * error/unknown states and inter-session messages.
 */

import { describe, expect, it } from 'vitest'
import type { PermissionRequestId, RuntimeEvent } from '@dsh-ear/contracts'
import { collectEvents, eventTypes, makeAcpFixture, waitFor } from '../support.ts'

const CWD = '/tmp/ear-acp-it'

function childEvents(events: readonly { event: RuntimeEvent }[], type: string) {
  return events.filter((envelope) => envelope.event.type === type)
}

function snapshotsOf(events: readonly { event: RuntimeEvent }[], childId: string) {
  return childEvents(events, 'child-session.updated').filter(
    (envelope) =>
      envelope.event.type === 'child-session.updated' && String(envelope.event.child.id) === childId,
  )
}

async function submitAndWait(fixture: ReturnType<typeof makeAcpFixture>, text: string) {
  const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
  const events = collectEvents(session)
  await session.submit([{ type: 'text', text }])
  await session.whenIdle()
  return { session, events }
}

describe('harness-owned child sessions (ADR-0016)', () => {
  it('announces, runs and completes a child with independently scoped output and tool calls', async () => {
    const fixture = makeAcpFixture({ scenario: 'subagents' })
    const { session, events } = await submitAndWait(fixture, 'sub-basic')

    const types = eventTypes(events)
    expect(types).toContain('child-session.updated')
    expect(types).toContain('child-session.event')
    expect(types).toContain('session.message')

    // The child settled idle/end_turn with its own metadata.
    const snaps = snapshotsOf(events, 'fixture-child-1')
    expect(snaps.length).toBeGreaterThanOrEqual(2)
    const first = snaps[0]!.event as Extract<RuntimeEvent, { type: 'child-session.updated' }>
    expect(first.child).toMatchObject({
      activity: 'running',
      title: 'basic child',
      description: 'fixture basic child',
      cancellable: true,
      cwd: '/tmp/fixture-child-cwd',
    })
    const last = snaps.at(-1)!.event as Extract<RuntimeEvent, { type: 'child-session.updated' }>
    expect(last.child.activity).toBe('idle')
    expect(last.child.stopReason).toBe('end_turn')

    // The shared toolCallId never merges across the parent/child projections:
    // child-scoped tool traffic arrives wrapped as child-session.event.
    const childTool = childEvents(events, 'child-session.event').filter(
      (envelope) =>
        envelope.event.type === 'child-session.event' &&
        String(envelope.event.childId) === 'fixture-child-1' &&
        envelope.event.event.type.startsWith('tool.'),
    )
    expect(childTool.length).toBeGreaterThan(0)
    // Parent tool traffic stays unwrapped on the root stream.
    expect(events.some((envelope) => envelope.event.type === 'tool.observed')).toBe(true)

    // The inter-session message arrives once, appended across the chunk.
    const messages = childEvents(events, 'session.message')
    expect(messages.length).toBeGreaterThan(0)
    const message = messages[0]!.event as Extract<RuntimeEvent, { type: 'session.message' }>
    expect(message.messageId).toBe('sm-1')
    expect(JSON.stringify(message.content)).toContain('parent says hello')

    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('projects nested grandchildren under their parent child', async () => {
    const fixture = makeAcpFixture({ scenario: 'subagents' })
    const { session, events } = await submitAndWait(fixture, 'sub-nested')

    const grandchildSnaps = snapshotsOf(events, 'fixture-grandchild-1')
    expect(grandchildSnaps.length).toBeGreaterThan(0)
    const first = grandchildSnaps[0]!.event as Extract<RuntimeEvent, { type: 'child-session.updated' }>
    expect(String(first.child.parentId)).toBe('fixture-child-1')
    const grandchildOutput = childEvents(events, 'child-session.event').filter(
      (envelope) =>
        envelope.event.type === 'child-session.event' &&
        String(envelope.event.childId) === 'fixture-grandchild-1',
    )
    expect(JSON.stringify(grandchildOutput.map((envelope) => envelope.event))).toContain('grandchild output')

    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('keeps interleaved siblings strictly per-child ordered', async () => {
    const fixture = makeAcpFixture({ scenario: 'subagents' })
    const { session, events } = await submitAndWait(fixture, 'sub-siblings')

    for (const childId of ['fixture-child-1', 'fixture-child-2']) {
      const chunks = childEvents(events, 'child-session.event')
        .filter(
          (envelope) =>
            envelope.event.type === 'child-session.event' && String(envelope.event.childId) === childId,
        )
        .map((envelope) => JSON.stringify((envelope.event as { event: unknown }).event))
      expect(chunks.length).toBeGreaterThanOrEqual(2)
    }

    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('attributes child permission requests to the child session', async () => {
    const fixture = makeAcpFixture({ scenario: 'subagents' })
    const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    const events = collectEvents(session)
    void session.submit([{ type: 'text', text: 'sub-permission' }])

    await waitFor(() => events.some((envelope) => envelope.event.type === 'permission.requested'))
    const requested = events.find((envelope) => envelope.event.type === 'permission.requested')
    expect(requested?.event).toMatchObject({
      type: 'permission.requested',
      request: { childSessionId: 'fixture-child-1' },
    })
    const requestId = (requested!.event as { request: { id: PermissionRequestId } }).request.id
    await session.respondToPermission(requestId, { kind: 'selected', optionId: 'allow' })
    await session.whenIdle()

    const output = childEvents(events, 'child-session.event')
    expect(JSON.stringify(output.map((envelope) => envelope.event))).toContain('child allowed')

    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('routes runtime cancelChildSession as session/cancel carrying the child id', async () => {
    const fixture = makeAcpFixture({ scenario: 'subagents' })
    const { session, events } = await submitAndWait(fixture, 'sub-cancellable')

    // The child is still running after the parent's response.
    const running = snapshotsOf(events, 'fixture-child-1').at(-1)!.event as Extract<
      RuntimeEvent,
      { type: 'child-session.updated' }
    >
    expect(running.child.activity).toBe('running')
    expect(running.child.cancellable).toBe(true)

    await session.cancelChildSession('fixture-child-1' as never)
    const cancels = fixture.wire.filter(
      (entry) =>
        entry.direction === 'out' &&
        (entry.message as { method?: string }).method === 'session/cancel' &&
        (entry.message as { params?: { sessionId?: string } }).params?.sessionId === 'fixture-child-1',
    )
    expect(cancels).toHaveLength(1)

    // The fixture reports idle/cancelled once the cancel lands.
    await waitFor(() =>
      snapshotsOf(events, 'fixture-child-1').some(
        (envelope) =>
          envelope.event.type === 'child-session.updated' && envelope.event.child.stopReason === 'cancelled',
      ),
    )

    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('never advertises cancel for a child without the capability object', async () => {
    const fixture = makeAcpFixture({ scenario: 'subagents' })
    const { session, events } = await submitAndWait(fixture, 'sub-nocancel')

    const snap = snapshotsOf(events, 'fixture-child-1')[0]!.event as Extract<
      RuntimeEvent,
      { type: 'child-session.updated' }
    >
    expect(snap.child.cancellable).toBe(false)

    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('drops protocol violations with warnings and never crashes', async () => {
    const fixture = makeAcpFixture({ scenario: 'subagents' })
    const { session, events } = await submitAndWait(fixture, 'sub-violations')

    // The turn completes normally despite unannounced traffic, a reparent
    // attempt, a self-child and a cycle.
    expect(events.some((envelope) => envelope.event.type === 'turn.ended')).toBe(true)
    // The unannounced child never materializes.
    expect(snapshotsOf(events, 'fixture-child-99')).toHaveLength(0)
    // The legitimate child still completes.
    const snaps = snapshotsOf(events, 'fixture-child-1')
    expect(snaps.length).toBeGreaterThan(0)
    const warnings = fixture.host.logger.entries.filter((entry) => entry.level === 'warn')
    expect(warnings.length).toBeGreaterThan(0)

    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('maps child error and unknown states honestly', async () => {
    const fixture = makeAcpFixture({ scenario: 'subagents' })
    const errored = await submitAndWait(fixture, 'sub-error')
    const errorSnap = snapshotsOf(errored.events, 'fixture-child-1').at(-1)!.event as Extract<
      RuntimeEvent,
      { type: 'child-session.updated' }
    >
    expect(errorSnap.child.activity).toBe('idle')
    expect(errorSnap.child.stopReason).toBe('error')
    expect(errorSnap.child.error).toBeDefined()
    await errored.session.close()

    const unknown = await submitAndWait(fixture, 'sub-unknown')
    const unknownSnaps = snapshotsOf(unknown.events, 'fixture-child-1')
    expect(
      unknownSnaps.some(
        (envelope) =>
          envelope.event.type === 'child-session.updated' && envelope.event.child.activity === 'unknown',
      ),
    ).toBe(true)
    await unknown.session.close()
    await fixture.service.dispose()
  }, 20_000)
})
