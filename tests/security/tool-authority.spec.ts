/**
 * Security contract tests for the Tool Contribution API: registration
 * validation, the attach → grant → invoke authority chain, every denial
 * reason, grant lifecycle, concurrency limits, abort propagation, exposure
 * states and audit records. Runs entirely on the Test Adapter (G1).
 */

import { describe, expect, it, vi } from 'vitest'
import { brandId, RuntimeError } from '@dsh-ear/contracts'
import type {
  ContributedToolDefinition,
  ContributedToolId,
  ContributedToolName,
  JsonObject,
  JsonSchemaObject,
  RuntimeId,
  RuntimeSessionHandle,
  RuntimeSessionId,
  ToolContributor,
  ToolContributorId,
  ToolEndpointTransport,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolExposure,
  ToolGrantId,
  ToolGrantOptions,
  ToolHandler,
  ToolInjectionMode,
  ToolRegistration,
  TurnOutcome,
} from '@dsh-ear/contracts'
import { createRuntimeService } from '@dsh-ear/core'
import type { ToolInvocationResult } from '@dsh-ear/core'
import {
  InMemoryBindingStore,
  TestRuntime,
  TestToolExposure,
  createTestHost,
  createTestSchemaValidator,
  staticAgents,
} from '@dsh-ear/testing'
import { collectEvents, makeCapabilities, makeFixture, testAgent, waitFor } from '../support/fixture.ts'
import type { Fixture } from '../support/fixture.ts'

const SCHEMA: JsonSchemaObject = {
  type: 'object',
  required: ['value'],
  properties: { value: { type: 'string' } },
  additionalProperties: false,
}

function toolName(value: string): ContributedToolName {
  return brandId<ContributedToolName>(value)
}

