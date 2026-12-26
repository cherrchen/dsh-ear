import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createAcpRuntime } from '@dsh-ear/adapter-acp'
import { brandId } from '@dsh-ear/contracts'
import type { AgentDefinition, AgentDefinitionId } from '@dsh-ear/contracts'
import { createRuntimeService } from '@dsh-ear/core'
import { InMemoryBindingStore, createTestHost, staticAgents } from '@dsh-ear/testing'
import { createMcpToolExposure } from '@dsh-ear/tool-bridge-mcp'
import { createSchemaValidator } from '../../packages/plugin/src/schema-validator.ts'
import { instructions, runtimeConsumer } from '../fixtures/runtime-consumer/index.ts'

const fixture = fileURLToPath(
  new URL('../../packages/adapter-acp/test/fixtures/fixture-agent.mjs', import.meta.url),
)
const agentId = brandId<AgentDefinitionId>('consumer-fixture')

function harness(scenario: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'runtime-consumer-'))
  const log = join(cwd, 'wire.jsonl')
  const bindings = new InMemoryBindingStore()
  const host = createTestHost()
  function boot() {
    const runtime = createAcpRuntime()
    const agent: AgentDefinition = {
      id: agentId,
      runtimeId: runtime.id,
      displayName: 'Consumer fixture',
      launch: {
        command: process.execPath,
        args: [fixture],
        env: {
          FIXTURE_SCENARIO: `mcp,${scenario}`,
          FIXTURE_SESSION_STORE: join(cwd, 'sessions.json'),
          FIXTURE_MCP_LOG: log,
          FIXTURE_INSTRUCTIONS: instructions.text,
        },
      },
    }
    return createRuntimeService({
      runtimes: [runtime],
      agents: staticAgents([agent]),
      bindings,
      host,
      toolExposure: createMcpToolExposure(),
      schemaValidator: createSchemaValidator(),
    })
  }
  let service = boot()
  onTestFinished(async () => {
    await service.dispose()
    rmSync(cwd, { recursive: true, force: true })
  })
  return {
    lateTools: () => runtimeConsumer(service).createWithLateTools(agentId, cwd),
    create: () => runtimeConsumer(service).create(agentId, cwd),
    async restart() {
      await service.dispose()
      service = boot()
      return runtimeConsumer(service)
    },
    evidence: () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line): Record<string, unknown> => JSON.parse(line)),
  }
}

it('adds tools before the first prompt, preserving model selection and the new binding', async () => {
  const h = harness('resume,instructions,config')
  const { session, submit, calls } = await h.lateTools()
  const original = session.snapshot().binding
  await session.setConfigOption('model', 'smart')
  await session.refreshBlankSession()
  expect(session.configOptions()).toContainEqual(
    expect.objectContaining({ id: 'model', currentValue: 'smart' }),
  )
  const replacement = session.snapshot().binding
  expect(replacement.sessionId).toBe(original.sessionId)
  expect(replacement.externalSessionId).not.toBe(original.externalSessionId)
  await submit('first')
  await session.whenIdle()
  expect(calls).toHaveLength(1)
  await expect(session.refreshBlankSession()).rejects.toMatchObject({ code: 'INVALID_STATE' })
  const resumed = await (await h.restart()).resume(session.id)
  expect(resumed.session.snapshot().binding.externalSessionId).toBe(replacement.externalSessionId)
})

