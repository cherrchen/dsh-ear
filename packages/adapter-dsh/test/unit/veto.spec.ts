/**
 * Unit tests for `installCreationVeto`: the fail-closed `agent/created`
 * listener that refuses native publication for sessions (or forks of
 * sessions) that carry an external binding.
 */

import { describe, expect, it } from 'vitest'
import { brandId } from '@dsh-ear/contracts'
import type { RuntimeBinding, RuntimeSessionId } from '@dsh-ear/contracts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createFakeCordisContext } from '../support/fakes.ts'
import { ExternalAgent } from '../../src/agent/external-agent.ts'
import { installCreationVeto } from '../../src/lifecycle/veto.ts'

function binding(sessionId: string): RuntimeBinding {
  return {
    sessionId: brandId<RuntimeSessionId>(sessionId),
    runtimeId: brandId('acp'),
    agentDefinitionId: brandId('def-1'),
    cwd: '/work',
    resumeStrategy: 'resume',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
  } as RuntimeBinding
}

function fakeAgent(id: string, parentSession?: string) {
  return {
    id: SessionId(id),
    session: { header: parentSession === undefined ? {} : { parentSession: SessionId(parentSession) } },
  }
}

/** A seeded (fork/subagent) agent whose inherited prefix is `events`. */
function seededAgent(id: string, events: readonly { type: string; seq: number }[]) {
  return {
    id: SessionId(id),
    session: {
      header: { isSeeded: true },
      inheritedEventCount: events.length,
      snapshotEvents: () => events,
    },
  }
}

function bindingsWith(records: Record<string, RuntimeBinding>) {
  return {
    get: async (id: RuntimeSessionId) => records[String(id)],
    list: async () => Object.values(records),
    put: async () => {},
  }
}

describe('installCreationVeto', () => {
  it('refuses a native agent whose session id has a binding', async () => {
    const fake = createFakeCordisContext()
    const dispose = installCreationVeto(fake.ctx, bindingsWith({ 's-bound': binding('s-bound') }))
    const listener = fake.listeners.get('agent/created')?.[0]
    expect(listener).toBeDefined()
    await expect(listener?.({ agent: fakeAgent('s-bound') })).rejects.toThrow(
      /external-session binding exists/,
    )
    dispose()
  })

  it('refuses a native fork whose parent session has a binding', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({ 's-parent': binding('s-parent') }))
    const listener = fake.listeners.get('agent/created')?.[0]
    await expect(listener?.({ agent: fakeAgent('s-child', 's-parent') })).rejects.toThrow(
      /not a registered delegation child/,
    )
  })

  it('passes unbound agents and unbound forks', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({ 's-bound': binding('s-bound') }))
    const listener = fake.listeners.get('agent/created')?.[0]
    await expect(listener?.({ agent: fakeAgent('s-free') })).resolves.toBeUndefined()
    await expect(listener?.({ agent: fakeAgent('s-child', 's-free-parent') })).resolves.toBeUndefined()
  })

  it('passes plugin-owned ExternalAgent instances even when bound', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({ 's-bound': binding('s-bound') }))
    const listener = fake.listeners.get('agent/created')?.[0]
    const external = Object.create(ExternalAgent.prototype) as object
    Object.defineProperty(external, 'id', { value: SessionId('s-bound') })
    await expect(listener?.({ agent: external })).resolves.toBeUndefined()
  })

  it('refuses a seeded agent whose inherited prefix carries an external record', async () => {
    const fake = createFakeCordisContext()
    // The fork child's own id has NO binding — only the copied prefix
    // reveals the external source (upstream never sets parentSession on forks).
    installCreationVeto(fake.ctx, bindingsWith({}))
    const listener = fake.listeners.get('agent/created')?.[0]
    const agent = seededAgent('s-fork', [
      { type: 'turn/start', seq: 0 },
      { type: 'plugin:dsh-ear/binding', seq: 1 },
      { type: 'plugin:dsh-ear/output', seq: 2 },
    ])
    await expect(listener?.({ agent })).rejects.toThrow(/forks of external sessions are not supported/)
    await expect(listener?.({ agent })).rejects.toThrow(/plugin:dsh-ear\/binding/)
  })

  it('passes a seeded agent whose inherited prefix has no external records', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({}))
    const listener = fake.listeners.get('agent/created')?.[0]
    const agent = seededAgent('s-native-fork', [
      { type: 'turn/start', seq: 0 },
      { type: 'plugin:other-plugin/record', seq: 1 },
      { type: 'turn/end', seq: 2 },
    ])
    await expect(listener?.({ agent })).resolves.toBeUndefined()
  })

  it('does not scan the own-event region of a non-seeded session', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({}))
    const listener = fake.listeners.get('agent/created')?.[0]
    // A resumed external session is non-seeded; its own log legitimately
    // holds plugin records — the binding check above is what guards it.
    const agent = {
      id: SessionId('s-resumed'),
      session: {
        header: { isSeeded: false },
        inheritedEventCount: 0,
        snapshotEvents: () => {
          throw new Error('must not scan non-seeded sessions')
        },
      },
    }
    await expect(listener?.({ agent })).resolves.toBeUndefined()
  })

  it('the disposer removes the listener', () => {
    const fake = createFakeCordisContext()
    const dispose = installCreationVeto(fake.ctx, bindingsWith({}))
    expect(fake.listeners.get('agent/created')).toHaveLength(1)
    dispose()
    expect(fake.listeners.get('agent/created') ?? []).toHaveLength(0)
  })
})