function contributorId(value: string): ToolContributorId {
  return brandId<ToolContributorId>(value)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

interface AttachedTool {
  readonly session: RuntimeSessionHandle
  readonly contributor: ToolContributor
  readonly registration: ToolRegistration
  readonly exposure: ToolExposure
}

/** Register `name` on `contributorId` and attach it to `session`. */
async function attachTool(
  f: Fixture,
  session: RuntimeSessionHandle,
  options?: {
    contributor?: string
    name?: string
    schema?: JsonSchemaObject
    handler?: ToolHandler
    timeoutMs?: number
  },
): Promise<AttachedTool> {
  const contributor = f.service.tools.contributor(contributorId(options?.contributor ?? 'test.tools'))
  const registration = contributor.register(
    {
      name: toolName(options?.name ?? 'echo'),
      description: 'test tool',
      inputSchema: options?.schema ?? SCHEMA,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    },
    options?.handler ?? (async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
  )
  const exposure = await contributor.attach(session.id, registration.toolId)
  return { session, contributor, registration, exposure }
}

/** The exposed name the endpoint currently publishes for the only attached tool. */
function onlyExposedName(f: Fixture, session: RuntimeSessionHandle): string {
  const exposure = f.exposure
  if (exposure === undefined) throw new Error('fixture has no tool exposure')
  const tools = exposure.publishedTools(session.id)
  const first = tools[0]
  if (first === undefined) throw new Error('endpoint publishes no tools')
  return first.exposedName
}

/** Fixture whose session can receive a live tool endpoint. */
function liveToolFixture(options?: {
  injection?: ToolInjectionMode
  transports?: readonly ToolEndpointTransport[]
  portTransports?: readonly ToolEndpointTransport[]
  noPort?: boolean
  defaultToolTimeoutMs?: number
}) {
  return makeFixture({
    capabilities: makeCapabilities({
      injection: options?.injection ?? 'live',
      transports: options?.transports ?? ['http'],
    }),
    ...(options?.noPort === true ? {} : { exposureTransports: options?.portTransports ?? ['http'] }),
    ...(options?.defaultToolTimeoutMs !== undefined
      ? { defaultToolTimeoutMs: options.defaultToolTimeoutMs }
      : {}),
  })
}

async function openSession(f: Fixture): Promise<RuntimeSessionHandle> {
  return f.service.createSession({ agentId: f.agent.id, cwd: '/w' })
}

/** Assert a synchronous call throws a RuntimeError with `code`. */
function expectCode(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(RuntimeError)
  expect((caught as RuntimeError).code).toBe(code)
}

function firstText(result: ToolInvocationResult): string {
  const first = result.content[0]
  return first?.type === 'text' ? first.text : ''
}

function denialReason(result: ToolInvocationResult): string {
  const match = /tool call denied: ([a-z-]+)/.exec(firstText(result))
  return match?.[1] ?? firstText(result)
}

describe('endpoint publication', () => {
  it('opens and closes just one endpoint for concurrent live attachments', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const owner = f.service.tools.contributor(contributorId('c.owner'))
    await Promise.all(
      ['first', 'second'].map((name) => {
        const reg = owner.register(
          { name: toolName(name), description: 'x', inputSchema: { type: 'object' } },
          async () => ({ content: [] }),
        )
        return owner.attach(session.id, reg.toolId)
      }),
    )
    expect(f.exposure!.opens).toHaveLength(1)
    expect(f.exposure!.currentHandle(session.id)?.publishedTools).toHaveLength(2)
    await session.close()
    expect(f.exposure!.closedHandles).toHaveLength(1)
  })

  it.each(['live', 'session-start'] as const)(
    'closes an endpoint if %s setTools fails',
    async (injection) => {
      const f = liveToolFixture({ injection })
      const session = await openSession(f)
      const owner = f.service.tools.contributor(contributorId('c.owner'))
      const reg = owner.register(
        { name: toolName('first'), description: 'x', inputSchema: { type: 'object' } },
        async () => ({ content: [] }),
      )
      const open = f.exposure!.open.bind(f.exposure!)
      vi.spyOn(f.exposure!, 'open').mockImplementationOnce(async (request) => {
        const handle = await open(request)
        vi.spyOn(handle, 'setTools').mockRejectedValueOnce(new Error('publish failed'))
        return handle
      })
      await owner.attach(session.id, reg.toolId)
      if (injection === 'session-start') {
        await session.detach()
        await expect(f.service.resumeSession(session.id)).rejects.toThrow('publish failed')
      }
      expect(f.exposure!.closedHandles).toHaveLength(1)
      await session.close()
    },
  )
})

describe('registration', () => {
  it('rejects invalid names and non-object schemas with INVALID_INPUT', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const contributor = f.service.tools.contributor(contributorId('test.tools'))
    for (const name of ['1bad', 'has space', 'a'.repeat(65), '-lead', 'dot.name']) {
      expectCode(
        () =>
          contributor.register(
            { name: toolName(name), description: 'x', inputSchema: { type: 'object' } },
            async () => ({ content: [] }),
          ),
        'INVALID_INPUT',
      )
    }
    expectCode(
      () =>
        contributor.register(
          {
            name: toolName('bad-schema'),
            description: 'x',
            inputSchema: { type: 'string' } as unknown as JsonSchemaObject,
          },
          async () => ({ content: [] }),
        ),
      'INVALID_INPUT',
    )
    await session.close()
  })

  it('rejects a duplicate live name but allows the same name across contributors', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const a = f.service.tools.contributor(contributorId('c.alpha'))
    const b = f.service.tools.contributor(contributorId('c.beta'))
    const handler = async () => ({ content: [] })
    const def: ContributedToolDefinition = {
      name: toolName('same'),
      description: 'x',
      inputSchema: { type: 'object' },
    }
    const firstReg = a.register(def, handler)
    expectCode(() => a.register(def, handler), 'CONFLICT')
    const other = b.register(def, handler)
    expect(other.toolId).not.toBe(firstReg.toolId)
    await session.close()
  })

  it('re-registering after dispose yields a new toolId generation', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const contributor = f.service.tools.contributor(contributorId('test.tools'))
    const handler = async () => ({ content: [] })
    const def: ContributedToolDefinition = {
      name: toolName('again'),
      description: 'x',
      inputSchema: { type: 'object' },
    }
    const first = contributor.register(def, handler)
    await first.dispose()
    const second = contributor.register(def, handler)
    expect(second.toolId).not.toBe(first.toolId)
    await session.close()
  })

  it('rejects register after contributor disposal with INVALID_STATE', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const contributor = f.service.tools.contributor(contributorId('test.tools'))
    await contributor.dispose()
    expectCode(
      () =>
        contributor.register(
          { name: toolName('late'), description: 'x', inputSchema: { type: 'object' } },
          async () => ({ content: [] }),
        ),
      'INVALID_STATE',
    )
    await session.close()
  })

  it('re-acquiring a disposed contributor id recycles it with a continuing generation', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const id = contributorId('test.tools')
    const first = f.service.tools.contributor(id)
    const def: ContributedToolDefinition = {
      name: toolName('echo'),
      description: 'test tool',
      inputSchema: SCHEMA,
    }
    const reg1 = first.register(def, async () => ({ content: [] }))
    await first.dispose()
    // The disposed facade stays dead — a plugin reload must ask for the id again.
    expectCode(() => first.register(def, async () => ({ content: [] })), 'INVALID_STATE')

    const second = f.service.tools.contributor(id)
    expect(second).not.toBe(first)
    const reg2 = second.register(def, async () => ({
      content: [{ type: 'text' as const, text: 'recycled' }],
    }))
    expect(reg2.toolId).not.toBe(reg1.toolId)
    expect(reg2.toolId.endsWith('#2')).toBe(true)

    // The recycled contributor is fully live: attach + grant + invoke.
    await second.attach(session.id, reg2.toolId)
    second.grant(session.id, reg2.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const result = await exposure.invoke(session.id, onlyExposedName(f, session), { value: 'x' })
    expect(result.isError).toBe(false)
    expect(firstText(result)).toBe('recycled')
    await session.close()
  })
})

