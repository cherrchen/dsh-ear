/**
 * Unit tests for `NativeSubagentDelegation` (ADR-0015): the three tools'
 * behavior — gating on the access record, the requested-ticket gate,
 * idempotent `request_id` sharing, conflict detection, model resolution,
 * status waiting, cancellation, pull-only inbound, drain, and the veto
 * predicate.
 */

import { describe, expect, it, vi } from 'vitest'
import { brandId } from '@dsh-ear/contracts'
import type {
  ContributedToolId,
  RuntimeSessionId,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolGrant,
  ToolHandler,
  JsonObject,
} from '@dsh-ear/contracts'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { NativeSubagentDelegation, DELEGATION_TOOL_NAMES } from '../../src/subagents/delegation.ts'
import type { SubagentsFace } from '../../src/subagents/delegation.ts'
import { DELEGATION_MESSAGE_CAP, DelegationLedger } from '../../src/subagents/ledger.ts'
import { ExternalAgent } from '../../src/agent/external-agent.ts'
import { createFakeCordisContext, flush } from '../support/fakes.ts'

// appendPluginRecord needs real Session internals; emulate the durable write
// by folding every appended record into the session's own replayable log —
// exactly what the store would persist.
vi.mock('@deepseek-ai/dsh-session-store', async (importOriginal) => {
  const original = await importOriginal<typeof import('@deepseek-ai/dsh-session-store')>()
  return {
    ...original,
    appendPluginRecord: (
      session: { append: (inputs: readonly (readonly [string, unknown, ...unknown[]])[]) => void },
      type: string,
      data: unknown,
    ) => {
      session.append([[type, data, { ignorable: true }]])
      return 0 as never
    },
  }
})

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function createSession(id: string): { session: Session; events: SessionEvent[] } {
  const events: SessionEvent[] = []
  let seq = 0
  const session = {
    id: SessionId(id),
    header: {},
    append(inputs: readonly (readonly [string, unknown, ...unknown[]])[]) {
      for (const [type, data, meta] of inputs) {
        seq += 1
        events.push({
          type,
          seq,
          time: seq,
          data,
          ...((meta as { ignorable?: boolean })?.ignorable === true ? { ignorable: true as const } : {}),
        } as unknown as SessionEvent)
      }
      return []
    },
    ownEvents: () => events[Symbol.iterator](),
  }
  return { session: session as unknown as Session, events }
}

interface RegisteredTool {
  readonly toolId: ContributedToolId
  readonly name: string
  readonly handler: ToolHandler
  readonly timeoutMs?: number
  disposed: boolean
}

function createRuntimeApi() {
  const tools: RegisteredTool[] = []
  const grants: ToolGrant[] = []
  const revoked: string[] = []
  const attaches: { sessionId: string; toolId: string }[] = []
  const detaches: { sessionId: string; toolId: string }[] = []
  const contributorFaces: unknown[] = []
  const runtime = {
    tools: {
      contributor() {
        const face = {
          register(definition: { name: string; timeoutMs?: number }, handler: ToolHandler) {
            const tool: RegisteredTool = {
              toolId: brandId<ContributedToolId>(`tool-${tools.length}`),
              name: definition.name,
              handler,
              ...(definition.timeoutMs === undefined ? {} : { timeoutMs: definition.timeoutMs }),
              disposed: false,
            }
            tools.push(tool)
            return {
              toolId: tool.toolId,
              dispose: async () => {
                tool.disposed = true
              },
            }
          },
          attach: async (sessionId: RuntimeSessionId, toolId: ContributedToolId) => {
            attaches.push({ sessionId: String(sessionId), toolId: String(toolId) })
            return { state: 'pending' }
          },
          detach: async (sessionId: RuntimeSessionId, toolId: ContributedToolId) => {
            detaches.push({ sessionId: String(sessionId), toolId: String(toolId) })
          },
          grant: (sessionId: RuntimeSessionId, toolId: ContributedToolId) => {
            const grant = {
              grantId: brandId(`grant-${grants.length}`),
              sessionId,
              toolId,
              issuedAt: Date.now(),
            } as ToolGrant
            grants.push(grant)
            return grant
          },
          revoke: (grantId: string) => {
            revoked.push(String(grantId))
          },
          list: () => [],
          dispose: async () => {},
        }
        contributorFaces.push(face)
        return face
      },
    },
  }
  return { runtime: runtime as never, tools, grants, revoked, attaches, detaches, contributorFaces }
}

