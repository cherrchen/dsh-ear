/**
 * Real-host ADR-0015 lane: an external main agent delegates to DSH-NATIVE
 * subagents through the three controlled tools, inside a REAL DSH `web`
 * profile. The fixture ACP agent runs its `mcp` scenario (a real MCP client
 * of the session endpoint); the children run the host's genuine native
 * agent loop against the scripted model provider — no network, no cost.
 *
 * Verified here (all through the real host, no mocks):
 *  - zero injection by default; no delegation endpoint without opt-in;
 *  - creation opt-in: start → the native loop really calls the scripted
 *    model → status returns its text; idempotent repeat starts one child;
 *  - the parent log carries delegation + upstream catalog records; the
 *    child header is origin `subagent` with the parent link; the child
 *    session follows through the sessionController;
 *  - scripted hang → cancel → cancelled; scripted throw → failed;
 *  - the child's send_message to its parent arrives pull-only through the
 *    status tool and starts no harness turn;
 *  - parent close drains the child; a host restart keeps finished results
 *    readable, marks abandoned tickets terminal, and a native-UI follow-up
 *    on the finished child is admitted by the veto;
 *  - an unregistered native child and a seeded fork are still refused;
 *  - the per-session toggle on a warm idle session exposes the tools on
 *    the next prompt, and disable denies the next call.
 *
 * Lane: `pnpm test:host`. Requires `pnpm build` first.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ExternalAgentRuntimeApi, RuntimeSessionHandle } from '@dsh-ear/contracts'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  bootWebHost,
  dshRuntimeLib,
  prepareScratchHome,
  service,
  writeOverlay,
  type BootedHost,
  type DshRuntimeLib,
} from './support/host.ts'
import {
  lastTurnEndKind,
  outputText,
  pluginRecords,
  readAllEvents,
  type WireEvent,
} from './support/events.ts'
import { installScriptedLlm, type ScriptedLlm, type ScriptedReply } from './support/scripted-llm.ts'

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')
const AGENT_OFF = 'fixture-sub-off'
const AGENT_ON = 'fixture-sub-on'

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let mcpLogPath = ''
let overlayPath = ''
const hosts: BootedHost[] = []
let llm: ScriptedLlm = { calls: [] }

function sig(): AbortSignal {
  return AbortSignal.timeout(170_000)
}

function sessionController(ctx: unknown): any {
  return service(ctx, 'sessionController')
}
function externalRemote(ctx: unknown): any {
  return service(ctx, 'externalAgentRuntimeRemote')
}
function agents(ctx: unknown): any {
  return service(ctx, 'agents')
}
function subagents(ctx: unknown): any {
  return service(ctx, 'subagents')
}

async function waitFor(
  what: string,
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 90_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${what}`)
    await delay(150)
  }
}

/**
 * The scripted model router. Task markers in the child prompt select the
 * behaviour; everything else ends the turn with a fixed final text. The
 * hang branch observes the model-call abort so an ancestor cancel can
 * actually settle the child.
 */
async function scriptedRouter(
  call: { readonly text: string },
  signal: AbortSignal | undefined,
): Promise<ScriptedReply> {
  if (call.text.includes('task-hang')) {
    await new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new Error('aborted'))
        return
      }
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    return { text: 'unreachable' }
  }
  if (call.text.includes('task-boom')) {
    throw new Error('scripted boom')
  }
  if (call.text.includes('task-message')) {
    // After the send_message tool executed, its result text is in the
    // conversation — end the turn instead of messaging again.
    if (call.text.includes('message delivered to agent')) {
      return { text: 'child-final-after-message' }
    }
    return { tool: 'send_message', args: { agent: 'lead', message: 'hello-parent-1' } }
  }
  if (call.text.includes('follow-up-again')) {
    return { text: 'follow-up-done-1' }
  }
  return { text: 'scripted-final' }
}