describe('attach and grant guards', () => {
  it('rejects attach/grant for unknown sessions and foreign tools', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const owner = f.service.tools.contributor(contributorId('c.owner'))
    const stranger = f.service.tools.contributor(contributorId('c.stranger'))
    const registration = owner.register(
      { name: toolName('owned'), description: 'x', inputSchema: { type: 'object' } },
      async () => ({ content: [] }),
    )
    const missing = brandId<RuntimeSessionId>('no-such-session')
    await expect(owner.attach(missing, registration.toolId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await expect(stranger.attach(session.id, registration.toolId)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
    expectCode(() => stranger.grant(session.id, registration.toolId), 'UNAUTHORIZED')
    // The owner's own tool on a missing session reports NOT_FOUND.
    expectCode(() => owner.grant(missing, registration.toolId), 'NOT_FOUND')
    await session.close()
  })

  it('rejects grant without attach and attach/grant on a closed session', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'grants',
    })
    // A second tool registered but never attached.
    const unattached = contributor.register(
      { name: toolName('unattached'), description: 'x', inputSchema: { type: 'object' } },
      async () => ({ content: [] }),
    )
    expectCode(() => contributor.grant(session.id, unattached.toolId), 'INVALID_STATE')
    await session.close()
    await expect(contributor.attach(session.id, registration.toolId)).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    expectCode(() => contributor.grant(session.id, registration.toolId), 'INVALID_STATE')
  })

  it('lists session views with exposure and authorization state', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, { name: 'listed' })
    const views = contributor.list(session.id)
    expect(views).toHaveLength(1)
    expect(views[0]?.toolId).toBe(registration.toolId)
    expect(views[0]?.authorized).toBe(false)
    expect(views[0]?.exposure.state).toBe('refresh-unverified')
    contributor.grant(session.id, registration.toolId)
    expect(contributor.list(session.id)[0]?.authorized).toBe(true)
    await session.close()
  })
})