describe('delegation admission (ADR-0015 decision 5)', () => {
  /** A live external parent registered in the fake ctx.agents registry. */
  function liveExternalParent(fake: ReturnType<typeof createFakeCordisContext>, sessionId: string) {
    const parent = Object.create(ExternalAgent.prototype) as object
    Object.defineProperty(parent, 'id', { value: SessionId(sessionId) })
    Object.defineProperty(parent, 'session', {
      value: { id: SessionId(sessionId), header: {} },
    })
    const registry = new Map([[SessionId(sessionId) as unknown as string, parent]])
    ;(fake.ctx as unknown as Record<string, unknown>).agents = {
      get: (id: unknown) => registry.get(String(id)),
    }
    return parent
  }

  /** A native subagent-shaped child with the given header facts. */
  function subagentChild(id: string, parentSession: string, headerExtra: Record<string, unknown> = {}) {
    return {
      id: SessionId(id),
      session: {
        id: SessionId(id),
        header: {
          parentSession: SessionId(parentSession),
          origin: 'subagent',
          isSeeded: false,
          ...headerExtra,
        },
      },
    }
  }

  it('admits a registered subagent child when every condition holds', async () => {
    const fake = createFakeCordisContext()
    liveExternalParent(fake, 's-parent')
    installCreationVeto(fake.ctx, bindingsWith({ 's-parent': binding('s-parent') }), () => true)
    const listener = fake.listeners.get('agent/created')?.[0]
    await expect(listener?.({ agent: subagentChild('s-child', 's-parent') })).resolves.toBeUndefined()
  })

  it('refuses when the ledger has no ticket for the child', async () => {
    const fake = createFakeCordisContext()
    liveExternalParent(fake, 's-parent')
    installCreationVeto(fake.ctx, bindingsWith({ 's-parent': binding('s-parent') }), () => false)
    const listener = fake.listeners.get('agent/created')?.[0]
    await expect(listener?.({ agent: subagentChild('s-child', 's-parent') })).rejects.toThrow(
      /not a registered delegation child/,
    )
  })

  it('refuses when no admission predicate is installed at all', async () => {
    const fake = createFakeCordisContext()
    liveExternalParent(fake, 's-parent')
    installCreationVeto(fake.ctx, bindingsWith({ 's-parent': binding('s-parent') }))
    const listener = fake.listeners.get('agent/created')?.[0]
    await expect(listener?.({ agent: subagentChild('s-child', 's-parent') })).rejects.toThrow(
      /not a registered delegation child/,
    )
  })

  it('refuses when the parent agent is not live', async () => {
    const fake = createFakeCordisContext()
    ;(fake.ctx as unknown as Record<string, unknown>).agents = { get: () => undefined }
    installCreationVeto(fake.ctx, bindingsWith({ 's-parent': binding('s-parent') }), () => true)
    const listener = fake.listeners.get('agent/created')?.[0]
    await expect(listener?.({ agent: subagentChild('s-child', 's-parent') })).rejects.toThrow(
      /not a registered delegation child/,
    )
  })

  it('refuses when the live parent is not a plugin-owned ExternalAgent', async () => {
    const fake = createFakeCordisContext()
    const registry = new Map([[String(SessionId('s-parent')), { id: SessionId('s-parent') }]])
    ;(fake.ctx as unknown as Record<string, unknown>).agents = {
      get: (id: unknown) => registry.get(String(id)),
    }
    installCreationVeto(fake.ctx, bindingsWith({ 's-parent': binding('s-parent') }), () => true)
    const listener = fake.listeners.get('agent/created')?.[0]
    await expect(listener?.({ agent: subagentChild('s-child', 's-parent') })).rejects.toThrow(
      /not a registered delegation child/,
    )
  })

  it('refuses a child whose origin is not subagent', async () => {
    const fake = createFakeCordisContext()
    liveExternalParent(fake, 's-parent')
    installCreationVeto(fake.ctx, bindingsWith({ 's-parent': binding('s-parent') }), () => true)
    const listener = fake.listeners.get('agent/created')?.[0]
    await expect(
      listener?.({ agent: subagentChild('s-child', 's-parent', { origin: 'side' }) }),
    ).rejects.toThrow(/not a registered delegation child/)
  })

  it('refuses a seeded child even with a ticket', async () => {
    const fake = createFakeCordisContext()
    liveExternalParent(fake, 's-parent')
    installCreationVeto(fake.ctx, bindingsWith({ 's-parent': binding('s-parent') }), () => true)
    const listener = fake.listeners.get('agent/created')?.[0]
    const child = subagentChild('s-child', 's-parent', { isSeeded: true })
    // Seeded without plugin records: admission must still fail on the seed fact.
    Object.assign(child.session, { inheritedEventCount: 0, snapshotEvents: () => [] })
    await expect(listener?.({ agent: child })).rejects.toThrow(/not a registered delegation child/)
  })

  it('the predicate receives the parent session and the exact child id', async () => {
    const fake = createFakeCordisContext()
    liveExternalParent(fake, 's-parent')
    const seen: { childId: string; parentId: string }[] = []
    installCreationVeto(
      fake.ctx,
      bindingsWith({ 's-parent': binding('s-parent') }),
      (parentSession, childId) => {
        seen.push({ childId, parentId: String(parentSession.id) })
        return true
      },
    )
    const listener = fake.listeners.get('agent/created')?.[0]
    await listener?.({ agent: subagentChild('s-child', 's-parent') })
    expect(seen).toEqual([{ childId: 's-child', parentId: 's-parent' }])
  })

  it('still refuses a fork of an external session (no parentSession header path)', async () => {
    const fake = createFakeCordisContext()
    liveExternalParent(fake, 's-parent')
    installCreationVeto(fake.ctx, bindingsWith({}), () => true)
    const listener = fake.listeners.get('agent/created')?.[0]
    const agent = seededAgent('s-fork', [{ type: 'plugin:dsh-ear/output', seq: 0 }])
    await expect(listener?.({ agent })).rejects.toThrow(/forks of external sessions are not supported/)
  })
})