interface ActivationControl {
  output: string
  stopReason: string
  diagnostic?: string
  settled: boolean
  resolve: (value: {
    output: readonly { type: string; text?: string }[]
    stopReason: string
    diagnostic?: string
  }) => void
  promise: Promise<{
    output: readonly { type: string; text?: string }[]
    stopReason: string
    diagnostic?: string
  }>
}

function createSubagentsFace(options?: {
  continuable?: boolean
  startError?: Error
  maxDepth?: number
  pendStart?: boolean
  disposeError?: Error
}) {
  const starts: { spec: Record<string, unknown>; control: ActivationControl }[] = []
  const interrupts: { childId: string; authorityKind: string }[] = []
  const disposes: string[] = []
  const drains: unknown[][] = []
  const startReleases: Array<() => void> = []
  const face: SubagentsFace = {
    startActivation: async (spec) => {
      if (options?.startError !== undefined) throw options.startError
      let resolveFn!: ActivationControl['resolve']
      const promise = new Promise<
        Awaited<
          ReturnType<ActivationControl['resolve']> extends never
            ? never
            : Parameters<ActivationControl['resolve']>[0]
        >
      >((resolve) => {
        resolveFn = resolve
      })
      const control: ActivationControl = {
        output: '',
        stopReason: 'completed',
        settled: false,
        resolve: (value) => {
          control.settled = true
          resolveFn(value)
        },
        promise: promise as ActivationControl['promise'],
      }
      starts.push({ spec: spec as unknown as Record<string, unknown>, control })
      const activation = {
        childId: spec.childId,
        name: (spec.name as string | undefined) ?? `subagent-${starts.length}`,
        result: control.promise,
        // Like upstream, disposal settles the run aborted when it has not
        // produced a result yet — even before the first turn began — with
        // whatever partial output the child captured.
        dispose: async () => {
          disposes.push(String(spec.childId))
          if (options?.disposeError !== undefined) throw options.disposeError
          if (!control.settled) {
            control.resolve({
              output: control.output === '' ? [] : [{ type: 'text', text: control.output }],
              stopReason: 'aborted',
            })
          }
        },
      }
      if (options?.pendStart === true) {
        await new Promise<void>((resolve, reject) => {
          startReleases.push(resolve)
          spec.signal.addEventListener(
            'abort',
            () => {
              const error = new Error('the start was aborted')
              error.name = 'AbortError'
              reject(error)
            },
            { once: true },
          )
        })
      }
      return activation
    },
    interrupt: (childId, authority) => {
      interrupts.push({ childId: String(childId), authorityKind: authority.kind })
    },
    resolveMaxDepth: () => options?.maxDepth,
    getProvider: (name) =>
      name === 'spawn' && options?.continuable !== false ? { continuable: true as const } : undefined,
    drainDescendants: async (parents) => {
      drains.push([...parents])
    },
  }
  return { face, starts, interrupts, disposes, drains, startReleases }
}

function settleText(control: ActivationControl, text: string, stopReason = 'completed'): void {
  control.resolve({ output: [{ type: 'text', text }], stopReason })
}

interface Harness {
  delegation: NativeSubagentDelegation
  session: Session
  events: SessionEvent[]
  agent: ExternalAgent
  toolByName: (name: string) => RegisteredTool
  invoke: (name: string, args: JsonObject, sessionId?: string) => Promise<ToolExecutionResult>
  runtime: ReturnType<typeof createRuntimeApi>
  subagents: ReturnType<typeof createSubagentsFace>
  fake: ReturnType<typeof createFakeCordisContext>
  warnings: string[]
}