describe('invoke authority chain', () => {
  it('executes an authorized call and audits success', async () => {
    const seen: { args: JsonObject; context: ToolExecutionContext }[] = []
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'echo',
      handler: async (args, context) => {
        seen.push({ args, context })
        return { content: [{ type: 'text', text: `got:${String(args.value)}` }] }
      },
    })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const result = await exposure.invoke(session.id, onlyExposedName(f, session), {
      value: 'hi',
    })
    expect(result.isError).toBe(false)
    expect(result.content[0]).toMatchObject({ type: 'text', text: 'got:hi' })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.context.sessionId).toBe(session.id)
    expect(seen[0]?.context.toolId).toBe(registration.toolId)
    expect(seen[0]?.context.signal.aborted).toBe(false)
    expect(f.audits.at(-1)?.outcome).toEqual({ kind: 'succeeded', isError: false })
    await session.close()
  })

  it('denies unknown names, stale generations and inactive sessions', async () => {
    const handler = vi.fn(async () => ({ content: [] }))
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'guarded',
      handler,
    })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)
    const handle = exposure.currentHandle(session.id)
    if (handle === undefined) throw new Error('no handle')

    const unknown = await exposure.invoke(session.id, 'nope__tool', {})
    expect(unknown.isError).toBe(true)
    expect(denialReason(unknown)).toBe('unknown-tool')

    const stale = await exposure.invoke(
      session.id,
      name,
      { value: 'x' },
      {
        generation: handle.generation + 100,
      },
    )
    expect(denialReason(stale)).toBe('stale-tool-generation')

    await session.detach()
    const detached = await exposure.invoke(session.id, name, { value: 'x' })
    // Detach releases the endpoint record, so the generation check denies first.
    expect(denialReason(detached)).toBe('stale-tool-generation')
    expect(handler).not.toHaveBeenCalled()
    await session.close()
  })

  it('denies without a grant, after revoke and after expiry', async () => {
    const handler = vi.fn(async () => ({ content: [] }))
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'lifecycle',
      handler,
    })
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)

    const noGrant = await exposure.invoke(session.id, name, { value: 'x' })
    expect(denialReason(noGrant)).toBe('no-grant')

    const grant = contributor.grant(session.id, registration.toolId)
    const ok = await exposure.invoke(session.id, name, { value: 'x' })
    expect(ok.isError).toBe(false)

    contributor.revoke(grant.grantId)
    const revoked = await exposure.invoke(session.id, name, { value: 'x' })
    expect(denialReason(revoked)).toBe('grant-revoked')
    expect(handler).toHaveBeenCalledTimes(1)

    const expiring = contributor.grant(session.id, registration.toolId, {
      expiresAt: f.host.clock.now() + 1_000,
    } satisfies ToolGrantOptions)
    f.host.clock.advance(2_000)
    const expired = await exposure.invoke(session.id, name, { value: 'x' })
    expect(denialReason(expired)).toBe('grant-expired')
    expect(expiring.grantId).toBeDefined()
    await session.close()
  })

  it('enforces maxCalls under concurrency: exactly N succeed', async () => {
    const gate = deferred<void>()
    let calls = 0
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'limited',
      handler: async () => {
        calls += 1
        await gate.promise
        return { content: [] }
      },
    })
    contributor.grant(session.id, registration.toolId, { maxCalls: 2 } satisfies ToolGrantOptions)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)

    const pending = Array.from({ length: 5 }, () => exposure.invoke(session.id, name, { value: 'x' }))
    await waitFor(() => calls === 2)
    gate.resolve()
    const results = await Promise.all(pending)
    const succeeded = results.filter((r) => !r.isError)
    const exhausted = results.filter((r) => denialReason(r) === 'grant-exhausted')
    expect(succeeded).toHaveLength(2)
    expect(exhausted).toHaveLength(3)
    expect(calls).toBe(2)
    await session.close()
  })

  it('denies invalid arguments and disposed registrations', async () => {
    const handler = vi.fn(async () => ({ content: [] }))
    const f = liveToolFixture({ injection: 'session-start' })
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'fragile',
      handler,
    })
    contributor.grant(session.id, registration.toolId)
    // session-start keeps the published name stale after detach/dispose below.
    await session.detach()
    await f.service.resumeSession(session.id)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)

    const nonObject = await exposure.invoke(session.id, name, ['not', 'object'])
    expect(denialReason(nonObject)).toBe('invalid-arguments')
    const badShape = await exposure.invoke(session.id, name, { value: 42 })
    expect(denialReason(badShape)).toBe('invalid-arguments')
    const missing = await exposure.invoke(session.id, name, {})
    expect(denialReason(missing)).toBe('invalid-arguments')
    expect(handler).not.toHaveBeenCalled()

    await registration.dispose()
    const disposed = await exposure.invoke(session.id, name, { value: 'x' })
    expect(denialReason(disposed)).toBe('tool-disposed')
    await session.close()
  })

  it('denies not-attached when the published name outlives the attachment', async () => {
    const handler = vi.fn(async () => ({ content: [] }))
    const f = liveToolFixture({ injection: 'session-start' })
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'detachme',
      handler,
    })
    contributor.grant(session.id, registration.toolId)
    await session.detach()
    await f.service.resumeSession(session.id)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)

    await contributor.detach(session.id, registration.toolId)
    const result = await exposure.invoke(session.id, name, { value: 'x' })
    expect(denialReason(result)).toBe('not-attached')
    expect(handler).not.toHaveBeenCalled()
    await session.close()
  })

  it('returns isError for handler failures and audits INTERNAL', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'throws',
      handler: async () => {
        throw new Error('handler boom')
      },
    })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const result = await exposure.invoke(session.id, onlyExposedName(f, session), {
      value: 'x',
    })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('handler boom')
    expect(f.audits.at(-1)?.outcome).toEqual({ kind: 'failed', code: 'INTERNAL' })
    await session.close()
  })

  it('passes through handler isError results', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'softfail',
      handler: async () => ({
        content: [{ type: 'text' as const, text: 'soft' }],
        isError: true,
      }),
    })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const result = await exposure.invoke(session.id, onlyExposedName(f, session), {
      value: 'x',
    })
    expect(result.isError).toBe(true)
    expect(f.audits.at(-1)?.outcome).toEqual({ kind: 'succeeded', isError: true })
    await session.close()
  })

  it('times out, aborts the handler signal and audits TIMEOUT', async () => {
    let observed: AbortSignal | undefined
    const f = liveToolFixture({ defaultToolTimeoutMs: 25 })
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'slow',
      handler: (_args, context) => {
        observed = context.signal
        return new Promise<ToolExecutionResult>(() => {})
      },
    })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const result = await exposure.invoke(session.id, onlyExposedName(f, session), {
      value: 'x',
    })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain('timed out')
    expect(observed?.aborted).toBe(true)
    expect(f.audits.at(-1)?.outcome).toEqual({ kind: 'failed', code: 'TIMEOUT' })
    await session.close()
  })

  it('aborts the in-flight handler signal on revoke and on contributor dispose', async () => {
    const contexts: ToolExecutionContext[] = []
    const gates = [deferred<ToolExecutionResult>(), deferred<ToolExecutionResult>()]
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, {
      name: 'abortable',
      handler: (_args, context) => {
        contexts.push(context)
        return gates[contexts.length - 1]?.promise ?? gates[0]!.promise
      },
    })
    const grant = contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)

    const first = exposure.invoke(session.id, name, { value: 'x' })
    await waitFor(() => contexts.length === 1)
    contributor.revoke(grant.grantId)
    await waitFor(() => contexts[0]?.signal.aborted === true)
    gates[0]?.resolve({ content: [{ type: 'text', text: 'late' }] })
    const revokedResult = await first
    expect(contexts[0]?.signal.aborted).toBe(true)

    // A fresh grant + contributor dispose aborts the next in-flight call.
    contributor.grant(session.id, registration.toolId)
    const second = exposure.invoke(session.id, name, { value: 'x' })
    await waitFor(() => contexts.length === 2)
    await contributor.dispose()
    await waitFor(() => contexts[1]?.signal.aborted === true)
    gates[1]?.resolve({ content: [{ type: 'text', text: 'late2' }] })
    await second
    expect(contexts[1]?.signal.aborted).toBe(true)
    const after = await exposure.invoke(session.id, name, { value: 'x' })
    expect(denialReason(after)).toBe('tool-disposed')
    expect(revokedResult.isError).toBe(false)
    await session.close()
  })

  it('voids grants and attachments on session close', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, { name: 'closer' })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)

    await session.close()
    expect(contributor.list(session.id)).toHaveLength(0)
    const result = await exposure.invoke(session.id, name, { value: 'x' })
    // Close releases the endpoint record, so the generation check denies first.
    expect(denialReason(result)).toBe('stale-tool-generation')
    expect(f.runtime.liveConnections).toBe(0)
    expect(f.runtime.liveSessions).toBe(0)
  })

  it('voids grants and attachments when re-attach fails unrecoverably', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, { name: 'doomed' })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)
    const externalSessionId = (await f.service.getBinding(session.id))?.externalSessionId
    if (externalSessionId === undefined) throw new Error('binding has no external id')

    f.runtime.markSessionGone(externalSessionId)
    await session.detach()
    await expect(f.service.resumeSession(session.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })

    expect(session.snapshot().state).toBe('failed')
    expect(contributor.list(session.id)).toHaveLength(0)
    const result = await exposure.invoke(session.id, name, { value: 'x' })
    expect(result.isError).toBe(true)
    expect(denialReason(result)).toBe('stale-tool-generation')
    expect(f.runtime.liveConnections).toBe(0)
    expect(f.runtime.liveSessions).toBe(0)
  })

  it('denies invokes while the session is closing', async () => {
    const gate = deferred<TurnOutcome>()
    const f = makeFixture({
      capabilities: makeCapabilities({ injection: 'live', transports: ['http'] }),
      exposureTransports: ['http'],
      turnHandler: () => gate.promise,
    })
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, { name: 'closing' })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)

    void session.submit([{ type: 'text', text: 'run' }])
    await waitFor(() => session.snapshot().state === 'running')
    const closing = session.close()
    await waitFor(() => session.snapshot().state === 'closing')
    const result = await exposure.invoke(session.id, name, { value: 'x' })
    expect(denialReason(result)).toBe('session-not-active')

    gate.resolve({ kind: 'cancelled' })
    await closing
    expect(f.runtime.liveConnections).toBe(0)
    expect(f.runtime.liveSessions).toBe(0)
  })
})