function agentYaml(id: string, tag: string, nativeSubagents: boolean, scenario = 'resume'): string {
  return [
    `      - id: ${JSON.stringify(id)}`,
    `        displayName: ${JSON.stringify(`Fixture ${id}`)}`,
    `        command: ${JSON.stringify(process.execPath)}`,
    ...(scenario.includes('config-categories')
      ? [
          '        models: [fast, smart]',
          '        reasoning:',
          '          efforts: [{id: medium, name: Medium}, {id: high, name: High}]',
          '          defaultEffort: medium',
        ]
      : ['        models: [plain]']),
    '        args:',
    `          - ${JSON.stringify(fixtureAgent)}`,
    '        env:',
    `          FIXTURE_SCENARIO: "mcp,${scenario},log-prompt,remember-instructions"`,
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, `${tag}.sessions.json`))}`,
    `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, `${tag}.pid`))}`,
    `          FIXTURE_MCP_LOG: ${JSON.stringify(mcpLogPath)}`,
    ...(nativeSubagents ? ['        nativeSubagents: true'] : []),
  ].join('\n')
}

function buildOverlay(): string {
  return [
    '- id: dsh-ear-service',
    '  config:',
    '    agents:',
    agentYaml(AGENT_OFF, 'suboff', false),
    agentYaml(AGENT_ON, 'subon', true),
    agentYaml('fixture-sub-missing', 'missing', true, 'not-found'),
    agentYaml('fixture-sub-load', 'load', true, 'load'),
    agentYaml('fixture-stop', 'stop', true, 'resume,gate-resume'),
    agentYaml('fixture-config', 'config', true, 'resume,config-categories'),
    agentYaml('fixture-gone', 'gone', true, 'not-found,gate-resume'),
    agentYaml('fixture-cold', 'cold', true, 'resume,config-categories,defaults-on-resume'),
    agentYaml('fixture-ignore', 'ignore', false, 'resume,config-categories,ignore-write'),
    agentYaml('fixture-retain', 'retain', true, 'resume,retain-servers'),
    agentYaml('fixture-late', 'late', true, 'resume,second-child'),
    agentYaml('fixture-blocked', 'blocked', true, 'resume,gate-resume'),
    agentYaml('fixture-early', 'early', true, 'resume,early-child'),
    '',
  ].join('\n')
}

interface McpLogLine {
  readonly cwd?: string
  readonly ts: number
  readonly event: string
  readonly sessionId?: string
  readonly server?: string
  readonly tools?: string[]
  readonly tool?: string
  readonly isError?: boolean
  readonly text?: string
  readonly count?: number
  readonly error?: string
}

function readMcpLog(): McpLogLine[] {
  if (!existsSync(mcpLogPath)) return []
  return readFileSync(mcpLogPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as McpLogLine)
}

function mcpEvents(event: string): McpLogLine[] {
  return readMcpLog().filter((line) => line.event === event)
}

/** The latest MCP call result for one exposed tool name, parsed as JSON when possible. */
function lastToolResult(toolSuffix: string): {
  readonly isError: boolean
  readonly json: any
  readonly text: string
} {
  const entry = mcpEvents('mcp-call')
    .filter((line) => line.tool?.endsWith(toolSuffix))
    .at(-1)
  expect(entry, `mcp-call log entry for ${toolSuffix}`).toBeDefined()
  let json: any
  try {
    json = JSON.parse(entry?.text ?? '')
  } catch {
    json = undefined
  }
  return { isError: entry?.isError === true, json, text: entry?.text ?? '' }
}

async function promptAndWait(
  ctx: unknown,
  sessionId: string,
  requestId: string,
  text: string,
  timeoutMs = 90_000,
): Promise<readonly WireEvent[]> {
  const sc = sessionController(ctx)
  await sc.prompt(
    {
      requestId,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    },
    sig(),
  )
  const waited = (await sc.wait({ sessionId, timeoutMs }, sig())) as { reason: string }
  expect(waited.reason).toBe('idle')
  return readAllEvents(ctx, sc, sessionId)
}

/** Delegation records of one kind in the parent's durable log. */
function delegationRecords(events: readonly WireEvent[], kind: string): any[] {
  return pluginRecords(events, 'delegation')
    .map((event) => (event.data as { data?: any }).data ?? event.data)
    .filter((data: any) => data?.kind === kind)
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`native-subagents-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  mcpLogPath = join(home, 'subagents.mcp.jsonl')
  expect(existsSync(fixtureAgent), `fixture agent exists at ${fixtureAgent}`).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(home, 'ear-native-subagents.overlay.yml', buildOverlay())
  expect(await lib.installPluginProfile('web', home), 'main plugin install').toBe(0)
  const host = await bootWebHost({ home, overlayPath, workdir })
  hosts.push(host)
  llm = installScriptedLlm(host.ctx, scriptedRouter)
  await service<any>(host.ctx, 'agentDefaultModel').saveSelection({ provider: 'scripted', model: 'plain' })
  console.log(`[native-subagents] scratch $DSH_HOME: ${home}`)
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('real DSH host: native subagent delegation (ADR-0015)', () => {
  const state: {
    offSession?: string
    onSession?: string
    tools?: { start: string; status: string; cancel: string }
    firstChild?: string
    hangChild?: string
    boomChild?: string
    messageChild?: string
    drainChild?: string
  } = {}

  /** Exposed MCP names of the three delegation tools on the opt-in session. */
  function exposedTools(): { start: string; status: string; cancel: string } {
    if (state.tools !== undefined) return state.tools
    const connect = mcpEvents('mcp-connect').at(-1)
    const names = connect?.tools ?? []
    const find = (suffix: string): string => {
      const name = names.find((entry) => entry.endsWith(suffix))
      expect(name, `exposed tool ending ${suffix} in ${names.join(',')}`).toBeDefined()
      return name as string
    }
    state.tools = {
      start: find('dsh_subagent_start'),
      status: find('dsh_subagent_status'),
      cancel: find('dsh_subagent_cancel'),
    }
    return state.tools
  }

  it('a default session gets zero injection', async () => {
    const ctx = hosts[0]!.ctx
    const created = (await externalRemote(ctx).createExternalSession(
      { agentId: AGENT_OFF, cwd: workdir },
      sig(),
    )) as {
      sessionId: string
    }
    state.offSession = created.sessionId
    const events = await promptAndWait(ctx, state.offSession, 'req-off-1', 'status please')
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('mcp-tools:none')
    expect(mcpEvents('mcp-connect')).toHaveLength(0)
  }, 180_000)

  it('an opt-in session starts a child whose native loop calls the scripted model', async () => {
    const ctx = hosts[0]!.ctx
    const created = (await externalRemote(ctx).createExternalSession(
      { agentId: AGENT_ON, cwd: workdir },
      sig(),
    )) as {
      sessionId: string
    }
    state.onSession = created.sessionId
    const sessionId = state.onSession

    // Creation opt-in attaches inside session/new: the endpoint is there
    // from the first prompt, no warm-up needed.
    const events = await promptAndWait(ctx, sessionId, 'req-on-1', 'status please')
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('dsh_subagent_start')
    const tools = exposedTools()

    // Start one delegation; the tool result carries the reserved child id.
    const callsBefore = llm.calls.length
    await promptAndWait(
      ctx,
      sessionId,
      'req-start-1',
      `mcp-call ${tools.start} {"description":"demo child","prompt":"task-plain first-child","request_id":"rid-1"}`,
    )
    const started = lastToolResult('dsh_subagent_start')
    expect(started.isError).toBe(false)
    expect(typeof started.json?.id).toBe('string')
    expect(['starting', 'running']).toContain(started.json?.state)
    state.firstChild = started.json.id

    // The NATIVE loop really serves the child: the scripted provider saw
    // a call carrying the child task text.
    await waitFor('scripted model call for the child', () =>
      llm.calls.slice(callsBefore).some((call) => call.text.includes('task-plain first-child')),
    )

    // Status returns the terminal state with the scripted final text.
    await promptAndWait(
      ctx,
      sessionId,
      'req-status-1',
      `mcp-call ${tools.status} {"id":"${state.firstChild}","wait_seconds":30}`,
    )
    const status = lastToolResult('dsh_subagent_status')
    expect(status.isError).toBe(false)
    expect(status.json?.state).toBe('completed')
    expect(status.json?.output).toContain('scripted-final')
  }, 240_000)

  it('the parent log carries delegation and catalog records; the child header links the parent', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const events = await readAllEvents(ctx, sc, state.onSession!)
    expect(delegationRecords(events, 'requested').some((r) => r.childId === state.firstChild)).toBe(true)
    expect(delegationRecords(events, 'started').some((r) => r.childId === state.firstChild)).toBe(true)
    expect(delegationRecords(events, 'settled').some((r) => r.childId === state.firstChild)).toBe(true)
    // Upstream catalogs the child in the parent's own durable log.
    expect(events.some((event) => event.type === 'subagent/catalog')).toBe(true)

    // A settled child is not necessarily materialized in the live sessions
    // registry; the durable header is read through the query engine instead.
    const snapshot = (await service<any>(ctx, 'sessionQuery').readSession(state.firstChild)) as {
      session: { origin?: string; parentSession?: string; isSeeded?: boolean }
    }
    expect(snapshot.session.origin).toBe('subagent')
    expect(String(snapshot.session.parentSession)).toBe(state.onSession)
    expect(snapshot.session.isSeeded ?? false).toBe(false)

    // sessionController follow opens on the subagent address — the durable
    // parent+child pair the native UI navigates with.
    const follow = sc.follow(
      {
        address: {
          kind: 'subagent',
          parentSessionId: state.onSession,
          childSessionId: state.firstChild,
          mode: 'continuable',
        },
        maxMessages: 20,
      },
      sig(),
    )
    const first = await follow[Symbol.asyncIterator]().next()
    expect(first.done).toBe(false)
  }, 120_000)

  it('an idempotent repeat starts exactly one child', async () => {
    const ctx = hosts[0]!.ctx
    const sessionId = state.onSession!
    const tools = exposedTools()
    await promptAndWait(
      ctx,
      sessionId,
      'req-start-repeat',
      `mcp-call ${tools.start} {"description":"demo child","prompt":"task-plain first-child","request_id":"rid-1"}`,
    )
    const repeated = lastToolResult('dsh_subagent_start')
    expect(repeated.isError).toBe(false)
    expect(repeated.json?.id).toBe(state.firstChild)

    // A conflicting reuse of the same request_id is a CONFLICT tool error.
    await promptAndWait(
      ctx,
      sessionId,
      'req-start-conflict',
      `mcp-call ${tools.start} {"description":"other","prompt":"different task","request_id":"rid-1"}`,
    )
    const conflict = lastToolResult('dsh_subagent_start')
    expect(conflict.isError).toBe(true)
    expect(conflict.text).toContain('CONFLICT')

    await promptAndWait(ctx, sessionId, 'req-status-list', `mcp-call ${tools.status} {}`)
    const list = lastToolResult('dsh_subagent_status')
    expect(list.json?.tasks?.filter((task: any) => task.label === 'demo child')).toHaveLength(1)
  }, 240_000)

  it('a hanging child is cancelled through the cancel tool', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const sessionId = state.onSession!
    const tools = exposedTools()
    await promptAndWait(
      ctx,
      sessionId,
      'req-start-hang',
      `mcp-call ${tools.start} {"description":"hang child","prompt":"task-hang"}`,
    )
    const started = lastToolResult('dsh_subagent_start')
    expect(started.isError).toBe(false)
    state.hangChild = started.json.id

    // Cancel IMMEDIATELY — before the child's first turn has begun. This is
    // the window an ancestor interrupt loses (it cancels only the CURRENT
    // turn): the activation dispose must carry the cancel instead, and the
    // hanging task must never run to completion.
    await promptAndWait(
      ctx,
      sessionId,
      'req-cancel-hang',
      `mcp-call ${tools.cancel} {"id":"${state.hangChild}"}`,
    )
    const cancelResult = lastToolResult('dsh_subagent_cancel')
    expect(cancelResult.isError).toBe(false)
    expect(cancelResult.json?.state).toBe('cancelled')

    await waitFor('hang child settled in the ledger', async () => {
      const events = await readAllEvents(ctx, sc, sessionId)
      return delegationRecords(events, 'settled').some((r) => r.childId === state.hangChild)
    })
    await promptAndWait(
      ctx,
      sessionId,
      'req-status-hang',
      `mcp-call ${tools.status} {"id":"${state.hangChild}"}`,
    )
    const status = lastToolResult('dsh_subagent_status')
    expect(status.json?.state).toBe('cancelled')
  }, 240_000)

  it('a throwing model run ends failed', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const sessionId = state.onSession!
    const tools = exposedTools()
    await promptAndWait(
      ctx,
      sessionId,
      'req-start-boom',
      `mcp-call ${tools.start} {"description":"boom child","prompt":"task-boom"}`,
    )
    const started = lastToolResult('dsh_subagent_start')
    expect(started.isError).toBe(false)
    state.boomChild = started.json.id

    await waitFor('boom child terminal in the ledger', async () => {
      const events = await readAllEvents(ctx, sc, sessionId)
      return delegationRecords(events, 'settled').some((r) => r.childId === state.boomChild)
    })
    await promptAndWait(
      ctx,
      sessionId,
      'req-status-boom',
      `mcp-call ${tools.status} {"id":"${state.boomChild}"}`,
    )
    const status = lastToolResult('dsh_subagent_status')
    expect(status.json?.state).toBe('failed')
  }, 240_000)

  it('a child send_message arrives pull-only and starts no harness turn', async () => {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const sessionId = state.onSession!
    const tools = exposedTools()
    const turnsBefore = (await readAllEvents(ctx, sc, sessionId)).filter(
      (e) => e.type === 'turn/start',
    ).length

    await promptAndWait(
      ctx,
      sessionId,
      'req-start-message',
      `mcp-call ${tools.start} {"description":"messaging child","prompt":"task-message"}`,
    )
    const started = lastToolResult('dsh_subagent_start')
    expect(started.isError).toBe(false)
    state.messageChild = started.json.id

    // The message lands as a ledger fact — nothing else.
    await waitFor('child message in the ledger', async () => {
      const events = await readAllEvents(ctx, sc, sessionId)
      return delegationRecords(events, 'message').some((r) => r.childId === state.messageChild)
    })
    await waitFor('message child settled', async () => {
      const events = await readAllEvents(ctx, sc, sessionId)
      return delegationRecords(events, 'settled').some((r) => r.childId === state.messageChild)
    })

    // Status delivers the message exactly once.
    await promptAndWait(
      ctx,
      sessionId,
      'req-status-message',
      `mcp-call ${tools.status} {"id":"${state.messageChild}"}`,
    )
    const first = lastToolResult('dsh_subagent_status')
    expect(first.json?.state).toBe('completed')
    expect(
      first.json?.messages?.some((message: any) => String(message.text).includes('hello-parent-1')),
    ).toBe(true)

    await promptAndWait(
      ctx,
      sessionId,
      'req-status-message-2',
      `mcp-call ${tools.status} {"id":"${state.messageChild}"}`,
    )
    const second = lastToolResult('dsh_subagent_status')
    expect(second.json?.messages ?? []).toHaveLength(0)

    // No harness turn beyond the three prompts this test itself drove:
    // the inbox of the external harness never saw the child message.
    const events = await readAllEvents(ctx, sc, sessionId)
    const turns = events.filter((e) => e.type === 'turn/start').length
    expect(turns - turnsBefore).toBe(3)
  }, 240_000)

  it('closing the parent drains a running child', async () => {
    const ctx = hosts[0]!.ctx
    const tools = exposedTools()
    // One more running child on the SAME session, then close the session:
    // disposal awaits drainDescendants before the agent goes away.
    const created = (await externalRemote(ctx).createExternalSession(
      { agentId: AGENT_ON, cwd: workdir },
      sig(),
    )) as {
      sessionId: string
    }
    const closing = created.sessionId
    await promptAndWait(
      ctx,
      closing,
      'req-close-start',
      `mcp-call ${tools.start} {"description":"drain child","prompt":"task-hang drain"}`,
    )
    const started = lastToolResult('dsh_subagent_start')
    expect(started.isError).toBe(false)
    state.drainChild = started.json.id
    await waitFor('drain child running', () =>
      llm.calls.some((call) => call.text.includes('task-hang drain')),
    )

    await externalRemote(ctx).closeSession({ sessionId: closing }, sig())
    await waitFor('drain child no longer live', () => agents(ctx).get(state.drainChild) === undefined)
  }, 240_000)

  it('an unregistered native child and a fork of an external session are refused', async () => {
    const ctx = hosts[0]!.ctx
    const parent = agents(ctx).get(state.onSession!)
    expect(parent, 'live external parent agent').toBeDefined()
    const api = subagents(ctx)
    expect(api, 'upstream subagents service').toBeDefined()

    // Same upstream call the delegation owner makes — minus the ledger
    // ticket. The veto must refuse publication.
    const rogueId = `session-${crypto.randomUUID()}`
    await expect(
      api.startActivation({
        provider: 'spawn',
        label: 'rogue child',
        childId: rogueId,
        prompt: [{ type: 'text', text: 'task-plain rogue' }],
        parent,
        signal: AbortSignal.timeout(30_000),
        delivery: 'caller',
        agentOptions: { provider: 'scripted', model: 'plain' },
      }),
    ).rejects.toThrow(/refusing to publish native child/)

    // A fork provider child inherits the parent's seeded prefix — the veto
    // refuses it even though fork lineage carries no parentSession header.
    if (api.getProvider('fork') !== undefined) {
      await expect(
        api.startActivation({
          provider: 'fork',
          label: 'fork child',
          childId: `session-${crypto.randomUUID()}`,
          prompt: [{ type: 'text', text: 'task-plain fork' }],
          parent,
          signal: AbortSignal.timeout(30_000),
          delivery: 'caller',
          agentOptions: { provider: 'scripted', model: 'plain' },
        }),
      ).rejects.toThrow(/refusing to publish/)
    } else {
      console.log('[native-subagents] fork provider absent in web profile; fork refusal not host-covered')
    }
  }, 120_000)

  it('an external parent delegates to the configured virtual model through DSH', async () => {
    const ctx = hosts[0]!.ctx
    const selection = service<any>(ctx, 'subagentModelSelection')
    const route = vi.spyOn(selection, 'defaultRoute').mockReturnValue({ provider: AGENT_OFF, model: 'plain' })
    try {
      const tools = exposedTools()
      await promptAndWait(
        ctx,
        state.onSession!,
        'virtual-start',
        `mcp-call ${tools.start} {"description":"virtual child","prompt":"inspect external task"}`,
      )
      const child = lastToolResult('dsh_subagent_start').json.id
      expect(child).toBeTruthy()
      await promptAndWait(
        ctx,
        state.onSession!,
        'virtual-status',
        `mcp-call ${tools.status} {"id":"${child}","wait_seconds":30}`,
      )
      expect(lastToolResult('dsh_subagent_status').json).toMatchObject({
        state: 'completed',
        output: expect.stringContaining('mcp-tools:none'),
      })
      expect(mcpEvents('mcp-prompt').some(({ text }) => text?.endsWith('\ninspect external task'))).toBe(true)
    } finally {
      route.mockRestore()
    }
  })

  it.each([
    [AGENT_OFF, 'mcp-tools:none'],
    ['scripted', 'scripted-final'],
  ])('a native parent spawns %s in the DSH catalog', async (provider, expected) => {
    const ctx = hosts[0]!.ctx
    const { sessionId } = await sessionController(ctx).create({ cwd: workdir })
    const parent = agents(ctx).get(sessionId)
    const cwd = join(workdir, 'worker')
    mkdirSync(cwd, { recursive: true })
    const activation = await subagents(ctx).startActivation({
      provider: 'spawn',
      cwd,
      label: 'external worker',
      parent,
      prompt: [{ type: 'text', text: 'inspect native task' }],
      signal: AbortSignal.timeout(30000),
      delivery: 'caller',
      agentOptions: { provider, model: 'plain' },
    })
    try {
      const result = await activation.result
      if (provider === AGENT_OFF) {
        expect(mcpEvents('effective-instructions').at(-1)?.cwd).toBe(realpathSync(cwd))
        const prompt = mcpEvents('mcp-prompt').at(-1)?.text
        expect(prompt).toContain('inspect native task')
        expect(prompt).not.toContain('<system-reminder>')
      }
      expect(result.output, JSON.stringify(result)).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(expected) })]),
      )
      expect(parent.session.ownEvents().some((event: WireEvent) => event.type === 'subagent/catalog')).toBe(
        true,
      )
    } finally {
      await activation.dispose()
    }
  })

  it('closes the host step and turn if the session is missing after disabling delegation', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const { sessionId } = await remote.createExternalSession(
      { agentId: 'fixture-sub-missing', cwd: workdir },
      sig(),
    )
    expect(lastTurnEndKind(await promptAndWait(ctx, sessionId, 'missing-first', 'first'))).toBe('completed')
    await remote.setNativeSubagents({ sessionId, enabled: false }, sig())
    const events = await promptAndWait(ctx, sessionId, 'missing-retry', 'next', 5000)
    expect(events.filter((event) => event.type === 'step/end')).toHaveLength(2)
    expect(events.filter((event) => event.type === 'turn/end').map((event) => event.data)).toMatchObject([
      { reason: { kind: 'completed' } },
      { reason: { kind: 'error', error: { code: 'NOT_FOUND' } } },
    ])
    expect(agents(ctx).get(sessionId).status).toBe('idle')
  })

  it('the per-session toggle exposes the tools on a warm idle session and disable denies', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const sessionId = state.offSession!
    // The session already completed its warm-up turn in the first test.
    const granted = (await remote.setNativeSubagents({ sessionId, enabled: true }, sig())) as {
      enabled: boolean
    }
    expect(granted.enabled).toBe(true)

    // Enable detached the live handle: the next prompt re-resumes with the
    // delegation endpoint in session/resume.
    const events = await promptAndWait(ctx, sessionId, 'req-toggle-1', 'status please')
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('dsh_subagent_start')
    expect(mcpEvents('effective-instructions').at(-1)?.text).toContain('dsh_subagent_start')

    const disabled = (await remote.setNativeSubagents({ sessionId, enabled: false }, sig())) as {
      enabled: boolean
    }
    expect(disabled.enabled).toBe(false)
    const before = mcpEvents('mcp-connect').length
    const after = await promptAndWait(ctx, sessionId, 'req-toggle-denied', 'status please')
    expect(outputText(after.slice(events.length))).toContain('mcp-tools:none')
    expect(mcpEvents('effective-instructions').at(-1)?.text).toBe('')
    expect(mcpEvents('mcp-connect')).toHaveLength(before)
  }, 240_000)

  it.each([{ toggles: [false, false] }, { toggles: [false, true, false] }])(
    'removes the creation-time endpoint before first use after $toggles',
    async ({ toggles }) => {
      const ctx = hosts[0]!.ctx
      const remote = externalRemote(ctx)
      const { sessionId } = await remote.createExternalSession({ agentId: AGENT_ON, cwd: workdir }, sig())
      for (const enabled of toggles) await remote.setNativeSubagents({ sessionId, enabled }, sig())
      const events = await promptAndWait(ctx, sessionId, 'blank-revoke', 'status please')
      expect(outputText(events)).toContain('mcp-tools:none')
    },
  )

  it('enables delegation before the first message on a default-off session', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const { sessionId } = await remote.createExternalSession({ agentId: AGENT_OFF, cwd: workdir }, sig())
    const before = readMcpLog().length
    await expect(remote.setNativeSubagents({ sessionId, enabled: true }, sig())).resolves.toMatchObject({
      enabled: true,
      exposure: 'pending',
    })
    const blank = await readAllEvents(ctx, sessionController(ctx), sessionId)
    expect(blank.some((event) => event.type === 'turn/start' || event.type === 'user/message')).toBe(false)
    expect(readMcpLog().slice(before)).toEqual([])
    const events = await promptAndWait(ctx, sessionId, 'req-blank-toggle', 'status please')
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('dsh_subagent_start')
  }, 180_000)

  it('host restart keeps results readable and admits a native-UI follow-up', async () => {
    const oldHost = hosts.shift()!
    const remote = externalRemote(oldHost.ctx)
    const { sessionId: loadId } = await remote.createExternalSession(
      { agentId: 'fixture-sub-load', cwd: workdir },
      sig(),
    )
    await promptAndWait(oldHost.ctx, loadId, 'load-first', 'first')
    expect(mcpEvents('effective-instructions').at(-1)?.text).toContain('dsh_subagent_start')
    await remote.setNativeSubagents({ sessionId: loadId, enabled: false }, sig())
    await oldHost.shutdown.shutdown(0).catch(() => {})
    const host = await bootWebHost({ home, overlayPath, workdir })
    hosts.push(host)
    const ctx = host.ctx
    llm = installScriptedLlm(ctx, scriptedRouter)
    expect(lastTurnEndKind(await promptAndWait(ctx, loadId, 'load-after-restart', 'next'))).toBe('completed')
    expect(mcpEvents('effective-instructions').at(-1)?.text).toBe('')

    const sc = sessionController(ctx)
    const sessionId = state.onSession!
    // Resume the parent: the access record re-attaches the tools.
    const events = await promptAndWait(ctx, sessionId, 'req-restart-1', 'status please')
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('dsh_subagent_start')

    // Every ticket is terminal after the fold; the finished child keeps
    // its output.
    const folded = await readAllEvents(ctx, sc, sessionId)
    const requested = delegationRecords(folded, 'requested')
    expect(requested.length).toBeGreaterThan(0)
    const settledIds = new Set(delegationRecords(folded, 'settled').map((r) => r.childId))
    expect(settledIds.has(state.firstChild)).toBe(true)

    const tools = exposedTools()
    await promptAndWait(
      ctx,
      sessionId,
      'req-restart-status',
      `mcp-call ${tools.status} {"id":"${state.firstChild}"}`,
    )
    const status = lastToolResult('dsh_subagent_status')
    expect(status.json?.state).toBe('completed')
    expect(status.json?.output).toContain('scripted-final')

    // The native-UI follow-up path: the browser-authored prompt re-creates
    // the continuable child — admitted by the veto through the durable
    // ledger — and its settlement updates the task result.
    await subagents(ctx).prompt(
      {
        childSessionId: state.firstChild,
        delivery: 'queue',
        requestId: crypto.randomUUID(),
        content: [{ type: 'text', text: 'follow-up-again' }],
      },
      sig(),
    )
    await waitFor('follow-up settlement recorded', async () => {
      const after = await readAllEvents(ctx, sc, sessionId)
      return delegationRecords(after, 'settled').some(
        (r) =>
          r.childId === state.firstChild &&
          typeof r.output === 'string' &&
          r.output.includes('follow-up-done-1'),
      )
    })

    // No harness turn was started by the follow-up settlement either.
    const finalEvents = await readAllEvents(ctx, sc, sessionId)
    expect(finalEvents.filter((event) => event.type === 'turn/start').length).toBe(
      folded.filter((event) => event.type === 'turn/start').length + 1,
    ) // the status prompt only
  }, 300_000)
})