/** An agent whose OWN log carries the given events (rule (d) scan surface). */
function agentWithOwnEvents(
  id: string,
  events: readonly { type: string; seq: number; ignorable?: boolean; data?: unknown }[],
) {
  return {
    id: SessionId(id),
    session: {
      header: {},
      ownEvents: () => events,
    },
  }
}

const CHILD_MARKER = {
  type: 'plugin:dsh-ear/child',
  seq: 3,
  ignorable: true,
  data: {
    kind: 'marker',
    source: 'harness',
    rootSessionId: 'root-session',
    externalSessionId: 'c1',
    agentDefinitionId: 'def-1',
  },
}

describe('installCreationVeto rule (d) — ADR-0016 harness-owned children', () => {
  it('refuses a non-ExternalAgent agent whose own log carries the child marker', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({}))
    const listener = fake.listeners.get('agent/created')?.[0]
    const agent = agentWithOwnEvents('harness-child-abc', [CHILD_MARKER])
    await expect(listener?.({ agent })).rejects.toThrow(/harness-owned child marker/)
    await expect(listener?.({ agent })).rejects.toThrow(/read-only/)
  })

  it('refuses a nested child whose direct parent has no binding', async () => {
    const fake = createFakeCordisContext()
    // No bindings at all: rules (a) and (b) cannot see this session — only
    // its own log proves the harness-owned projection.
    installCreationVeto(fake.ctx, bindingsWith({}))
    const listener = fake.listeners.get('agent/created')?.[0]
    const nested = agentWithOwnEvents('harness-child-nested', [
      { type: 'subagent/descriptor', seq: 0 },
      CHILD_MARKER,
    ])
    await expect(listener?.({ agent: nested })).rejects.toThrow(/harness-owned child marker/)
  })

  it('passes a session whose log has child snapshots but no marker kind', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({}))
    const listener = fake.listeners.get('agent/created')?.[0]
    const agent = agentWithOwnEvents('s-plain', [
      {
        type: 'plugin:dsh-ear/child',
        seq: 1,
        ignorable: true,
        data: { kind: 'snapshot', activity: 'running', cancellable: true },
      },
    ])
    await expect(listener?.({ agent })).resolves.toBeUndefined()
  })

  it('passes a session whose log has no plugin child records at all', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({}))
    const listener = fake.listeners.get('agent/created')?.[0]
    const agent = agentWithOwnEvents('s-plain', [
      { type: 'turn/start', seq: 0 },
      { type: 'subagent/descriptor', seq: 1 },
    ])
    await expect(listener?.({ agent })).resolves.toBeUndefined()
  })

  it('passes plugin-owned ExternalAgent instances even with the marker', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({}))
    const listener = fake.listeners.get('agent/created')?.[0]
    const external = Object.create(ExternalAgent.prototype) as object
    Object.defineProperty(external, 'id', { value: SessionId('harness-child-x') })
    await expect(listener?.({ agent: external })).resolves.toBeUndefined()
  })

  it('fails closed other rules when the log is unreadable, without crashing', async () => {
    const fake = createFakeCordisContext()
    installCreationVeto(fake.ctx, bindingsWith({}))
    const listener = fake.listeners.get('agent/created')?.[0]
    const agent = {
      id: SessionId('s-broken'),
      session: {
        header: {},
        ownEvents: () => {
          throw new Error('corrupt log')
        },
      },
    }
    // The unreadable log cannot prove ownership; the agent is not refused by (d).
    await expect(listener?.({ agent })).resolves.toBeUndefined()
  })
})