describe('exposure states', () => {
  it('reports unavailable without a port, with injection none, or without transport overlap', async () => {
    const noPort = makeFixture({
      capabilities: makeCapabilities({ injection: 'live', transports: ['http'] }),
    })
    const s1 = await openSession(noPort)
    const t1 = await attachTool(noPort, s1)
    expect(t1.exposure.state).toBe('unavailable')
    if (t1.exposure.state === 'unavailable') {
      expect(t1.exposure.reason).toContain('no tool exposure port')
    }
    await s1.close()

    const none = liveToolFixture({ injection: 'none' })
    const s2 = await openSession(none)
    const t2 = await attachTool(none, s2)
    expect(t2.exposure.state).toBe('unavailable')
    await s2.close()

    const mismatch = liveToolFixture({ transports: ['stdio'], portTransports: ['http'] })
    const s3 = await openSession(mismatch)
    const t3 = await attachTool(mismatch, s3)
    expect(t3.exposure.state).toBe('unavailable')
    if (t3.exposure.state === 'unavailable') {
      expect(t3.exposure.reason).toContain('transport')
    }
    await s3.close()
  })

  it('reports pending for session-start while live and exposed after re-attach', async () => {
    const f = liveToolFixture({ injection: 'session-start' })
    const session = await openSession(f)
    const { contributor, exposure: attached } = await attachTool(f, session, {
      name: 'scheduled',
    })
    expect(attached.state).toBe('pending')
    expect(f.exposure?.opens ?? []).toHaveLength(0)

    await session.detach()
    const resumed = await f.service.resumeSession(session.id)
    expect(resumed).toBe(session)
    const view = contributor.list(session.id)[0]
    expect(view?.exposure.state).toBe('exposed')
    expect(f.exposure?.opens).toHaveLength(1)
    expect(f.exposure?.publishedTools(session.id)[0]?.exposedName).toBeDefined()
    await session.close()
  })

  it('reports refresh-unverified for live injection and pending while detached', async () => {
    const f = liveToolFixture({ injection: 'live' })
    const session = await openSession(f)
    const { contributor, exposure: attached } = await attachTool(f, session, {
      name: 'livewire',
    })
    expect(attached.state).toBe('refresh-unverified')
    expect(f.runtime.endpointUpdates.length).toBeGreaterThan(0)

    await session.detach()
    const view = contributor.list(session.id)[0]
    expect(view?.exposure.state).toBe('pending')
    await session.close()
  })

  it('derives distinct exposed names for colliding sanitized contributor ids', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    await attachTool(f, session, { contributor: 'c.one', name: 'tool' })
    await attachTool(f, session, { contributor: 'c_one', name: 'tool' })
    const names = (f.exposure?.publishedTools(session.id) ?? []).map((t) => t.exposedName)
    expect(names).toHaveLength(2)
    expect(new Set(names).size).toBe(2)
    expect(names.some((n) => n.endsWith('_2'))).toBe(true)
    await session.close()
  })
})

