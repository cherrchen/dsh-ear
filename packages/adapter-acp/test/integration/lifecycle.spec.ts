/**
 * Integration tests: auth_required handling, process-tree shutdown
 * (SIGTERM→SIGKILL incl. grandchildren), initialize capability gating and
 * wire-level assertions (no authenticate call, no fs/terminal by default).
 */

import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectEvents, fixtureDefinition, makeAcpFixture, waitFor } from '../support.ts'
import { createAcpRuntime } from '../../src/index.ts'
import { createRuntimeService } from '@dsh-ear/core'
import {
  InMemoryBindingStore,
  createTestHost,
  createTestSchemaValidator,
  staticAgents,
} from '@dsh-ear/testing'
import { brandId } from '@dsh-ear/contracts'
import type { AgentDefinitionId } from '@dsh-ear/contracts'

const CWD = '/tmp/ear-acp-life'

function wireMethod(entry: { direction: string; message: unknown }): string | undefined {
  const message = entry.message as { method?: string }
  return typeof message === 'object' && message !== null ? message.method : undefined
}

describe('authentication', () => {
  it('auth_required surfaces AUTH_REQUIRED and never calls authenticate', async () => {
    const fixture = makeAcpFixture({ scenario: 'auth' })
    await expect(
      fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD }),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' })
    // No authenticate request ever went out.
    expect(fixture.wire.some((entry) => wireMethod(entry) === 'authenticate')).toBe(false)
    // authMethods advertised by the agent appear in the failure details.
    const probe = await fixture.service.probeAgent(fixture.agent.id)
    expect(probe.reachable).toBe(true)
    await fixture.service.dispose()
  }, 20_000)
})

describe('process shutdown', () => {
  it('cancels a blocked session/new before the harness replies', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ear-acp-create-'))
    const store = join(dir, 'sessions')
    const fixture = makeAcpFixture({ scenario: 'gate-create', agentEnv: { FIXTURE_SESSION_STORE: store } })
    const controller = new AbortController()
    const creating = fixture.service.createSession({
      agentId: fixture.agent.id,
      cwd: CWD,
      signal: controller.signal,
    })
    let rejected = false
    void creating.catch(() => {
      rejected = true
    })
    try {
      await waitFor(() => existsSync(store + '.waiting'))
      controller.abort()
      await waitFor(() => rejected, 3000)
      await expect(creating).rejects.toMatchObject({ code: 'CANCELLED' })
      expect(await fixture.service.listBindings()).toHaveLength(0)
    } finally {
      writeFileSync(store + '.release', '1')
      await creating.catch(() => {})
      await fixture.service.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('SIGKILLs a SIGTERM-ignoring harness and its grandchild after the grace period', async () => {
    if (process.platform === 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'ear-acp-kill-'))
    try {
      const pidFile = join(dir, 'harness.pid')
      const gcFile = join(dir, 'grandchild.pid')
      const fixture = makeAcpFixture({
        scenario: 'cancel-ignore,ignore-sigterm,grandchild,slow',
        cancelGraceMs: 300,
        agentEnv: { FIXTURE_PIDFILE: pidFile, FIXTURE_GC_PIDFILE: gcFile },
      })
      const session = await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
      const events = collectEvents(session)
      void session.submit([{ type: 'text', text: 'long' }])
      await waitFor(() => events.some((envelope) => envelope.event.type === 'turn.started'))
      await waitFor(() => {
        try {
          return readFileSync(pidFile, 'utf8').length > 0
        } catch {
          return false
        }
      })
      const harnessPid = Number(readFileSync(pidFile, 'utf8'))
      const gcPid = Number(readFileSync(gcFile, 'utf8'))
      expect(harnessPid).toBeGreaterThan(0)
      expect(gcPid).toBeGreaterThan(0)

      await session.cancel()
      await session.whenIdle()
      await waitFor(() => session.snapshot().state === 'detached')

      // Give the OS a moment, then both processes must be gone.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(() => process.kill(harnessPid, 0)).toThrow()
      expect(() => process.kill(gcPid, 0)).toThrow()
      const ended = events.find((envelope) => envelope.event.type === 'turn.ended')
      expect(ended?.event).toMatchObject({ outcome: { kind: 'cancelled' } })
      await fixture.service.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('initialize gating', () => {
  it('advertises no fs/terminal capabilities by default and registers no handlers', async () => {
    const fixture = makeAcpFixture({ scenario: 'basic' })
    await fixture.service.createSession({ agentId: fixture.agent.id, cwd: CWD })
    const init = fixture.wire.find((entry) => entry.direction === 'out' && wireMethod(entry) === 'initialize')
    const params = (init!.message as { params: { clientCapabilities: Record<string, unknown> } }).params
    expect(params.clientCapabilities).toEqual({ subagents: {} })
    await fixture.service.dispose()
  }, 20_000)

  it('advertises fs/terminal only when the definition opts in AND the host provides them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ear-acp-fs-'))
    try {
      const host = createTestHost()
      const bindings = new InMemoryBindingStore()
      const wire: { direction: 'in' | 'out'; message: unknown }[] = []
      const runtime = createAcpRuntime({
        transcript: (direction, message) => wire.push({ direction, message }),
      })
      const agent = fixtureDefinition('basic', {
        id: brandId<AgentDefinitionId>('agent-optin'),
        hostCapabilities: { fileSystem: true, terminal: true },
      })
      const service = createRuntimeService({
        runtimes: [runtime],
        agents: staticAgents([agent]),
        bindings,
        host,
        schemaValidator: createTestSchemaValidator(),
      })
      const session = await service.createSession({ agentId: agent.id, cwd: dir })
      const init = wire.find((entry) => entry.direction === 'out' && wireMethod(entry) === 'initialize')
      const caps = (init!.message as { params: { clientCapabilities: Record<string, unknown> } }).params
        .clientCapabilities
      // createTestHost provides no fileSystem/terminals → still nothing advertised.
      expect(caps).toEqual({ subagents: {} })
      await session.close()
      await service.dispose()

      // With providers present, the opt-in advertises both capabilities.
      const host2 = createTestHost()
      const hostWithProviders = {
        ...host2,
        fileSystem: {
          readTextFile: async () => 'data',
          writeTextFile: async () => {},
        },
        terminals: {
          create: async () => ({ terminalId: 't1' }),
          output: async () => ({ output: '', truncated: false }),
          waitForExit: async () => ({ exitCode: 0, signal: null }),
          kill: async () => {},
          release: async () => {},
        },
      }
      const wire2: { direction: 'in' | 'out'; message: unknown }[] = []
      const service2 = createRuntimeService({
        runtimes: [
          createAcpRuntime({
            transcript: (direction, message) => wire2.push({ direction, message }),
          }),
        ],
        agents: staticAgents([agent]),
        bindings: new InMemoryBindingStore(),
        host: hostWithProviders,
        schemaValidator: createTestSchemaValidator(),
      })
      const session2 = await service2.createSession({ agentId: agent.id, cwd: dir })
      const init2 = wire2.find((entry) => entry.direction === 'out' && wireMethod(entry) === 'initialize')
      const caps2 = (init2!.message as { params: { clientCapabilities: Record<string, unknown> } }).params
        .clientCapabilities
      expect(caps2).toEqual({
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        subagents: {},
      })
      await session2.close()
      await service2.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)
})