function createHarness(options?: {
  subagents?: Parameters<typeof createSubagentsFace>[0]
  withSubagents?: boolean
  subagentRoute?: { provider: string; model: string }
  defaultModel?: { provider?: string; model?: string; reasoningEffort?: string }
  presetDefaultId?: string
  virtualProviders?: readonly string[]
}): Harness {
  const fake = createFakeCordisContext()
  const runtime = createRuntimeApi()
  const subagents = createSubagentsFace(options?.subagents)
  if (options?.withSubagents !== false) fake.services.set('subagents', subagents.face)
  if (options?.subagentRoute !== undefined) {
    fake.services.set('subagentModelSelection', { defaultRoute: () => options.subagentRoute })
  }
  fake.services.set('agentDefaultModel', {
    currentSelection: () => options?.defaultModel ?? { provider: 'real-provider', model: 'real-model' },
  })
  if (options?.presetDefaultId !== undefined) {
    fake.services.set('agentPresets', { defaultId: options.presetDefaultId })
  }
  const { session, events } = createSession('s-parent')
  const agent = { id: session.id, session } as unknown as ExternalAgent
  const warnings: string[] = []
  const delegation = new NativeSubagentDelegation({
    hostCtx: fake.ctx,
    runtime: runtime.runtime,
    isVirtualProvider: (provider) => (options?.virtualProviders ?? []).includes(provider),
    liveAgentOf: (id) => (String(id) === 's-parent' ? agent : undefined),
    warn: (message) => warnings.push(message),
  })
  const toolByName = (name: string): RegisteredTool => {
    const tool = runtime.tools.find((entry) => entry.name === name)
    if (tool === undefined) throw new Error(`tool ${name} not registered`)
    return tool
  }
  const invoke = async (
    name: string,
    args: JsonObject,
    sessionId = 's-parent',
  ): Promise<ToolExecutionResult> => {
    const tool = toolByName(name)
    const context: ToolExecutionContext = {
      executionId: brandId('exec-1'),
      sessionId: brandId(sessionId),
      toolId: tool.toolId,
      grantId: brandId('grant-x'),
      signal: new AbortController().signal,
    }
    return tool.handler(args, context)
  }
  return { delegation, session, events, agent, toolByName, invoke, runtime, subagents, fake, warnings }
}

/** Enable delegation access for the harness session (as the create/toggle path would). */
async function enable(harness: Harness): Promise<void> {
  await harness.delegation.writeAccessRecord(harness.session, true)
}

function textOf(result: ToolExecutionResult): string {
  const block = result.content[0] as { type: string; text?: string }
  return block.text ?? ''
}

function jsonOf(result: ToolExecutionResult): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Registration shape
// ---------------------------------------------------------------------------

describe('tool registration', () => {
  it('registers exactly the three tools with snake_case schemas and 60s timeouts', () => {
    const harness = createHarness()
    expect(harness.runtime.tools.map((tool) => tool.name)).toEqual([
      DELEGATION_TOOL_NAMES.start,
      DELEGATION_TOOL_NAMES.status,
      DELEGATION_TOOL_NAMES.cancel,
    ])
    for (const tool of harness.runtime.tools) {
      expect(tool.timeoutMs).toBe(60_000)
    }
  })

  it('attach+grant exposes all three tools and revoke+detach withdraws them', async () => {
    const harness = createHarness()
    await harness.delegation.attachAndGrant(brandId('rt-s-parent'))
    expect(harness.runtime.attaches).toHaveLength(3)
    expect(harness.runtime.grants).toHaveLength(3)
    await harness.delegation.revokeAndDetach(brandId('rt-s-parent'))
    expect(harness.runtime.revoked).toHaveLength(3)
    expect(harness.runtime.detaches).toHaveLength(3)
  })

  it('a partial attach failure rolls every already-granted tool back', async () => {
    const harness = createHarness()
    const face = harness.runtime.contributorFaces[0] as {
      attach: (sessionId: never, toolId: never) => Promise<unknown>
    }
    const baseAttach = face.attach.bind(face)
    let calls = 0
    face.attach = async (sessionId: never, toolId: never) => {
      calls += 1
      if (calls === 2) throw new Error('attach exploded')
      return baseAttach(sessionId, toolId)
    }
    await expect(harness.delegation.attachAndGrant(brandId('rt-s-parent'))).rejects.toThrow('attach exploded')
    // The first tool's grant is revoked and everything detached: no partial
    // exposure is ever a valid end state.
    expect(harness.runtime.revoked.length).toBeGreaterThan(0)
    expect(harness.runtime.detaches.length).toBeGreaterThan(0)
  })

  it('writeAccessRecord is a gate: a failed write propagates', async () => {
    const harness = createHarness()
    const baseAppend = (harness.session as { append: unknown }).append
    void baseAppend
    ;(harness.session as { append: unknown }).append = () => {
      throw new Error('log full')
    }
    await expect(harness.delegation.writeAccessRecord(harness.session, true)).rejects.toThrow()
  })
})