describe('lifecycle edges', () => {
  it('rejects attach/detach/grant on a disposed contributor and no-ops revoke/list', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const contributor = f.service.tools.contributor(contributorId('c.edge'))
    const registration = contributor.register(
      { name: toolName('edge'), description: 'x', inputSchema: SCHEMA },
      async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    )
    await contributor.attach(session.id, registration.toolId)
    await contributor.dispose()

    await expect(contributor.attach(session.id, registration.toolId)).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    await expect(contributor.detach(session.id, registration.toolId)).rejects.toMatchObject({
      code: 'INVALID_STATE',
    })
    expectCode(() => contributor.grant(session.id, registration.toolId), 'INVALID_STATE')
    expect(contributor.list(session.id)).toEqual([])
    contributor.revoke(brandId<ToolGrantId>('grant-ghost'))
    await session.close()
  })

  it('resolves detach silently when the tool is not attached to the session', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, { name: 'detach-noop' })
    await contributor.detach(session.id, registration.toolId)
    await contributor.detach(session.id, registration.toolId)
    await session.close()
  })

  it('lists an empty view for sessions the authority does not know', async () => {
    const f = liveToolFixture()
    const contributor = f.service.tools.contributor(contributorId('c.lister'))
    contributor.register(
      { name: toolName('ghost-view'), description: 'x', inputSchema: SCHEMA },
      async () => ({ content: [] }),
    )
    expect(contributor.list(brandId<RuntimeSessionId>('no-such-session'))).toEqual([])
    await f.service.dispose()
  })

  it('treats repeated dispose as a no-op', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, { name: 'twice' })
    await registration.dispose()
    await registration.dispose()
    await contributor.dispose()
    await contributor.dispose()
    await session.close()
  })

  it('rejects attach/grant/detach for unknown tool ids and disposed registrations', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const contributor = f.service.tools.contributor(contributorId('c.ids'))
    const ghost = brandId<ContributedToolId>('c.ids/ghost#99')
    await expect(contributor.attach(session.id, ghost)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expectCode(() => contributor.grant(session.id, ghost), 'NOT_FOUND')
    await expect(contributor.detach(session.id, ghost)).rejects.toMatchObject({ code: 'NOT_FOUND' })

    const registration = contributor.register(
      { name: toolName('doomed'), description: 'x', inputSchema: SCHEMA },
      async () => ({ content: [] }),
    )
    await registration.dispose()
    // Disposal removes the record entirely, so the id is unknown afterwards.
    await expect(contributor.attach(session.id, registration.toolId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    expectCode(() => contributor.grant(session.id, registration.toolId), 'NOT_FOUND')
    await expect(contributor.detach(session.id, registration.toolId)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
    await session.close()
  })

  it('wraps schema compile failures as INVALID_INPUT', async () => {
    const f = makeFixture({
      capabilities: makeCapabilities({ injection: 'live', transports: ['http'] }),
      exposureTransports: ['http'],
      schemaValidator: {
        compile: () => {
          throw new Error('compiler exploded')
        },
      },
    })
    const session = await openSession(f)
    const contributor = f.service.tools.contributor(contributorId('c.compile'))
    expectCode(
      () =>
        contributor.register(
          { name: toolName('uncompilable'), description: 'x', inputSchema: SCHEMA },
          async () => ({ content: [] }),
        ),
      'INVALID_INPUT',
    )
    await session.close()
  })
})

describe('invoke edge cases', () => {
  it('aborts the handler signal immediately when the invoke signal is already aborted', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    let observedAborted: boolean | undefined
    const contributor = f.service.tools.contributor(contributorId('c.preabort'))
    const registration = contributor.register(
      { name: toolName('preaborted'), description: 'x', inputSchema: SCHEMA },
      async (_args, context) => {
        observedAborted = context.signal.aborted
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    )
    await contributor.attach(session.id, registration.toolId)
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)
    const controller = new AbortController()
    controller.abort()
    const result = await exposure.invoke(session.id, name, { value: 'x' }, { signal: controller.signal })
    expect(observedAborted).toBe(true)
    expect(result.isError).toBe(false)
    await session.close()
  })

  it('denies non-object arguments before schema validation', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    let handlerCalls = 0
    const { contributor, registration } = await attachTool(f, session, {
      name: 'strict-args',
      handler: async () => {
        handlerCalls += 1
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)
    for (const bad of [null, [1, 2], 'text']) {
      const result = await exposure.invoke(session.id, name, bad)
      expect(denialReason(result)).toBe('invalid-arguments')
    }
    expect(handlerCalls).toBe(0)
    expect(f.audits.filter((a) => a.outcome.kind === 'denied').length).toBeGreaterThanOrEqual(3)
    await session.close()
  })

  it('reports non-Error handler throws, passes structured content and descriptor fields through', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const contributor = f.service.tools.contributor(contributorId('c.results'))
    const failing = contributor.register(
      { name: toolName('throws-string'), description: 'x', inputSchema: SCHEMA },
      async () => {
        // oxlint-disable-next-line no-throw-literal -- non-Error throws must surface too
        throw 'plain failure'
      },
    )
    const rich = contributor.register(
      {
        name: toolName('rich'),
        description: 'x',
        inputSchema: SCHEMA,
        title: 'Rich Tool',
        outputSchema: { type: 'object' },
        annotations: { readOnly: true },
      },
      async () => ({
        content: [{ type: 'text' as const, text: 'ok' }],
        structuredContent: { answer: 42 },
      }),
    )
    await contributor.attach(session.id, failing.toolId)
    await contributor.attach(session.id, rich.toolId)
    contributor.grant(session.id, failing.toolId)
    contributor.grant(session.id, rich.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')

    const tools = exposure.publishedTools(session.id)
    const richDescriptor = tools.find((t) => t.exposedName.includes('rich'))
    expect(richDescriptor).toMatchObject({
      title: 'Rich Tool',
      outputSchema: { type: 'object' },
      annotations: { readOnly: true },
    })
    const failingName = tools.find((t) => t.exposedName.includes('throws'))?.exposedName
    const richName = richDescriptor?.exposedName
    expect(failingName).toBeDefined()
    expect(richName).toBeDefined()

    const failedResult = await exposure.invoke(session.id, failingName!, { value: 'x' })
    expect(failedResult.isError).toBe(true)
    expect(firstText(failedResult)).toContain('plain failure')
    expect(f.audits.some((a) => a.outcome.kind === 'failed')).toBe(true)

    const richResult = await exposure.invoke(session.id, richName!, { value: 'x' })
    expect(richResult.isError).toBe(false)
    expect(richResult.structuredContent).toEqual({ answer: 42 })
    await session.close()
  })

  it('keeps invoking normally when the audit callback throws', async () => {
    const f = makeFixture({
      capabilities: makeCapabilities({ injection: 'live', transports: ['http'] }),
      exposureTransports: ['http'],
      onAudit: () => {
        throw new Error('audit sink exploded')
      },
    })
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, { name: 'audited' })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)
    const result = await exposure.invoke(session.id, name, { value: 'x' })
    expect(result.isError).toBe(false)
    expect(
      f.host.logger.entries.some(
        (e) => e.level === 'warn' && e.message.includes('tool audit callback failed'),
      ),
    ).toBe(true)
    expect(f.audits.length).toBeGreaterThan(0)
    await session.close()
  })

  it('flips list().authorized false after grant exhaustion and expiry', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const { contributor, registration } = await attachTool(f, session, { name: 'budget' })
    contributor.grant(session.id, registration.toolId, { maxCalls: 1 })
    expect(contributor.list(session.id)[0]?.authorized).toBe(true)

    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)
    await exposure.invoke(session.id, name, { value: 'x' })
    expect(contributor.list(session.id)[0]?.authorized).toBe(false)

    contributor.grant(session.id, registration.toolId, { expiresAt: f.host.clock.now() - 1 })
    expect(contributor.list(session.id)[0]?.authorized).toBe(false)
    await session.close()
  })

  it('aborts an in-flight handler when its tool is detached mid-execution', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    const gate = deferred<ToolExecutionResult>()
    let started = false
    let observedAborted = false
    const { contributor, registration } = await attachTool(f, session, {
      name: 'midflight',
      handler: (_args, context) => {
        started = true
        context.signal.addEventListener(
          'abort',
          () => {
            observedAborted = true
          },
          { once: true },
        )
        return gate.promise
      },
    })
    contributor.grant(session.id, registration.toolId)
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')
    const name = onlyExposedName(f, session)
    const pending = exposure.invoke(session.id, name, { value: 'x' })
    await waitFor(() => started)

    await contributor.detach(session.id, registration.toolId)
    expect(observedAborted).toBe(true)
    gate.resolve({ content: [{ type: 'text', text: 'late' }] })
    const result = await pending
    expect(result.isError).toBe(false)
    await session.close()
  })
})

