/**
 * Integration tests: the real `createAcpRuntime` driving the SDK fixture
 * agent process through `createRuntimeService` — create, prompt streaming,
 * tool calls, permissions, config, cancel and content capabilities.
 */

import { describe, expect, it } from 'vitest'
import type { InputContent, PermissionRequestId } from '@dsh-ear/contracts'
import { collectEvents, eventTypes, makeAcpFixture, waitFor } from '../support.ts'

const CWD = '/tmp/ear-acp-it'

async function createAndSubmit(
  fixture: ReturnType<typeof makeAcpFixture>,
  content: readonly InputContent[] = [{ type: 'text', text: 'hello' }],
) {
  const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
  const events = collectEvents(session)
  const receipt = await session.submit(content)
  await session.whenIdle()
  return { session, events, receipt }
}

describe('create + prompt', () => {
  it('creates a session, streams agent chunks and completes the turn', async () => {
    const fixture = makeAcpFixture({ scenario: 'stream' })
    const { session, events } = await createAndSubmit(fixture)

    expect(session.snapshot().state).toBe('idle')
    const types = eventTypes(events)
    expect(types).toContain('message.delta')
    expect(types).toContain('turn.ended')
    const deltas = events.map((envelope) => envelope.event).filter((event) => event.type === 'message.delta')
    expect(deltas.length).toBeGreaterThanOrEqual(2)
    expect(deltas.every((event) => event.type === 'message.delta' && event.role === 'assistant')).toBe(true)
    const ended = events.find((envelope) => envelope.event.type === 'turn.ended')
    expect(ended?.event).toMatchObject({ type: 'turn.ended', outcome: { kind: 'completed' } })

    // Zero injection: session/new went out with an empty mcpServers array.
    const newRequest = fixture.wire.find(
      (entry) =>
        entry.direction === 'out' &&
        typeof entry.message === 'object' &&
        entry.message !== null &&
        (entry.message as { method?: string }).method === 'session/new',
    )
    expect(newRequest).toBeDefined()
    expect((newRequest!.message as { params: { mcpServers: unknown } }).params.mcpServers).toEqual([])

    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('buffers session/update notifications emitted before the session/new response', async () => {
    const fixture = makeAcpFixture({ scenario: 'early-update' })
    const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    // The agent sent session/update while session/new was still in flight;
    // the connection buffers it instead of dropping it. (Events flushed at
    // registration precede any subscriber, so assert on the wire order and
    // the absence of the drop warning; delivery is covered by the resume
    // test in resume.spec.ts.)
    // 'in' = agent→client: the session/update notification must precede the
    // session/new response (which carries result.sessionId).
    const updateIndex = fixture.wire.findIndex(
      (entry) =>
        entry.direction === 'in' && (entry.message as { method?: string }).method === 'session/update',
    )
    const responseIndex = fixture.wire.findIndex(
      (entry) =>
        entry.direction === 'in' &&
        (entry.message as { result?: { sessionId?: unknown } }).result?.sessionId !== undefined,
    )
    expect(updateIndex).toBeGreaterThanOrEqual(0)
    expect(responseIndex).toBeGreaterThan(updateIndex)
    expect(fixture.host.logger.entries.some((entry) => entry.message.includes('unknown session'))).toBe(false)
    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('a silent turn emits no fabricated events', async () => {
    const fixture = makeAcpFixture({ scenario: 'silent' })
    const { events } = await createAndSubmit(fixture)
    const types = new Set(eventTypes(events))
    for (const type of types) {
      expect(['session.state', 'turn.started', 'turn.ended']).toContain(type)
    }
    expect(types.has('turn.started')).toBe(true)
    expect(types.has('turn.ended')).toBe(true)
    await fixture.service.dispose()
  }, 20_000)

  it('projects tool_call updates into merged tool.observed events', async () => {
    const fixture = makeAcpFixture({ scenario: 'tool' })
    const { events } = await createAndSubmit(fixture)
    const observed = events
      .map((envelope) => envelope.event)
      .filter((event) => event.type === 'tool.observed')
    expect(observed.length).toBe(2)
    const last = observed[observed.length - 1]
    expect(last).toMatchObject({
      type: 'tool.observed',
      call: {
        id: 'tc-1',
        title: 'Read file',
        kind: 'read',
        status: 'completed',
        origin: 'harness-native',
        locations: [{ path: '/tmp/x.txt', line: 3 }],
      },
    })
    await fixture.service.dispose()
  }, 20_000)

  it('sends negotiated instructions as one append-mode systemPrompt block', async () => {
    const fixture = makeAcpFixture({
      scenario: 'instructions',
      agentEnv: { FIXTURE_INSTRUCTIONS: 'stay terse' },
    })
    const session = await fixture.service.createSession({
      agentId: fixture.agent.id,
      cwd: CWD,
      instructions: { version: 'v1', text: 'stay terse' },
    })
    // The fixture itself rejects anything but the exact append-mode payload;
    // assert the wire shape too.
    const newRequest = fixture.wire.find(
      (entry) => entry.direction === 'out' && (entry.message as { method?: string }).method === 'session/new',
    )
    expect((newRequest!.message as { params: { systemPrompt?: unknown } }).params.systemPrompt).toEqual({
      mode: 'append',
      content: [{ type: 'text', text: 'stay terse' }],
    })
    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('advertised input kinds are enforced; unadvertised kinds are refused', async () => {
    const fixture = makeAcpFixture({ scenario: 'basic' })
    const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    // Fixture advertises image but not audio.
    await expect(
      session.submit([{ type: 'audio', mimeType: 'audio/wav', data: 'UklH' }]),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    const receipt = await session.submit([{ type: 'image', mimeType: 'image/png', data: 'aGk=' }])
    expect(receipt.disposition).toBe('started')
    await session.whenIdle()
    await session.close()
    await fixture.service.dispose()
  }, 20_000)
})

describe('permissions', () => {
  it('round-trips a permission request through respondToPermission', async () => {
    const fixture = makeAcpFixture({ scenario: 'permission' })
    const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    const events = collectEvents(session)
    void session.submit([{ type: 'text', text: 'do it' }])

    await waitFor(() => events.some((envelope) => envelope.event.type === 'permission.requested'))
    const requested = events.find((envelope) => envelope.event.type === 'permission.requested')
    expect(requested?.event).toMatchObject({
      type: 'permission.requested',
      request: {
        options: [
          { optionId: 'allow', kind: 'allow-once' },
          { optionId: 'deny', kind: 'reject-once' },
        ],
      },
    })
    const requestId = (requested!.event as { request: { id: PermissionRequestId } }).request.id
    session.respondToPermission(requestId, { kind: 'selected', optionId: 'allow' })
    await session.whenIdle()

    const resolved = events.find((envelope) => envelope.event.type === 'permission.resolved')
    expect(resolved?.event).toMatchObject({
      type: 'permission.resolved',
      outcome: { kind: 'selected', optionId: 'allow' },
    })
    const texts = events
      .map((envelope) => envelope.event)
      .filter((event) => event.type === 'message.delta')
      .map((event) => (event.type === 'message.delta' ? event.content : undefined))
    expect(JSON.stringify(texts)).toContain('allowed')
    await session.close()
    await fixture.service.dispose()
  }, 20_000)
})

describe('cancel', () => {
  it('cancel aborts the turn and the agent answers cancelled', async () => {
    const fixture = makeAcpFixture({ scenario: 'cancel-honor' })
    const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    const events = collectEvents(session)
    void session.submit([{ type: 'text', text: 'long work' }])
    await waitFor(() => events.some((envelope) => envelope.event.type === 'turn.started'))
    await session.cancel()
    await session.whenIdle()
    const ended = events.find((envelope) => envelope.event.type === 'turn.ended')
    expect(ended?.event).toMatchObject({ outcome: { kind: 'cancelled' } })
    // The cancel notification went out on the wire.
    expect(
      fixture.wire.some(
        (entry) =>
          entry.direction === 'out' && (entry.message as { method?: string }).method === 'session/cancel',
      ),
    ).toBe(true)
    await session.close()
    await fixture.service.dispose()
  }, 20_000)
})

describe('configuration', () => {
  it('exposes configOptions and setConfigOption updates them', async () => {
    const fixture = makeAcpFixture({ scenario: 'config' })
    const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    const events = collectEvents(session)
    const options = session.configOptions()
    expect(options.map((option) => option.id)).toEqual(['model', 'verbose'])

    const updated = await session.setConfigOption('model', 'smart')
    expect(updated.find((option) => option.id === 'model')?.currentValue).toBe('smart')
    await waitFor(() => events.some((envelope) => envelope.event.type === 'config.updated'))
    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('maps legacy modes onto the synthetic acp.mode option via set_mode', async () => {
    const fixture = makeAcpFixture({ scenario: 'modes' })
    const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    const options = session.configOptions()
    const mode = options.find((option) => option.id === 'acp.mode')
    expect(mode).toMatchObject({ currentValue: 'default' })
    expect(mode?.values.map((value) => value.value)).toEqual(['default', 'plan'])

    const updated = await session.setConfigOption('acp.mode', 'plan')
    expect(updated.find((option) => option.id === 'acp.mode')?.currentValue).toBe('plan')
    // set_mode went out on the wire, not set_config_option.
    expect(
      fixture.wire.some(
        (entry) =>
          entry.direction === 'out' && (entry.message as { method?: string }).method === 'session/set_mode',
      ),
    ).toBe(true)
    await session.close()
    await fixture.service.dispose()
  }, 20_000)

  it('refuses setConfigOption on sessions without configuration', async () => {
    const fixture = makeAcpFixture({ scenario: 'basic' })
    const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    await expect(session.setConfigOption('anything', 'x')).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    })
    await session.close()
    await fixture.service.dispose()
  }, 20_000)
})

describe('probe', () => {
  it('probes the fixture agent without creating a session', async () => {
    const fixture = makeAcpFixture({ scenario: 'basic' })
    const probe = await fixture.service.probeAgent(fixture.agent.id)
    expect(probe.reachable).toBe(true)
    expect(probe.auth).toBe('unknown')
    expect(probe.agentInfo?.name).toBe('fixture-agent')
    expect(probe.protocolVersion).toBe(1)
    expect(probe.problems.length).toBeGreaterThan(0)
    await fixture.service.dispose()
  }, 20_000)
})

describe('spawn failures', () => {
  it('an unspawnable command fails createSession with RUNTIME_START_FAILED', async () => {
    const fixture = makeAcpFixture({
      agentPatch: {
        launch: { command: '/nonexistent/ear-definitely-missing', args: [] },
      },
    })
    await expect(
      fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD }),
    ).rejects.toMatchObject({ code: 'RUNTIME_START_FAILED' })
    const probe = await fixture.service.probeAgent(fixture.agent.id)
    expect(probe.reachable).toBe(false)
    expect(probe.problems.join(' ')).toContain('RUNTIME_START_FAILED')
    await fixture.service.dispose()
  }, 20_000)
})