async function exerciseBeforeRestart(h: ReturnType<typeof harness>) {
  const { session, events, submit, calls, aborted, grantId, toolId } = await h.create()
  const { externalSessionId } = session.snapshot().binding
  expect(externalSessionId).toBeTruthy()
  expect(session.snapshot().execution).toBe('idle')
  const first = await submit('first')
  await session.whenIdle()
  expect(calls).toMatchObject([{ sessionId: session.id, toolId, grantId, executionId: expect.any(String) }])
  expect(calls[0]?.signal.aborted).toBe(false)
  expect(events.every((e, i) => e.sessionId === session.id && e.seq === events[0]!.seq + i)).toBe(true)
  const turnId = first.turnId
  expect(turnId).toBeDefined()
  const call = { id: 'mcp-consumer__echo', status: 'in-progress', rawInput: { value: 'first' } }
  expect(events.map(({ event }) => event).filter((event) => event.type !== 'session.state')).toMatchObject([
    { type: 'turn.started', turnId, inputIds: [first.inputId] },
    { type: 'tool.observed', turnId, call },
    { type: 'tool.observed', turnId, call: { ...call, status: 'completed', rawOutput: { echo: 'first' } } },
    { type: 'message.delta', turnId, role: 'assistant', content: { type: 'text', text: 'mcp-result:first' } },
    { type: 'turn.ended', turnId, outcome: { kind: 'completed' } },
  ])

  const held = await submit('hold')
  await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 5_000 })
  expect(session.snapshot().execution).toBe('running')
  expect(calls[1]?.signal.aborted).toBe(false)
  expect((await submit('discard')).disposition).toBe('queued')
  session.requestCancel({ clearQueue: true })
  expect(session.snapshot()).toMatchObject({ execution: 'cancel-requested', queued: [] })
  // No second cancel() call: requestCancel must initiate cancellation itself.
  await session.whenIdle()
  expect(session.snapshot().execution).toBe('confirmed')
  expect(aborted).toEqual([calls[1]])
  expect(calls[1]?.signal.aborted).toBe(true)
  expect(h.evidence().filter(({ event }) => event === 'cancel' || event === 'mcp-stop')).toMatchObject([
    { event: 'mcp-stop', sessionId: externalSessionId, stopReason: 'end_turn' },
    { event: 'cancel', sessionId: externalSessionId },
    { event: 'mcp-stop', sessionId: externalSessionId, stopReason: 'cancelled' },
  ])
  const next = await submit('next')
  await session.whenIdle()
  expect(events.map(({ event }) => event).filter((event) => event.type === 'turn.ended')).toMatchObject([
    { turnId, outcome: { kind: 'completed' } },
    { turnId: held.turnId, outcome: { kind: 'cancelled' } },
    { turnId: next.turnId, outcome: { kind: 'completed' } },
  ])
  expect(session.snapshot().binding.externalSessionId).toBe(externalSessionId)
  expect(calls).toHaveLength(3)
  expect(calls[2]).toMatchObject({ sessionId: session.id, toolId, grantId })
  expect(h.evidence().filter(({ event }) => event === 'mcp-call')).toMatchObject([
    { sessionId: externalSessionId, text: 'first', isError: false },
    { sessionId: externalSessionId, isError: true },
    { sessionId: externalSessionId, text: 'next', isError: false },
  ])
  return { id: session.id, grantId, externalSessionId, wireLength: h.evidence().length }
}

it.each(['resume', 'load'])(
  'first-turn tool → confirmed cancellation → next turn → cold %s → fresh grant → cached call refused',
  async (strategy) => {
    const h = harness(`${strategy},instructions,cancel-honor`)
    const { id, grantId, externalSessionId, wireLength } = await exerciseBeforeRestart(h)

    const consumer = await h.restart()
    const resumed = await consumer.resume(id)
    expect(resumed.session.id).toBe(id)
    expect(resumed.session.snapshot().state).toBe('detached')
    expect(resumed.grantId).not.toBe(grantId)
    await resumed.submit('after')
    await resumed.session.whenIdle()
    expect(resumed.session.snapshot().binding).toMatchObject({
      resumeStrategy: strategy,
      externalSessionId,
      instructionsVersion: instructions.version,
    })
    expect(resumed.calls).toMatchObject([{ sessionId: id, toolId: resumed.toolId, grantId: resumed.grantId }])
    expect(resumed.events.some((e) => e.replay && e.event.type === 'message.delta')).toBe(strategy === 'load')
    const wire = h.evidence()
    expect(wire.filter(({ event }) => event === 'instructions')).toMatchObject([
      { method: 'new', sessionId: externalSessionId },
      { method: strategy, sessionId: externalSessionId },
    ])
    const connections = wire.filter(({ event }) => event === 'mcp-connect')
    expect(connections).toHaveLength(2)
    expect(connections[1]?.target).not.toBe(connections[0]?.target)
    resumed.revoke()
    await resumed.submit('cached')
    await resumed.session.whenIdle()
    expect(
      h
        .evidence()
        .slice(wireLength)
        .filter(({ event }) => event === 'mcp-call'),
    ).toMatchObject([
      { sessionId: externalSessionId, text: 'after', isError: false },
      { sessionId: externalSessionId, text: 'tool call denied: grant-revoked', isError: true },
    ])
    expect(resumed.calls).toHaveLength(1)
  },
)

it('refuses a mismatched instruction version before lazy reattachment', async () => {
  const h = harness('resume,instructions')
  const { session } = await h.create()
  const consumer = await h.restart()
  await expect(consumer.resume(session.id, 'v2')).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(h.evidence().filter(({ event }) => event === 'instructions')).toMatchObject([{ method: 'new' }])
})

it('fails closed if the agent does not advertise system instructions', async () => {
  await expect(harness('resume').create()).rejects.toMatchObject({ code: 'UNSUPPORTED' })
})