describe('endpoint lifecycle on failed attach', () => {
  /**
   * A service whose binding store always fails and whose runtime connect is
   * gated, so a tool can be attached while the session is still 'starting' —
   * the endpoint then opens inside createNative and must be closed on failure.
   */
  function setupFailingCreate() {
    const host = createTestHost()
    const bindings = new InMemoryBindingStore()
    bindings.putError = new RuntimeError('INTERNAL', 'disk full')
    const exposure = new TestToolExposure(['http'])
    const agent = testAgent()
    const runtime = new TestRuntime({
      id: brandId<RuntimeId>('test'),
      capabilities: makeCapabilities({ injection: 'live', transports: ['http'] }),
    })
    const gate = deferred<void>()
    const realConnect = runtime.connect.bind(runtime)
    runtime.connect = ((...args: Parameters<typeof realConnect>) =>
      gate.promise.then(() => realConnect(...args))) as typeof runtime.connect
    const service = createRuntimeService({
      runtimes: [runtime],
      agents: staticAgents([agent]),
      bindings,
      host,
      schemaValidator: createTestSchemaValidator(),
      toolExposure: exposure,
    })
    const contributor = service.tools.contributor(contributorId('c.create-leak'))
    const registration = contributor.register(
      { name: toolName('leak'), description: 'x', inputSchema: SCHEMA },
      async () => ({ content: [] }),
    )
    const sid = brandId<RuntimeSessionId>('sess-create-leak')
    return {
      host,
      exposure,
      agent,
      runtime,
      service,
      contributor,
      registration,
      sid,
      release: () => gate.resolve(),
    }
  }

  /**
   * A `prepareTools` hook that attaches the leak tool to the provisional
   * session: the service runs it after the provisional create is registered
   * (visible to the tool authority) and before the native connect — so it is
   * the deterministic seam where an endpoint gets opened for a session that is
   * still 'starting', no polling required.
   */
  function prepareLeakTool(f: ReturnType<typeof setupFailingCreate>) {
    return async (sessionId: RuntimeSessionId) => {
      await f.contributor.attach(sessionId, f.registration.toolId)
    }
  }

  it('closes the endpoint opened for a create that fails at binding persist', async () => {
    const f = setupFailingCreate()
    const pending = f.service.createSession({
      agentId: f.agent.id,
      cwd: '/w',
      sessionId: f.sid,
      prepareTools: prepareLeakTool(f),
    })
    f.release()
    await expect(pending).rejects.toMatchObject({ code: 'INTERNAL' })

    expect(f.exposure.opens).toHaveLength(1)
    expect(f.exposure.closedHandles).toHaveLength(1)
    expect(f.exposure.currentHandle(f.sid)?.closed).toBe(true)
    expect(f.runtime.nativeCloses).toHaveLength(1)
    expect(f.runtime.liveConnections).toBe(0)
    expect(f.runtime.liveSessions).toBe(0)
  })

  it('logs and continues when closing the leaked endpoint fails', async () => {
    const f = setupFailingCreate()
    f.exposure.closeError = new Error('endpoint close boom')
    const pending = f.service.createSession({
      agentId: f.agent.id,
      cwd: '/w',
      sessionId: f.sid,
      prepareTools: prepareLeakTool(f),
    })
    f.release()
    await expect(pending).rejects.toMatchObject({ code: 'INTERNAL' })

    expect(f.host.logger.entries.some((e) => e.level === 'warn' && e.message.includes('endpoint'))).toBe(true)
    expect(f.runtime.liveConnections).toBe(0)
    expect(f.runtime.liveSessions).toBe(0)
  })

  it('closes the endpoint opened for a resume that fails', async () => {
    const f = liveToolFixture()
    const session = await openSession(f)
    await attachTool(f, session, { name: 'resume-leak' })
    const exposure = f.exposure
    if (exposure === undefined) throw new Error('no exposure')

    await session.detach()
    const opensAtDetach = exposure.opens.length
    const closesAtDetach = exposure.closedHandles.length
    f.runtime.resumeFailure = 'RUNTIME_START_FAILED'
    const events = collectEvents(session)
    await session.submit([{ type: 'text', text: 'wake' }])
    await waitFor(() => events.some((e) => e.event.type === 'turn.ended'))

    expect(session.snapshot().state).toBe('detached')
    // The failed resume opened one endpoint and closed it again — no leak.
    expect(exposure.opens).toHaveLength(opensAtDetach + 1)
    expect(exposure.closedHandles).toHaveLength(closesAtDetach + 1)
    expect(exposure.currentHandle(session.id)?.closed).toBe(true)
    expect(f.runtime.liveConnections).toBe(0)
    expect(f.runtime.liveSessions).toBe(0)
    await session.close()
  })
})