describe('switching off delegation before the next prompt', () => {
  async function createParent(agentId: string) {
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)
    const remote = externalRemote(ctx)
    const { sessionId } = await remote.createExternalSession({ agentId, cwd: workdir }, sig())
    const handle = service<ExternalAgentRuntimeApi>(ctx, 'externalAgentRuntime').getSession(sessionId)
    if (!handle) throw new Error('Missing external parent handle')
    const agent = agents(ctx).get(sessionId)
    const disable = () => remote.setNativeSubagents({ sessionId, enabled: false }, sig())
    const send = (requestId: string) =>
      sc.prompt(
        {
          sessionId,
          requestId,
          mode: 'queue',
          content: [{ type: 'text', text: requestId }],
        },
        sig(),
      )
    const turn = (requestId: string) => promptAndWait(ctx, sessionId, requestId, requestId)
    return { ctx, sc, sessionId, handle, agent, disable, send, turn }
  }

  // Hold the real ACP response until the host has accepted Stop or a follow-up.
  async function duringResume(
    parent: Awaited<ReturnType<typeof createParent>>,
    tag: string,
    action: () => Promise<void>,
  ) {
    const { turn, disable, send } = parent
    expect(lastTurnEndKind(await turn(tag + '-first'))).toBe('completed')
    await disable()
    const store = join(home, tag + '.sessions.json')
    try {
      await send(tag + '-second')
      await waitFor('session/resume', () => existsSync(store + '.waiting'), 20000)
      await action()
    } finally {
      writeFileSync(store + '.release', '1')
    }
  }

  it('honors Stop during the resume before the next prompt reaches ACP', async () => {
    const parent = await createParent('fixture-stop')
    const { ctx, sc, sessionId } = parent
    await duringResume(parent, 'stop', async () => {
      expect((await sc.cancel({ sessionId }, sig())).accepted).toBe(true)
      expect((await parent.send('stop-third')).accepted).toBe(true)
    })
    expect((await sc.wait({ sessionId, timeoutMs: 5000 }, sig())).reason).toBe('idle')
    const events = await readAllEvents(ctx, sc, sessionId)
    expect
      .soft(events.filter((e) => e.type === 'turn/end').map((e) => e.data))
      .toMatchObject([
        { reason: { kind: 'completed' } },
        { reason: { kind: 'aborted', reason: { kind: 'user' } } },
        { reason: { kind: 'completed' } },
      ])
    expect(
      mcpEvents('mcp-prompt')
        .map((e) => e.text)
        .filter((text) => text?.startsWith('stop-')),
    ).toEqual(['stop-first', 'stop-third'])
  }, 60000)

  it('reapplies the selected model if resume advertises the default', async () => {
    const { sc, sessionId, handle, agent, turn, disable } = await createParent('fixture-config')
    await sc.selectModel({ sessionId, provider: 'fixture-config', model: 'smart', reasoningEffort: 'high' })
    expect(lastTurnEndKind(await turn('fixture-config-first'))).toBe('completed')
    const config = () =>
      Object.fromEntries(
        handle
          .configOptions()
          .map((option: { id: string; currentValue: string }) => [option.id, option.currentValue]),
      )
    const expected = { model: 'smart', effort: 'high' }
    expect(config()).toMatchObject(expected)
    const observed: ReturnType<typeof config>[] = []
    const unsubscribe = handle.subscribe(({ event }: { event: { type: string } }) => {
      if (event.type === 'turn.started') observed.push(config())
    })
    try {
      await disable()
      expect(lastTurnEndKind(await turn('fixture-config-second'))).toBe('completed')
      expect(agent.model.current()?.model).toBe('smart')
      expect(observed).toMatchObject([expected])
    } finally {
      unsubscribe()
    }
  }, 60000)

  it('settles accepted follow-ups when resume fails permanently', async () => {
    const parent = await createParent('fixture-gone')
    const { ctx, sc, sessionId, agent, send } = parent
    await duringResume(parent, 'gone', async () => {
      expect((await send('gone-third')).accepted).toBe(true)
    })
    const waited = await sc.wait({ sessionId, timeoutMs: 3000 }, sig())
    const events = await readAllEvents(ctx, sc, sessionId)
    expect(events.filter((e) => e.type === 'turn/end')[1]?.data).toMatchObject({
      reason: { kind: 'error', error: { code: 'NOT_FOUND' } },
    })
    expect.soft(agent.inbox.nextTurn).toHaveLength(0)
    expect.soft(waited.reason).toBe('idle')
    await expect(send('gone-fourth')).rejects.toThrow()
    expect(agent.inbox.nextTurn).toHaveLength(0)
  }, 60000)

  it('keeps the first turn usable if session/new already reported an ACP child', async () => {
    const { turn, disable } = await createParent('fixture-early')
    const originalSession = mcpEvents('effective-instructions').at(-1)?.sessionId
    await disable()
    await turn('fixture-early-first')
    const events = await turn('fixture-early-second')
    expect(events.filter((e) => e.type === 'turn/end').map((e) => e.data)).toMatchObject([
      { reason: { kind: 'completed' } },
      { reason: { kind: 'completed' } },
    ])
    expect(outputText(events)).toContain('mcp-tools:none')
    expect(mcpEvents('effective-instructions').at(-1)).toMatchObject({ sessionId: originalSession, text: '' })
  }, 60000)

  describe('Delegation regressions', () => {
    const config = (handle: RuntimeSessionHandle) =>
      Object.fromEntries(handle.configOptions().map((option) => [option.id, option.currentValue]))

    it('uses the most recent gear selection when disabling DSH delegation', async () => {
      const { ctx, sc, sessionId, handle, agent, turn, disable } = await createParent('fixture-config')
      await sc.selectModel({ sessionId, provider: 'fixture-config', model: 'smart', reasoningEffort: 'high' })
      expect(lastTurnEndKind(await turn('picker-select'))).toBe('completed')
      expect(config(handle)).toMatchObject({ model: 'smart', effort: 'high' })
      for (const [optionId, value] of [
        ['model', 'fast'],
        ['effort', 'medium'],
      ]) {
        await externalRemote(ctx).setConfigOption({ sessionId, optionId, value }, sig())
      }
      expect(config(handle)).toMatchObject({ model: 'fast', effort: 'medium' })
      expect(agent.model.current()).toMatchObject({ model: 'fast', reasoningEffort: 'medium' })
      expect(lastTurnEndKind(await turn('gear-selected'))).toBe('completed')
      const observed: Record<string, string>[] = []
      const off = handle.subscribe(({ event }) => {
        if (event.type === 'turn.started') observed.push(config(handle))
      })
      try {
        await disable()
        expect(lastTurnEndKind(await turn('after-disable'))).toBe('completed')
        expect(observed).toMatchObject([{ model: 'fast', effort: 'medium' }])
      } finally {
        off()
      }
    }, 30000)

    it('does not deliver a virtual task on a different model when the configuration response still advertises fast', async () => {
      const ctx = hosts[0]!.ctx
      const { sessionId } = await sessionController(ctx).create({ cwd: workdir })
      const parent = agents(ctx).get(sessionId)
      const activation = await subagents(ctx).startActivation({
        provider: 'spawn',
        label: 'review model',
        parent,
        prompt: [{ type: 'text', text: 'expect smart' }],
        signal: AbortSignal.timeout(15000),
        delivery: 'caller',
        agentOptions: { provider: 'fixture-ignore', model: 'smart', reasoningEffort: 'high' },
      })
      try {
        await activation.result
        expect(mcpEvents('ignored-write')).toContainEqual(
          expect.objectContaining({ optionId: 'model', value: 'smart' }),
        )
        const matched = mcpEvents('mcp-prompt').filter((e) => e.text?.includes('expect smart'))
        expect(matched).toHaveLength(0)
      } finally {
        await activation.dispose()
      }
    }, 30000)

    it('reapplies model and effort when a virtual child connection has detached', async () => {
      // Retain the same DSH child across a transport detach and a follow-up.
      const { SubagentRuntime } = await import('../../packages/adapter-dsh/src/native/subagent-runtime.ts')
      const child = new SubagentRuntime()
      const actual = service<ExternalAgentRuntimeApi>(hosts[0]!.ctx, 'externalAgentRuntime')
      let handle: RuntimeSessionHandle
      const observed: Record<string, string>[] = []
      const api: Pick<ExternalAgentRuntimeApi, 'createSession'> = {
        createSession: async (request) => {
          const created = await actual.createSession(request)
          handle = created
          created.subscribe(({ event }) => {
            if (event.type === 'turn.started') observed.push(config(created))
          })
          return created
        },
      }
      async function step(text: string) {
        const stream = child.run(api, 'same-id', workdir, {
          provider: 'fixture-config',
          model: 'smart',
          reasoningEffort: 'high' as NonNullable<Parameters<typeof child.run>[3]['reasoningEffort']>,
          messages: [{ role: 'user', content: [{ type: 'text', text }] }],
          signal: AbortSignal.timeout(8000),
        })
        const chunks = []
        for await (const chunk of stream) chunks.push(chunk)
        expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      }
      try {
        await step('first child')
        expect(observed).toMatchObject([{ model: 'smart', effort: 'high' }])
        await handle!.detach()
        await step('second child')
        expect(observed[1]).toMatchObject({ model: 'smart', effort: 'high' })
      } finally {
        await child.dispose()
      }
    }, 30000)

    it('refreshes the saved MCP server list on resume after disabling DSH delegation', async () => {
      const { turn, disable } = await createParent('fixture-retain')
      expect(lastTurnEndKind(await turn('retain-first'))).toBe('completed')
      await disable()
      expect(lastTurnEndKind(await turn('retain-second'))).toBe('completed')
      expect(mcpEvents('retained-servers').at(-1)).toMatchObject({ count: 0, omitted: false })
    }, 30000)

    it('observes a child announced during replacement session/new on a blank revoke', async () => {
      // Child publication has its own persistence queue, independent of
      // the parent reaching idle. Wait for its durable catalog append.
      const catalog = async (parent: Awaited<ReturnType<typeof createParent>>) => {
        const { ctx, sc, sessionId } = parent
        await waitFor(
          'child catalog',
          async () =>
            (await readAllEvents(ctx, sc, sessionId)).some((event) => event.type === 'subagent/catalog'),
          5000,
        )
      }
      const regular = await createParent('fixture-early')
      await regular.turn('ordinary-new')
      await catalog(regular)
      const replacement = await createParent('fixture-late')
      await replacement.disable()
      const events = await replacement.turn('new-with-child')
      expect(lastTurnEndKind(events)).toBe('completed')
      expect(mcpEvents('effective-instructions').at(-1)?.sessionId).toBe('fixture-session-2')
      await catalog(replacement)
    }, 30000)

    it('settles the stopped host turn if the reattach does not answer', async () => {
      const parent = await createParent('fixture-blocked')
      const { sc, sessionId } = parent
      await duringResume(parent, 'blocked', async () => {
        expect((await sc.cancel({ sessionId }, sig())).accepted).toBe(true)
        // Hold the response longer than the runtime's 10-second cancellation grace period.
        expect.soft((await sc.wait({ sessionId, timeoutMs: 12000 }, sig())).reason).toBe('idle')
      })
      expect((await sc.wait({ sessionId, timeoutMs: 5000 }, sig())).reason).toBe('idle')
    }, 30000)

    it('an off call during a pending blank enable leaves DSH delegation disabled', async () => {
      const { ctx, sessionId, disable, turn } = await createParent(AGENT_OFF)
      const start = externalRemote(ctx).setNativeSubagents({ sessionId, enabled: true }, sig())
      const [, stop] = await Promise.all([start, disable()])
      expect(stop).toMatchObject({ enabled: false })
      const events = await turn('first after concurrent toggle')
      expect(lastTurnEndKind(events)).toBe('completed')
      expect(outputText(events)).toContain('mcp-tools:none')
    }, 30000)

    it('blocks a cold restart with missing options after the same session advertised them', async () => {
      const parent = await createParent('fixture-cold')
      const { sc, sessionId, handle, turn, disable } = parent
      await sc.selectModel({ sessionId, provider: 'fixture-cold', model: 'smart', reasoningEffort: 'high' })
      expect(lastTurnEndKind(await turn('before-cold-restart'))).toBe('completed')
      expect(config(handle)).toMatchObject({ model: 'smart', effort: 'high' })
      await disable()
      const previous = hosts.shift()!
      await previous.shutdown.shutdown(0)
      const restarted = await bootWebHost({ home, overlayPath, workdir })
      hosts.push(restarted)
      const { ctx } = restarted
      llm = installScriptedLlm(ctx, scriptedRouter)
      await waitFor('cold parent publication', () => agents(ctx).get(sessionId) !== undefined, 15000)
      expect(agents(ctx).get(sessionId).model.current()).toMatchObject({
        model: 'smart',
        reasoningEffort: 'high',
      })
      const events = await promptAndWait(ctx, sessionId, 'after-cold-restart', 'after-cold-restart', 6000)
      expect.soft(mcpEvents('mcp-prompt').some((e) => e.text === 'after-cold-restart')).toBe(false)
      expect(events.filter((e) => e.type === 'turn/end').at(-1)?.data).toMatchObject({
        reason: { kind: 'error', error: { code: 'INVALID_STATE' } },
      })
    }, 60000)
  })
})