// ---------------------------------------------------------------------------
// dsh_subagent_start
// ---------------------------------------------------------------------------

describe('dsh_subagent_start', () => {
  it('refuses when the session has no access grant', async () => {
    const harness = createHarness()
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.start, {
      description: 'do thing',
      prompt: 'work',
    })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/^UNAUTHORIZED:/)
  })

  it('writes requested before upstream, starts the activation, and reports running', async () => {
    const harness = createHarness()
    await enable(harness)
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.start, {
      description: 'explore code',
      prompt: 'read the repo',
    })
    expect(result.isError).toBeUndefined()
    const view = jsonOf(result)
    expect(view.state).toBe('running')
    expect(typeof view.id).toBe('string')
    expect(typeof view.name).toBe('string')
    // Record order: access → requested → started, all durable.
    const kinds = harness.events.map((event) => (event.data as { kind: string }).kind)
    expect(kinds).toEqual(['access', 'requested', 'started'])
    // Upstream got the child id the ledger reserved, the real default model, caller delivery.
    const spec = harness.subagents.starts[0]?.spec as {
      childId: unknown
      delivery: string
      agentOptions: { provider: string; model: string }
      parent: unknown
    }
    expect(String(spec.childId)).toBe(view.id)
    expect(spec.delivery).toBe('caller')
    expect(spec.agentOptions).toEqual({ provider: 'real-provider', model: 'real-model' })
    expect(spec.parent).toBe(harness.agent)
  })

  it('uses the subagent default route when set, incl. effort fallback', async () => {
    const harness = createHarness({
      subagentRoute: { provider: 'sub-p', model: 'sub-m' },
      defaultModel: { provider: 'real-provider', model: 'real-model', reasoningEffort: 'high' },
    })
    await enable(harness)
    await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    const spec = harness.subagents.starts[0]?.spec as { agentOptions: Record<string, unknown> }
    expect(spec.agentOptions).toEqual({ provider: 'sub-p', model: 'sub-m' })
  })

  it('falls back to the deployment default incl. its effort', async () => {
    const harness = createHarness({
      defaultModel: { provider: 'real-provider', model: 'real-model', reasoningEffort: 'low' },
    })
    await enable(harness)
    await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    const spec = harness.subagents.starts[0]?.spec as { agentOptions: Record<string, unknown> }
    expect(spec.agentOptions).toEqual({
      provider: 'real-provider',
      model: 'real-model',
      reasoningEffort: 'low',
    })
  })

  it('passes an explicit virtual route to DSH spawn', async () => {
    const harness = createHarness({
      subagentRoute: { provider: 'virtual-x', model: 'm' },
      virtualProviders: ['virtual-x'],
      defaultModel: { provider: 'virtual-x', model: 'm' },
    })
    await enable(harness)
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    expect(result.isError).not.toBe(true)
    expect(harness.subagents.starts[0]?.spec).toMatchObject({
      agentOptions: { provider: 'virtual-x', model: 'm' },
    })
  })

  it('refuses when no subagent service exists', async () => {
    const harness = createHarness({ withSubagents: false })
    await enable(harness)
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/^UNAVAILABLE:/)
    expect(harness.events.map((event) => (event.data as { kind: string }).kind)).toEqual(['access'])
  })

  it('refuses when the spawn provider is not continuable', async () => {
    const harness = createHarness({ subagents: { continuable: false } })
    await enable(harness)
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/^UNAVAILABLE:/)
  })

  it('a failed upstream start writes the failure record and reports the error', async () => {
    const harness = createHarness({ subagents: { startError: new Error('capacity exhausted') } })
    await enable(harness)
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('capacity exhausted')
    const kinds = harness.events.map((event) => (event.data as { kind: string }).kind)
    expect(kinds).toEqual(['access', 'requested', 'failed'])
    // The failed ticket unregisters the child for the veto.
    expect(harness.delegation.isRegisteredDelegation(harness.session, '')).toBe(false)
  })

  it('passes the preset default id and resolved max depth to the activation', async () => {
    const harness = createHarness({ presetDefaultId: 'preset-1', subagents: { maxDepth: 2 } })
    await enable(harness)
    await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    const spec = harness.subagents.starts[0]?.spec as { agentPreset?: string; maxDepth?: number }
    expect(spec.agentPreset).toBe('preset-1')
    expect(spec.maxDepth).toBe(2)
  })

  it('omits the preset when the registry does not exist', async () => {
    const harness = createHarness()
    await enable(harness)
    await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    const spec = harness.subagents.starts[0]?.spec as { agentPreset?: string }
    expect(spec.agentPreset).toBeUndefined()
  })

  it('a repeated request_id with an identical task returns the same subagent without a second start', async () => {
    const harness = createHarness()
    await enable(harness)
    const args = { description: 'd', prompt: 'p', request_id: 'req-1' }
    const first = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, args))
    const second = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, args))
    expect(second.id).toBe(first.id)
    expect(harness.subagents.starts).toHaveLength(1)
  })

  it('concurrent identical starts share one upstream activation', async () => {
    const harness = createHarness()
    await enable(harness)
    const args = { description: 'd', prompt: 'p', request_id: 'req-c' }
    const [first, second] = await Promise.all([
      harness.invoke(DELEGATION_TOOL_NAMES.start, args),
      harness.invoke(DELEGATION_TOOL_NAMES.start, args),
    ])
    expect(jsonOf(first).id).toBe(jsonOf(second).id)
    expect(harness.subagents.starts).toHaveLength(1)
  })

  it('a repeated request_id with a different task is a CONFLICT', async () => {
    const harness = createHarness()
    await enable(harness)
    await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p', request_id: 'req-1' })
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.start, {
      description: 'd',
      prompt: 'different',
      request_id: 'req-1',
    })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/^CONFLICT:/)
    expect(harness.subagents.starts).toHaveLength(1)
  })

  it('a foreign session id is NOT_FOUND', async () => {
    const harness = createHarness()
    const result = await harness.invoke(
      DELEGATION_TOOL_NAMES.start,
      { description: 'd', prompt: 'p' },
      's-other',
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/^NOT_FOUND:/)
  })

  it('settlement lands in the ledger with output and stop reason', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    settleText(harness.subagents.starts[0]?.control as never, 'the answer')
    await flush()
    const status = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: view.id as string }))
    expect(status.state).toBe('completed')
    expect(status.output).toBe('the answer')
    expect(status.stopReason).toBe('completed')
  })
})

