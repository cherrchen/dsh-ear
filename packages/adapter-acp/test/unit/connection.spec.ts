/**
 * Unit tests for `AcpConnection` internals that the session-level specs
 * cannot reach through their mocked host: notification failure containment,
 * close-failure reporting, child-owner claiming/release, permission routing
 * for unknown and child-owned sessions, and flavor error mapping.
 */

import { describe, expect, it } from 'vitest'
import type { AgentCapabilities } from '@dsh-ear/contracts'
import { AcpConnection } from '../../src/session/connection.ts'

function harness(options: { notifyFails?: boolean; flavor?: never } = {}) {
  const warnings: { message: string; details?: unknown }[] = []
  const requests: { method: string; params: unknown }[] = []
  const connection = new AcpConnection({
    conn: {
      agent: {
        request: async (method: string, params: unknown) => {
          requests.push({ method, params })
          throw new Error('transport gone')
        },
        notify: async () => {
          if (options.notifyFails === true) throw new Error('stream closed')
        },
      },
    } as never,
    proc: {
      exited: new Promise(() => {}),
      stderrTail: () => '',
    } as never,
    host: {
      clock: { now: () => 0 },
      ids: { mint: (prefix: string) => `${prefix}-1` },
      logger: {
        warn: (message: string, details?: unknown) => warnings.push({ message, details }),
        info: () => {},
        error: () => {},
        debug: () => {},
      },
    } as never,
    flavor: options.flavor,
    capabilities: { session: {} } as unknown as AgentCapabilities,
    resumeStrategy: 'none',
    authMethods: [],
    shutdownGraceMs: 0,
  })
  return { connection, warnings, requests }
}

/** Minimal AcpSession stand-in satisfying the permission-request mapping. */
function fakeOwner(answer: (request: { childSessionId?: string }) => unknown) {
  return {
    projection: {
      turnId: undefined,
      toolCalls: {
        applyUpdate: (update: { title?: string }) => ({
          id: 'tc-1',
          title: update.title ?? 'tool',
          kind: 'execute',
          status: 'pending',
          origin: 'harness-native',
          content: [],
          locations: [],
        }),
      },
    },
    children: { get: () => undefined },
    requestPermission: async (request: { childSessionId?: string }) => answer(request),
  }
}

describe('AcpConnection containment and routing internals', () => {
  it('a failed outbound notification is contained as a warning', async () => {
    const { connection, warnings } = harness({ notifyFails: true })
    await connection.notify('session/cancel', { sessionId: 'c1' })
    expect(warnings.some((entry) => entry.message === 'acp notification failed')).toBe(true)
  })

  it('reportCloseFailure warns with the failure payload', () => {
    const { connection, warnings } = harness()
    const failure = { code: 'INTERNAL', message: 'close exploded' } as never
    connection.reportCloseFailure(failure)
    expect(warnings).toEqual([{ message: 'acp session/close failed', details: { failure } }])
  })

  it('claimChildSession refuses foreign re-claims and release drops only the owner entries', () => {
    const { connection } = harness()
    const ownerA = {}
    const ownerB = {}
    expect(connection.claimChildSession('c1', ownerA)).toBe(true)
    // Same owner re-claiming is fine; a different owner is refused.
    expect(connection.claimChildSession('c1', ownerA)).toBe(true)
    expect(connection.claimChildSession('c1', ownerB)).toBe(false)
    connection.releaseChildSessions(ownerB)
    expect(connection.claimChildSession('c1', ownerB)).toBe(false)
    connection.releaseChildSessions(ownerA)
    expect(connection.claimChildSession('c1', ownerB)).toBe(true)
  })

  it('a permission request for an unknown session is cancelled with a warning', async () => {
    const { connection, warnings } = harness()
    const response = await connection.handlePermissionRequest(
      { sessionId: 'ghost', toolCall: { toolCallId: 't', title: 'x' }, options: [] } as never,
      new AbortController().signal,
    )
    expect(response).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(warnings.some((entry) => entry.message.includes('unknown session'))).toBe(true)
  })

  it('a permission request carrying a child id routes to the owning session attributed', async () => {
    const { connection } = harness()
    const seen: { childSessionId?: string }[] = []
    const owner = fakeOwner((request) => {
      seen.push(request)
      return { kind: 'selected', optionId: 'allow-1' }
    })
    connection.claimChildSession('c1', owner)
    const response = await connection.handlePermissionRequest(
      {
        sessionId: 'c1',
        toolCall: { toolCallId: 't', title: 'Run it' },
        options: [{ optionId: 'allow-1', kind: 'allow_once', name: 'Allow' }],
      } as never,
      new AbortController().signal,
    )
    expect(response).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-1' } })
    expect(seen[0]?.childSessionId).toBe('c1')
  })

  it('a non-selected permission outcome maps back to cancelled', async () => {
    const { connection } = harness()
    const owner = fakeOwner(() => ({ kind: 'cancelled' }))
    connection.claimChildSession('c2', owner)
    const response = await connection.handlePermissionRequest(
      {
        sessionId: 'c2',
        toolCall: { toolCallId: 't', title: 'x' },
        options: [],
      } as never,
      new AbortController().signal,
    )
    expect(response).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('flavor-mapped request errors carry the mapped code, message and details', async () => {
    const flavor = {
      mapError: () => ({ code: 'AUTH_REQUIRED', message: 'log in first', details: { hint: 'auth' } }),
    } as never
    const { connection } = harness({ flavor })
    await expect(connection.request('session/prompt', {}, 'prompt')).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      message: 'log in first',
    })
  })

  it('unmapped transport errors classify through the generic error path', async () => {
    const { connection } = harness()
    await expect(connection.request('session/prompt', {}, 'prompt')).rejects.toThrow(/transport gone/)
  })
})