it('resets only a previously sent tool-only prompt, including after a blank refresh', async () => {
  const f = makeFixture({
    capabilities: makeCapabilities({
      session: { systemPromptAppend: { supported: true } },
      injection: 'session-start',
      transports: ['http'],
    }),
    exposureTransports: ['http'],
  })
  const contributor = f.service.tools.contributor(contributorId('guide'))
  const { toolId } = contributor.register(
    { name: toolName('task'), description: 'task', sessionInstructions: 'Use task.', inputSchema: SCHEMA },
    async () => ({ content: [] }),
  )
  const resets: boolean[] = []
  f.runtime.onResume = (request) => {
    resets.push(request.clearInstructions === true)
  }
  try {
    const fresh = await f.service.createSession({ agentId: f.agent.id, cwd: '/w' })
    await fresh.detach()
    await f.service.resumeSession(fresh.id)
    expect(resets).toEqual([false])
    const session = await f.service.createSession({ agentId: f.agent.id, cwd: '/w' })
    await contributor.attach(session.id, toolId)
    await session.refreshBlankSession()
    expect((await f.service.getBinding(session.id))?.toolGuidanceSent).toBe(true)
    await contributor.detach(session.id, toolId)
    await session.detach()
    await f.service.resumeSession(session.id)
    expect(resets).toEqual([false, true])
    expect(f.runtime.resumedSessions.at(-1)?.instructions).toBeUndefined()
  } finally {
    await f.service.dispose()
  }
})

it('appends tool guidance only for exposed tools and keeps the original session prefix', async () => {
  const f = makeFixture({
    capabilities: makeCapabilities({
      session: { systemPromptAppend: { supported: true } },
      injection: 'live',
      transports: ['http'],
    }),
    exposureTransports: ['http'],
  })
  const contributor = f.service.tools.contributor(contributorId('guide'))
  const { toolId } = contributor.register(
    { name: toolName('task'), description: 'task', sessionInstructions: 'Use task.', inputSchema: SCHEMA },
    async () => ({ content: [] }),
  )
  const instructions = { version: 'v1', text: 'Stable prefix.' }
  const session = await f.service.createSession({
    agentId: f.agent.id,
    cwd: '/w',
    instructions,
    prepareTools: async (id) => {
      await contributor.attach(id, toolId)
    },
  })
  expect(f.runtime.createdSessions[0]?.instructions?.text).toBe('Stable prefix.\nUse task.')
  await session.detach()
  await session.submit([{ type: 'text', text: 'next' }])
  await session.whenIdle()
  expect(f.runtime.resumedSessions[0]?.instructions?.text).toBe('Stable prefix.\nUse task.')
  await contributor.detach(session.id, toolId)
  await session.detach()
  await session.submit([{ type: 'text', text: 'again' }])
  await session.whenIdle()
  expect(f.runtime.resumedSessions[1]?.instructions).toEqual(instructions)
  await f.service.dispose()
})