// ---------------------------------------------------------------------------
// dsh_subagent_status
// ---------------------------------------------------------------------------

describe('dsh_subagent_status', () => {
  it('rejects out-of-range wait_seconds', async () => {
    const harness = createHarness()
    await enable(harness)
    for (const wait of [-1, 46]) {
      const result = await harness.invoke(DELEGATION_TOOL_NAMES.status, { wait_seconds: wait })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toMatch(/^INVALID_INPUT:/)
    }
  })

  it('unknown id is NOT_FOUND; listing without id returns all tasks', async () => {
    const harness = createHarness()
    await enable(harness)
    const missing = await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: 'nope' })
    expect(missing.isError).toBe(true)
    expect(textOf(missing)).toMatch(/^NOT_FOUND:/)
    await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd1', prompt: 'p1' })
    await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd2', prompt: 'p2' })
    const list = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, {}))
    expect((list.tasks as unknown[]).length).toBe(2)
  })

  it('a wait resolves early when the task settles', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    const statusPromise = harness.invoke(DELEGATION_TOOL_NAMES.status, {
      id: view.id as string,
      wait_seconds: 30,
    })
    await flush()
    settleText(harness.subagents.starts[0]?.control as never, 'finished fast')
    const status = jsonOf(await statusPromise)
    expect(status.state).toBe('completed')
    expect(status.output).toBe('finished fast')
  })

  it('a wait that times out resolves with the current state, never an error', async () => {
    vi.useFakeTimers()
    try {
      const harness = createHarness()
      await enable(harness)
      const view = jsonOf(
        await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }),
      )
      const statusPromise = harness.invoke(DELEGATION_TOOL_NAMES.status, {
        id: view.id as string,
        wait_seconds: 5,
      })
      await vi.advanceTimersByTimeAsync(5_500)
      const status = jsonOf(await statusPromise)
      expect(status.state).toBe('running')
    } finally {
      vi.useRealTimers()
    }
  })

  it('child messages are delivered once then marked read', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    const childId = view.id as string
    expect(
      harness.delegation.acceptSubagentMessage(harness.session, childId, 'agent-message', 'hello lead'),
    ).toBe(true)
    await flush()
    const first = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: childId }))
    expect((first.messages as { text: string }[]).map((message) => message.text)).toEqual(['hello lead'])
    const second = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: childId }))
    expect(second.messages).toBeUndefined()
  })

  it('preserves truncation at the message boundary in live status and the cold fold', async () => {
    const h = createHarness()
    await enable(h)
    const view = jsonOf(await h.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    const id = view.id as string
    const limit = 'x'.repeat(DELEGATION_MESSAGE_CAP)
    for (const text of [limit, limit + '!']) {
      h.delegation.acceptSubagentMessage(h.session, id, 'agent-message', text)
    }
    await flush()
    const status = jsonOf(await h.invoke(DELEGATION_TOOL_NAMES.status, { id }))
    expect(status.messages).toEqual([{ text: limit }, { text: limit, truncated: true }])
    const cold = DelegationLedger.fold(h.session).get(id)
    expect(cold?.messages.map(({ truncated }) => truncated)).toEqual([false, true])
    expect(cold?.messages[1]?.text).toBe(limit)
  })

  it('a waiting status call wakes on a new child message', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    const childId = view.id as string
    const statusPromise = harness.invoke(DELEGATION_TOOL_NAMES.status, { id: childId, wait_seconds: 30 })
    await flush()
    harness.delegation.acceptSubagentMessage(harness.session, childId, 'agent-message', 'progress note')
    const status = jsonOf(await statusPromise)
    expect((status.messages as { text: string }[])[0]?.text).toBe('progress note')
  })
})

