/**
 * `AcpSession` unit tests: the live-session capability refinement that only
 * real `usage.reported` updates may trigger — replayed history on the load
 * path is not evidence.
 */

import { describe, expect, it } from 'vitest'
import type { RuntimeEvent } from '@dsh-ear/contracts'
import { AcpSession } from '../../src/session/acp-session.ts'
import { mapAgentCapabilities } from '../../src/protocol/capabilities.ts'

function harness() {
  const events: { event: RuntimeEvent; replay?: true }[] = []
  const session = new AcpSession({
    host: {
      request: async <T>() => {
        throw new Error('unused') as unknown as T
      },
      notify: async () => {},
      isClosed: false,
    },
    sessionId: 's-1',
    sink: {
      emit: (event: RuntimeEvent, options?: { replay?: true }) =>
        events.push({ event, replay: options?.replay }),
      requestPermission: async () => ({ kind: 'cancelled' as const }),
    },
    capabilities: mapAgentCapabilities(undefined),
    configOptions: [],
    closeSupported: false,
  })
  return { session, events }
}

const USAGE_UPDATE = {
  sessionUpdate: 'usage_update',
  used: 1200,
  size: 200000,
  cost: { amount: 0.01, currency: 'USD' },
} as const

describe('AcpSession usage capability refinement', () => {
  it('claims usageReporting only after a live usage.reported', () => {
    const { session, events } = harness()
    expect(session.capabilities.usageReporting?.supported).toBe(false)
    session.emitUpdate(USAGE_UPDATE)
    expect(events).toHaveLength(1)
    expect(events[0]?.event.type).toBe('usage.reported')
    expect(session.capabilities.usageReporting?.supported).toBe(true)
  })

  it('does not claim usageReporting from replayed history', () => {
    const { session } = harness()
    session.setReplaying(true)
    session.emitUpdate(USAGE_UPDATE)
    expect(session.capabilities.usageReporting?.supported).toBe(false)
  })
})
