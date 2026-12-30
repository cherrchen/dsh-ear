/**
 * Integration tests: detach/resume across connection restarts — crash
 * recovery via session/resume, session/load history replay, session-not-found
 * fail-closed, and the no-resume strategy.
 */

import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectEvents, makeAcpFixture, waitFor } from '../support.ts'

const CWD = '/tmp/ear-acp-resume'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'ear-acp-resume-'))
}

describe('crash and resume', () => {
  it('a mid-turn crash fails the turn, detaches, and resume re-attaches the same session', async () => {
    const dir = tempDir()
    try {
      const store = join(dir, 'sessions.json')
      const marker = join(dir, 'crashed')
      const fixture = makeAcpFixture({
        scenario: 'crash,resume',
        agentEnv: {
          FIXTURE_SESSION_STORE: store,
          FIXTURE_CRASH_MARKER: marker,
        },
      })
      const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
      const events = collectEvents(session)
      const binding = await fixture.service.getBinding(session.id)
      const externalId = binding?.externalSessionId
      expect(externalId).toBeDefined()

      await session.submit([{ type: 'text', text: 'work' }])
      await session.whenIdle()
      await waitFor(() => session.snapshot().state === 'detached')
      const ended = events.find((envelope) => envelope.event.type === 'turn.ended')
      expect(ended?.event).toMatchObject({
        type: 'turn.ended',
        outcome: { kind: 'failed', failure: { code: 'RUNTIME_EXITED' } },
      })

      // Next submit re-attaches via session/resume on a fresh process.
      const events2 = collectEvents(session)
      await session.submit([{ type: 'text', text: 'again' }])
      await session.whenIdle()
      const resumed = events2.find((envelope) => envelope.event.type === 'turn.ended')
      expect(resumed?.event).toMatchObject({ outcome: { kind: 'completed' } })

      // session/resume went out on the wire of the SECOND connection.
      const resumeCalls = fixture.wire.filter(
        (entry) =>
          entry.direction === 'out' && (entry.message as { method?: string }).method === 'session/resume',
      )
      expect(resumeCalls.length).toBe(1)
      expect((resumeCalls[0]!.message as { params: { sessionId: string } }).params.sessionId).toBe(externalId)

      const after = await fixture.service.getBinding(session.id)
      expect(after?.externalSessionId).toBe(externalId)
      expect(after?.status).toBe('active')
      await session.close()
      await fixture.service.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it.each(['load', 'resume'])(
    'aborts a stalled %s and can retry the same binding',
    async (strategy) => {
      const dir = tempDir()
      const store = join(dir, 'sessions.json')
      const fixture = makeAcpFixture({
        scenario: strategy + ',gate-resume',
        agentEnv: { FIXTURE_SESSION_STORE: store },
      })
      try {
        const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
        await session.detach()
        const abort = new AbortController()
        const pending = fixture.service.resumeSession(session.id, { signal: abort.signal })
        await waitFor(() => existsSync(store + '.waiting'))
        abort.abort()
        await expect(pending).rejects.toThrow()
        expect(session.snapshot()).toMatchObject({ state: 'detached', binding: { status: 'active' } })
        writeFileSync(store + '.release', '1')
        await session.attach()
        expect(session.snapshot().state).toBe('idle')
      } finally {
        await fixture.service.dispose()
        rmSync(dir, { recursive: true, force: true })
      }
    },
    15_000,
  )

  it('detach then eager resumeSession re-attaches without replay', async () => {
    const dir = tempDir()
    try {
      const fixture = makeAcpFixture({
        scenario: 'resume',
        agentEnv: { FIXTURE_SESSION_STORE: join(dir, 'sessions.json') },
      })
      const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
      await session.submit([{ type: 'text', text: 'hi' }])
      await session.whenIdle()
      await session.detach()
      expect(session.snapshot().state).toBe('detached')

      const resumed = await fixture.service.resumeSession(session.id)
      expect(resumed.id).toBe(session.id)
      expect(resumed.snapshot().state).toBe('idle')
      await resumed.submit([{ type: 'text', text: 'back' }])
      await resumed.whenIdle()
      await resumed.close()
      await fixture.service.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('pre-response updates', () => {
  it('buffers a session/update sent before session/resume responds and delivers it', async () => {
    const dir = tempDir()
    try {
      const fixture = makeAcpFixture({
        scenario: 'early-update,resume',
        agentEnv: { FIXTURE_SESSION_STORE: join(dir, 'sessions.json') },
      })
      const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
      await session.submit([{ type: 'text', text: 'hi' }])
      await session.whenIdle()
      await session.detach()

      // Lazy attach: subscribe BEFORE resume runs so the flushed update is
      // observable. The fixture emits available_commands_update while
      // session/resume is still in flight.
      const resumed = await fixture.service.resumeSession(session.id, { attach: 'lazy' })
      const events = collectEvents(resumed)
      await resumed.submit([{ type: 'text', text: 'back' }])
      await resumed.whenIdle()

      const updated = events.find((envelope) => envelope.event.type === 'commands.updated')
      expect(updated?.event).toMatchObject({
        type: 'commands.updated',
        commands: [{ name: 'early', description: 'Emitted before session/resume responds' }],
      })
      // resume-strategy updates are live, not replay.
      expect(updated?.replay).not.toBe(true)
      expect(
        fixture.host.logger.entries.some(
          (entry) => entry.level === 'warn' && entry.message.includes('unknown session'),
        ),
      ).toBe(false)
      await resumed.close()
      await fixture.service.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('load replay', () => {
  it('load strategy replays history flagged replay:true', async () => {
    const dir = tempDir()
    try {
      const fixture = makeAcpFixture({
        scenario: 'load',
        agentEnv: { FIXTURE_SESSION_STORE: join(dir, 'sessions.json') },
      })
      const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
      await session.submit([{ type: 'text', text: 'remember this' }])
      await session.whenIdle()
      await session.detach()

      // Lazy attach: subscribe BEFORE the load replay arrives.
      const resumed = await fixture.service.resumeSession(session.id, { attach: 'lazy' })
      const events = collectEvents(resumed)
      await resumed.submit([{ type: 'text', text: 'next' }])
      await resumed.whenIdle()

      const replayed = events.filter((envelope) => envelope.replay === true)
      expect(replayed.length).toBeGreaterThan(0)
      expect(replayed.some((envelope) => envelope.event.type === 'message.delta')).toBe(true)
      // session/load went out with mcpServers: [] (zero injection).
      const loadCall = fixture.wire.find(
        (entry) =>
          entry.direction === 'out' && (entry.message as { method?: string }).method === 'session/load',
      )
      expect(loadCall).toBeDefined()
      expect((loadCall!.message as { params: { mcpServers: unknown } }).params.mcpServers).toEqual([])
      await resumed.close()
      await fixture.service.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('fail-closed resume', () => {
  it('session-not-found on resume fails the session and marks the binding unrecoverable', async () => {
    const dir = tempDir()
    try {
      const fixture = makeAcpFixture({
        scenario: 'not-found',
        agentEnv: { FIXTURE_SESSION_STORE: join(dir, 'sessions.json') },
      })
      const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
      const id = session.id
      await session.detach()

      // The fixture "forgot" nothing here — not-found throws for every id.
      await expect(fixture.service.resumeSession(id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })
      const binding = await fixture.service.getBinding(id)
      expect(binding?.status).toBe('unrecoverable')
      const handle = fixture.service.getSession(id)
      expect(handle?.snapshot().state).toBe('failed')

      // Later resumes keep failing closed.
      await expect(fixture.service.resumeSession(id)).rejects.toMatchObject({
        code: 'RESUME_UNAVAILABLE',
      })
      await fixture.service.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('an agent without resume or load fails closed with RESUME_UNAVAILABLE', async () => {
    const fixture = makeAcpFixture({ scenario: 'legacy' })
    const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    const id = session.id
    await session.detach()
    await expect(fixture.service.resumeSession(id)).rejects.toMatchObject({
      code: 'RESUME_UNAVAILABLE',
    })
    const binding = await fixture.service.getBinding(id)
    expect(binding?.status).toBe('unrecoverable')
    await fixture.service.dispose()
  }, 30_000)
})