// ---------------------------------------------------------------------------
// dsh_subagent_cancel
// ---------------------------------------------------------------------------

describe('dsh_subagent_cancel', () => {
  it('disposes the activation handle and reports cancelled — even before the first turn', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    // Cancel immediately: the child accepted the task but no turn has begun.
    // The activation dispose must carry the cancel — an ancestor interrupt
    // alone would be a no-op here and the child would run anyway.
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.cancel, { id: view.id as string })
    expect(result.isError).toBeUndefined()
    expect(jsonOf(result).state).toBe('cancelled')
    expect(harness.subagents.disposes).toEqual([view.id])
    expect(harness.subagents.interrupts).toHaveLength(0)
    const status = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: view.id as string }))
    expect(status.state).toBe('cancelled')
    expect(status.stopReason).toBe('aborted')
  })

  it('a cancel landing while the start is in flight aborts the start itself', async () => {
    const harness = createHarness({ subagents: { pendStart: true } })
    await enable(harness)
    const startPromise = harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    await flush()
    // The child id is not handed out yet, but the ledger ticket is: read it
    // the way a same-session caller with prior knowledge could.
    const ticket = harness.delegation.ledgerFor(harness.session).list()[0]
    expect(ticket?.state).toBe('starting')
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.cancel, { id: ticket?.childId as string })
    expect(result.isError).toBeUndefined()
    expect(jsonOf(result).state).toBe('cancelled')
    const start = jsonOf(await startPromise)
    expect(start.state).toBe('cancelled')
    expect(harness.subagents.disposes).toHaveLength(0)
    expect(harness.subagents.interrupts).toHaveLength(0)
    const status = jsonOf(
      await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: ticket?.childId as string }),
    )
    expect(status.state).toBe('cancelled')
  })

  it('a cancel that loses the publication race disposes right after publication', async () => {
    const harness = createHarness({ subagents: { pendStart: true } })
    await enable(harness)
    const startPromise = harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    await flush()
    const ticket = harness.delegation.ledgerFor(harness.session).list()[0]
    const childId = ticket?.childId as string
    const internals = harness.delegation as unknown as {
      pendingStarts: Map<string, { controller: AbortController }>
    }
    // Publication wins the race: upstream resolves the start, but the cancel
    // abort lands before the continuation observes it — the published child
    // must be disposed right away instead of running the cancelled task.
    for (const release of harness.subagents.startReleases) release()
    for (const pending of internals.pendingStarts.values()) pending.controller.abort()
    const start = jsonOf(await startPromise)
    expect(start.state).toBe('cancelled')
    expect(start.id).toBe(childId)
    expect(harness.subagents.disposes).toEqual([childId])
    const status = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: childId }))
    expect(status.state).toBe('cancelled')
  })

  it('without an activation handle it falls back to the ancestor interrupt', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    // White-box: drop the handle the way a lost settlement write would.
    const internals = harness.delegation as unknown as { activations: Map<string, unknown> }
    internals.activations.clear()
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.cancel, { id: view.id as string })
    expect(result.isError).toBeUndefined()
    expect(harness.subagents.interrupts).toHaveLength(1)
    expect(harness.subagents.interrupts[0]?.childId).toBe(view.id)
    expect(harness.subagents.interrupts[0]?.authorityKind).toBe('ancestor')
  })

  it('is idempotent on a terminal task — no second dispose, no interrupt', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    settleText(harness.subagents.starts[0]?.control as never, 'done')
    await flush()
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.cancel, { id: view.id as string })
    expect(result.isError).toBeUndefined()
    expect(harness.subagents.disposes).toHaveLength(0)
    expect(harness.subagents.interrupts).toHaveLength(0)
    expect(jsonOf(result).state).toBe('completed')
  })

  it('the synthetic cancellation never overwrites real partial output', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    const control = harness.subagents.starts[0]?.control as never as ActivationControl
    // Upstream settles with the partial output captured at teardown.
    control.output = 'partial work'
    await harness.invoke(DELEGATION_TOOL_NAMES.cancel, { id: view.id as string })
    const status = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: view.id as string }))
    expect(status.state).toBe('cancelled')
    expect(status.output).toBe('partial work')
  })

  it('a rejected dispose never produces the synthetic aborted settlement', async () => {
    const harness = createHarness({ subagents: { disposeError: new Error('close exploded') } })
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.cancel, { id: view.id as string })
    expect(result.isError).toBeUndefined()
    expect(harness.subagents.disposes).toEqual([view.id])
    // The close never completed, so nothing honest can be concluded: the
    // task must NOT collapse into a synthetic cancelled/aborted settlement.
    const status = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: view.id as string }))
    expect(status.state).not.toBe('cancelled')
    expect(status.stopReason).not.toBe('aborted')
    expect(harness.warnings.some((entry) => entry.includes('dispose on cancel failed'))).toBe(true)
  })

  it('unknown id is NOT_FOUND', async () => {
    const harness = createHarness()
    await enable(harness)
    const result = await harness.invoke(DELEGATION_TOOL_NAMES.cancel, { id: 'ghost' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/^NOT_FOUND:/)
  })
})

// ---------------------------------------------------------------------------
// Pull-only inbound + veto predicate + drain
// ---------------------------------------------------------------------------

describe('acceptSubagentMessage', () => {
  it('rejects senders the ledger does not know', async () => {
    const harness = createHarness()
    await enable(harness)
    expect(harness.delegation.acceptSubagentMessage(harness.session, 'stranger', 'agent-message', 'hi')).toBe(
      false,
    )
  })

  it('a subagent-settled notice updates the latest result', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    const childId = view.id as string
    settleText(harness.subagents.starts[0]?.control as never, 'first result')
    await flush()
    expect(
      harness.delegation.acceptSubagentMessage(
        harness.session,
        childId,
        'subagent-settled',
        'follow-up result',
      ),
    ).toBe(true)
    await flush()
    const status = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: childId }))
    expect(status.output).toBe('follow-up result')
  })
})

describe('isRegisteredDelegation', () => {
  it('admits exactly the registered, never-failed child ids', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    expect(harness.delegation.isRegisteredDelegation(harness.session, view.id as string)).toBe(true)
    expect(harness.delegation.isRegisteredDelegation(harness.session, 'other')).toBe(false)
  })
})

describe('drain', () => {
  it('drains upstream descendants and interrupts open tickets', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    await harness.delegation.drain(harness.agent)
    expect(harness.subagents.drains).toHaveLength(1)
    const status = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.status, { id: view.id as string }))
    expect(status.state).toBe('interrupted')
  })

  it('releases a status waiter even when the disposed ledger has no tasks', async () => {
    const h = createHarness()
    await enable(h)
    const pending = h.invoke(DELEGATION_TOOL_NAMES.status, { wait_seconds: 45 })
    await flush()
    await h.delegation.releaseSession(h.session.id)
    expect(jsonOf(await pending)).toEqual({ tasks: [] })
  })

  it('does not recreate the ledger on a late completion after release', async () => {
    const h = createHarness()
    await enable(h)
    await h.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' })
    await h.delegation.drain(h.agent)
    await h.delegation.releaseSession(h.session.id)
    settleText(h.subagents.starts[0]!.control, 'late completion')
    await flush()
    expect(h.delegation.peekLedger(h.session.id)).toBeUndefined()
  })

  it('drain failures are contained and warned', async () => {
    const harness = createHarness()
    await enable(harness)
    harness.subagents.face.drainDescendants = async () => {
      throw new Error('drain exploded')
    }
    await harness.delegation.drain(harness.agent)
    expect(harness.warnings.some((message) => message.includes('drain exploded'))).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Resume-time fold through the owner
// ---------------------------------------------------------------------------

describe('ledgerFor', () => {
  it('rebuilds access and tasks from the durable log on first access', async () => {
    const harness = createHarness()
    await enable(harness)
    const view = jsonOf(await harness.invoke(DELEGATION_TOOL_NAMES.start, { description: 'd', prompt: 'p' }))
    settleText(harness.subagents.starts[0]?.control as never, 'restart evidence')
    await flush()
    // Simulate a host restart: a fresh owner over the same durable session log.
    const restarted = createHarness()
    // Share the durable events with the "new" session object.
    for (const event of harness.events) {
      restarted.events.push(event)
    }
    const ledger = restarted.delegation.ledgerFor(restarted.session)
    expect(ledger.enabled).toBe(true)
    const task = ledger.get(view.id as string)
    expect(task?.state).toBe('completed')
    expect(task?.output).toBe('restart evidence')
  })
})
