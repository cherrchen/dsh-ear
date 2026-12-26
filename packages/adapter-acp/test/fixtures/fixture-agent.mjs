/**
 * Fixture ACP agent for adapter-acp tests: a real stdio JSON-RPC process
 * built on `@agentclientprotocol/sdk`'s `agent()` + `ndJsonStream`.
 *
 * Behavior is selected with `FIXTURE_SCENARIO` (comma-separated flags):
 *   stream         – prompt streams agent_message_chunks then end_turn
 *   tool           – prompt emits a tool_call + completed update, then text
 *   permission     – prompt asks session/request_permission, honors the answer
 *   cancel-honor   – prompt streams slowly and answers `cancelled` on cancel
 *                    (with mcp: a call with value "hold" waits for session/cancel)
 *   instructions   – require exactly FIXTURE_INSTRUCTIONS as one append-mode
 *                    text block on session/new, session/resume and session/load
 *   cancel-ignore  – prompt ignores session/cancel and runs to completion
 *   crash          – exits(42) mid-prompt after one chunk
 *   ignore-sigterm – ignores SIGTERM (pair with cancel-ignore for SIGKILL path)
 *   grandchild     – spawns a detached-ish child that also ignores SIGTERM
 *   auth           – session/new fails with auth_required (-32000)
 *   resume         – advertises + implements session/resume
 *   load           – advertises loadSession + implements session/load w/ replay
 *   legacy         – neither resume nor load (resumeStrategy 'none')
 *   not-found      – resume/load always answer session-not-found (-32002)
 *   modes          – session/new returns legacy `modes`; set_mode supported
 *   config         – session/new returns `configOptions`; set_config_option ok
 *   facts          – prompt emits session_info/usage/commands/config_option updates
 *   early-update   – session/new|resume emits an available_commands_update
 *                    BEFORE responding (Devin-style pre-response updates)
 *   slow           – prompt streams a chunk every 100 ms (cancel window)
 *   basic          – (default) prompt streams "Hello world" then end_turn
 *   silent         – prompt answers end_turn with no updates at all
 *   rich           – prompt emits reasoning chunks, a plan (two snapshots),
 *                    an edit tool call whose update carries diff + terminal
 *                    reference + text output, then streamed reply text
 *   config-categories – sessionConfig gains category-tagged options
 *                    (model / thought_level) plus the plain verbose boolean
 *   config-many    – like config-categories but the model option advertises
 *                    150 values, covering large real-harness catalogs (Devin
 *                    reports 185) through discovery and save validation
 *   config-mode    – adds a real category-tagged mode config option (pair
 *                    with legacy `modes` to cover both shapes at once)
 *   rich-ui        – extends `rich` with an execute terminal call (command /
 *                    cwd / output / exit code) and a very long read-call title
 *                    whose raw input/output exercise the IN/OUT card
 *   permission-full – like `permission` but offers allow_always /
 *                    reject_always too, and echoes the selected optionId
 *   mcp            – act as an MCP client for the session's mcpServers: a
 *                    prompt containing `mcp-call <tool> [json-args]` calls the
 *                    tool through MCP and reports the result; any other prompt
 *                    answers with the connected tool list. Connect/disconnect/
 *                    call evidence is appended to FIXTURE_MCP_LOG (JSONL).
 *
 * `FIXTURE_MODELS` overrides the `config-categories` model values (comma list).
 * `FIXTURE_GC_PIDFILE` (with `grandchild`) receives the grandchild pid;
 * `FIXTURE_PIDFILE` always receives this process's pid; `FIXTURE_SESSION_STORE`
 * persists sessions (incl. prompt history) across process restarts.
 */

import { Writable, Readable } from 'node:stream'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import process from 'node:process'
import { agent, methods, ndJsonStream, RequestError, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

const SCENARIOS = new Set((process.env.FIXTURE_SCENARIO ?? 'basic').split(',').filter(Boolean))
const has = (name) => SCENARIOS.has(name)
const MODELS = process.env.FIXTURE_MODELS?.split(',')

// Sessions persist to FIXTURE_SESSION_STORE (JSON) so a respawned fixture
// still "knows" earlier sessions — simulating a harness with server-side
// session state across connection restarts.
const STORE = process.env.FIXTURE_SESSION_STORE
let sessions = new Map()
let sessionCounter = 0
if (STORE && existsSync(STORE)) {
  try {
    const data = JSON.parse(readFileSync(STORE, 'utf8'))
    sessions = new Map(Object.entries(data.sessions ?? {}))
    sessionCounter = data.counter ?? 0
  } catch {
    sessions = new Map()
  }
}
function persist() {
  if (!STORE) return
  const data = {
    counter: sessionCounter,
    sessions: Object.fromEntries(sessions),
  }
  writeFileSync(STORE, JSON.stringify(data))
}

const cancelled = new Set()
const pendingMcpCancel = new Map()

if (process.env.FIXTURE_PIDFILE) {
  writeFileSync(process.env.FIXTURE_PIDFILE, String(process.pid))
}

function nextSessionId() {
  sessionCounter += 1
  persist()
  return `fixture-session-${sessionCounter}`
}

function agentCapabilities() {
  const caps = {
    loadSession: has('load') || has('not-found'),
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    // FIXTURE_MCP_NO_HTTP=1 advertises no HTTP transport so the adapter must
    // fall back to the stdio proxy endpoint (used by the packed-install lane).
    mcpCapabilities:
      process.env.FIXTURE_MCP_NO_HTTP === '1' ? { http: false, sse: false } : { http: true, sse: false },
    sessionCapabilities: { list: {}, delete: {}, close: {} },
  }
  if (has('resume') || has('not-found')) caps.sessionCapabilities.resume = {}
  if (has('instructions')) caps.sessionCapabilities.systemPrompt = {}
  if (has('legacy')) {
    delete caps.sessionCapabilities.resume
    delete caps.sessionCapabilities.close
  }
  return caps
}

function requireInstructions(params) {
  if (!has('instructions')) return
  const text = process.env.FIXTURE_INSTRUCTIONS
  const expected = { mode: 'append', content: [{ type: 'text', text }] }
  if (!text || !isDeepStrictEqual(params.systemPrompt, expected)) {
    throw RequestError.invalidParams(undefined, 'Expected exact append-mode fixture instructions')
  }
}

function sessionConfig() {
  const out = {}
  if (has('modes')) {
    out.modes = {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan' },
      ],
    }
  }
  if (has('config')) {
    out.configOptions = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'fast',
        options: [
          { value: 'fast', name: 'Fast' },
          { value: 'smart', name: 'Smart' },
        ],
      },
      { id: 'verbose', name: 'Verbose', type: 'boolean', currentValue: false },
    ]
  }
  if (has('config-categories')) {
    out.configOptions = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        currentValue: MODELS?.[0] ?? 'fast',
        options: MODELS?.map((value) => ({ value, name: value })) ?? [
          { value: 'fast', name: 'Fast' },
          { value: has('long-context') ? 'deepseek-flash[1m]' : 'smart', name: 'Smart' },
        ],
      },
      {
        id: 'effort',
        name: 'Reasoning effort',
        type: 'select',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      { id: 'verbose', name: 'Verbose', type: 'boolean', currentValue: false },
    ]
  }
  if (has('config-many')) {
    out.configOptions = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        currentValue: 'swe-0',
        options: Array.from({ length: 150 }, (_, index) => ({
          value: `swe-${index}`,
          name: `SWE ${index}`,
        })),
      },
      {
        id: 'effort',
        name: 'Reasoning effort',
        type: 'select',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      { id: 'verbose', name: 'Verbose', type: 'boolean', currentValue: false },
    ]
  }
  if (has('config-mode')) {
    out.configOptions = [
      ...(out.configOptions ?? []),
      {
        id: 'mode',
        name: 'Mode',
        type: 'select',
        category: 'mode',
        currentValue: 'agent',
        options: [
          { value: 'agent', name: 'Agent' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ]
  }
  return out
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// -- MCP client mode (scenario `mcp`) ---------------------------------------
//
// The adapter delivers contributed-tool endpoints as ACP `mcpServers` on
// session/new, session/resume and session/load. Under the `mcp` scenario the
// fixture connects to each one with a REAL `@modelcontextprotocol/client`
// Client and can invoke tools on prompt. Live clients are kept OUT of the
// persisted `sessions` map (they are not JSON-serializable).

const MCP_LOG = process.env.FIXTURE_MCP_LOG
/** sessionId -> [{ server, client, tools: string[] }] */
const mcpSessions = new Map()

function mcpLog(event, data) {
  if (MCP_LOG === undefined) return
  try {
    appendFileSync(MCP_LOG, `${JSON.stringify({ ts: Date.now(), event, ...data })}\n`)
  } catch {
    // Evidence logging must never break the agent.
  }
}

function headersToRecord(headers) {
  const out = {}
  for (const header of headers ?? []) {
    if (header && typeof header.name === 'string') out[header.name] = String(header.value)
  }
  return out
}

function envToRecord(env) {
  const out = {}
  for (const entry of env ?? []) {
    if (entry && typeof entry.name === 'string') out[entry.name] = String(entry.value)
  }
  return out
}

async function connectOneMcpServer(sessionId, server) {
  const { Client } = await import('@modelcontextprotocol/client')
  let transport
  if (server.type === 'http') {
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
    transport = new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: headersToRecord(server.headers) },
    })
  } else if (server.type === 'sse') {
    const { SSEClientTransport } = await import('@modelcontextprotocol/client')
    transport = new SSEClientTransport(new URL(server.url), {
      requestInit: { headers: headersToRecord(server.headers) },
    })
  } else {
    const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
    transport = new StdioClientTransport({
      command: server.command,
      args: server.args ?? [],
      env: envToRecord(server.env),
      stderr: 'pipe',
    })
  }
  const client = new Client({ name: 'fixture-agent', version: '0.0.0' })
  await client.connect(transport)
  const listed = await client.listTools()
  const tools = listed.tools.map((tool) => tool.name)
  mcpLog('mcp-connect', {
    sessionId,
    server: server.name,
    target: server.url ?? server.command,
    args: server.args ?? [],
    tools,
  })
  return { server: server.name, client, tools }
}

async function disconnectMcpSession(sessionId) {
  const entries = mcpSessions.get(sessionId)
  mcpSessions.delete(sessionId)
  for (const entry of entries ?? []) {
    await entry.client.close().catch(() => {})
    mcpLog('mcp-disconnect', { sessionId, server: entry.server })
  }
}

/**
 * (Re)connect the session's MCP servers. `servers === undefined` means the
 * session call carried no mcpServers field at all — the previously connected
 * set is kept (ACP omits the field rather than sending an empty list on
 * resume). An explicit array — even empty — replaces the set.
 */
async function syncMcpServers(sessionId, servers) {
  if (!has('mcp')) return
  if (servers === undefined) return
  await disconnectMcpSession(sessionId)
  mcpLog('mcp-servers', { sessionId, count: servers.length })
  const entries = []
  for (const server of servers) {
    try {
      entries.push(await connectOneMcpServer(sessionId, server))
    } catch (error) {
      mcpLog('mcp-connect-error', {
        sessionId,
        server: server?.name,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (entries.length > 0) mcpSessions.set(sessionId, entries)
}

function promptText(prompt) {
  if (!Array.isArray(prompt)) return ''
  return prompt
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function resultText(result) {
  const parts = (result.content ?? []).map((block) =>
    block && typeof block === 'object' && 'text' in block ? String(block.text) : JSON.stringify(block),
  )
  return parts.join(' ')
}

if (has('ignore-sigterm')) {
  process.on('SIGTERM', () => {})
}
if (has('grandchild')) {
  const gc = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], {
    stdio: 'ignore',
  })
  gc.unref()
  if (process.env.FIXTURE_GC_PIDFILE) {
    writeFileSync(process.env.FIXTURE_GC_PIDFILE, String(gc.pid))
  }
}

const app = agent({ name: 'fixture-agent' })

app
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: agentCapabilities(),
    agentInfo: { name: 'fixture-agent', title: 'Fixture Agent', version: '0.0.0' },
    authMethods: has('auth') ? [{ type: 'agent', id: 'fixture-login', name: 'Fixture Login' }] : [],
  }))
  .onRequest(methods.agent.session.new, async ({ params, client }) => {
    if (has('gate-create') && STORE) {
      writeFileSync(STORE + '.waiting', '1')
      const deadline = Date.now() + 30000
      while (!existsSync(STORE + '.release')) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for test to release session/new')
        await sleep(20)
      }
    }
    if (has('auth')) throw RequestError.authRequired()
    requireInstructions(params)
    const sessionId = nextSessionId()
    if (has('instructions')) mcpLog('instructions', { sessionId, method: 'new' })
    sessions.set(sessionId, { history: [], mcpServers: params.mcpServers, ...sessionConfig() })
    await syncMcpServers(sessionId, params.mcpServers)
    if (has('early-update')) {
      // Devin-style: session/update lands before the session/new response.
      await client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'early', description: 'Emitted before session/new responds' }],
        },
      })
    }
    persist()
    return { sessionId, ...sessionConfig() }
  })
  .onRequest(methods.agent.session.resume, async ({ params, client }) => {
    requireInstructions(params)
    if (has('instructions')) mcpLog('instructions', { sessionId: params.sessionId, method: 'resume' })
    if (has('not-found') || !sessions.has(params.sessionId)) {
      throw RequestError.sessionNotFound(params.sessionId)
    }
    if (has('early-update')) {
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'early', description: 'Emitted before session/resume responds' }],
        },
      })
    }
    await syncMcpServers(params.sessionId, params.mcpServers)
    return sessionConfig()
  })
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    requireInstructions(params)
    if (has('instructions')) mcpLog('instructions', { sessionId: params.sessionId, method: 'load' })
    const record = sessions.get(params.sessionId)
    if (has('not-found') || record === undefined) {
      throw RequestError.sessionNotFound(params.sessionId)
    }
    for (const update of record.history) {
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update,
      })
    }
    await syncMcpServers(params.sessionId, params.mcpServers)
    return sessionConfig()
  })
  .onRequest(methods.agent.session.close, async ({ params }) => {
    sessions.delete(params.sessionId)
    await disconnectMcpSession(params.sessionId)
    persist()
    return {}
  })
  .onRequest(methods.agent.session.setMode, async ({ params }) => {
    const record = sessions.get(params.sessionId)
    if (record?.modes) {
      record.modes.currentModeId = params.modeId
      persist()
    }
    return {}
  })
  .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    const record = sessions.get(params.sessionId)
    if (record?.configOptions) {
      for (const option of record.configOptions) {
        if (option.id === params.configId) {
          option.currentValue = params.value
        }
      }
      persist()
    }
    return { configOptions: record?.configOptions ?? [] }
  })
  .onNotification(methods.agent.session.cancel, async ({ params }) => {
    cancelled.add(params.sessionId)
    if (has('mcp')) {
      mcpLog('cancel', { sessionId: params.sessionId })
      pendingMcpCancel.get(params.sessionId)?.()
    }
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId } = params
    if (has('silent')) return { stopReason: 'end_turn' }
    const record = sessions.get(sessionId)
    const send = async (update) => {
      if (record !== undefined) {
        record.history.push(update)
        persist()
      }
      await client.notify(methods.client.session.update, { sessionId, update })
    }
    const chunk = (text, kind = 'agent_message_chunk') => ({
      sessionUpdate: kind,
      content: { type: 'text', text },
    })

    if (has('facts')) {
      // Session-scoped updates mid-turn: each projects to a distinct
      // session-kind runtime event (session.info / usage.reported /
      // commands.updated / config.updated).
      await send({ sessionUpdate: 'session_info_update', title: 'Fixture facts session' })
      await send({ sessionUpdate: 'usage_update', used: 1234, size: 200000 })
      await send({
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'facts-cmd', description: 'Emitted mid-turn' }],
      })
      if (record?.configOptions) {
        await send({
          sessionUpdate: 'config_option_update',
          configOptions: record.configOptions,
        })
      }
    }

    if (has('crash')) {
      const marker = process.env.FIXTURE_CRASH_MARKER
      const firstTime = marker === undefined || !existsSync(marker)
      if (marker !== undefined && firstTime) writeFileSync(marker, '1')
      if (firstTime) {
        await send(chunk('partial'))
        process.exit(42)
      }
    }

    if (has('permission-full')) {
      // Every ACP option kind on offer; the reply echoes the optionId the
      // host actually selected so tests can prove the mapping picked
      // allow_once / reject_once and never the *_always variants.
      const response = await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: 'tc-perm',
          title: 'Fixture privileged tool',
          kind: 'execute',
          status: 'pending',
        },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
          { optionId: 'reject-always', name: 'Always reject', kind: 'reject_always' },
        ],
      })
      const outcome = response.outcome
      await send(chunk(outcome.outcome === 'selected' ? `perm:${outcome.optionId}` : 'perm:cancelled'))
      return { stopReason: 'end_turn' }
    }

    if (has('permission')) {
      const response = await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: 'tc-perm',
          title: 'Fixture tool',
          kind: 'execute',
          status: 'pending',
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      })
      await send(
        chunk(
          response.outcome.outcome === 'selected' && response.outcome.optionId === 'allow'
            ? 'allowed'
            : 'denied',
        ),
      )
      return { stopReason: 'end_turn' }
    }

    if (has('mcp')) {
      cancelled.delete(sessionId)
      const text = promptText(params.prompt)
      const callMatch = /mcp-call\s+([A-Za-z0-9_-]+)(?:\s+(\{[\s\S]*\}))?/.exec(text)
      if (callMatch === null) {
        const names = (mcpSessions.get(sessionId) ?? []).flatMap((entry) => entry.tools)
        await send(chunk(`mcp-tools:${names.length === 0 ? 'none' : names.join(',')}`))
        return { stopReason: 'end_turn' }
      }
      const toolName = callMatch[1]
      let args = {}
      if (callMatch[2] !== undefined) {
        try {
          args = JSON.parse(callMatch[2])
        } catch {
          await send(chunk(`mcp-call-error: bad json args for ${toolName}`))
          return { stopReason: 'end_turn' }
        }
      }
      const entries = mcpSessions.get(sessionId) ?? []
      const owner = entries.find((entry) => entry.tools.includes(toolName))
      if (owner === undefined) {
        mcpLog('mcp-call-miss', { sessionId, tool: toolName })
        await send(chunk(`mcp-call-error: unknown tool ${toolName}`))
        return { stopReason: 'end_turn' }
      }
      const toolCallId = `mcp-${toolName}`
      await send({
        sessionUpdate: 'tool_call',
        toolCallId,
        title: `MCP ${toolName}`,
        kind: 'other',
        status: 'in_progress',
        rawInput: args,
      })
      try {
        const result = await owner.client.callTool({ name: toolName, arguments: args })
        const text = resultText(result)
        mcpLog('mcp-call', {
          sessionId,
          tool: toolName,
          isError: result.isError === true,
          text,
        })
        await send({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: result.isError === true ? 'failed' : 'completed',
          content: [{ type: 'content', content: { type: 'text', text } }],
          rawOutput: result.structuredContent ?? null,
        })
        await send(chunk(`mcp-result:${text}`))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        mcpLog('mcp-call-error', { sessionId, tool: toolName, error: message })
        await send({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: message } }],
        })
        await send(chunk(`mcp-call-error:${message}`))
      }
      if (has('cancel-honor')) {
        // Handler abort and the ACP notification travel on separate transports.
        // Never infer cancellation from the MCP response, even if it arrives first.
        if (args.value === 'hold' && !cancelled.has(sessionId)) {
          await new Promise((resolve) => pendingMcpCancel.set(sessionId, resolve))
          pendingMcpCancel.delete(sessionId)
        }
        const stopReason = cancelled.delete(sessionId) ? 'cancelled' : 'end_turn'
        mcpLog('mcp-stop', { sessionId, stopReason })
        return { stopReason }
      }
      return { stopReason: 'end_turn' }
    }

    if (has('rich')) {
      // A full-fidelity turn for UI/E2E coverage: reasoning stream, two plan
      // snapshots, an edit tool call whose update carries diff + terminal
      // reference + captured text output, then a streamed reply. The sleeps
      // keep the turn open long enough for clients to observe streaming.
      for (const text of [
        'Inspecting the workspace and tracing every external harness seam through the composer, the session projection, the process rows, and the reload path while checking that this deliberately long first reasoning sentence keeps moving far beyond the collapsed row width so the native one-line ellipsis behavior is exercised before the detailed body is expanded ',
        'Found 3 call sites… ',
        'Planning the minimal edit… ',
      ]) {
        await send({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text },
        })
        await sleep(120)
      }
      const planEntries = (second, third) => [
        { content: 'Inspect call sites', priority: 'high', status: 'completed' },
        { content: 'Apply minimal edit', priority: 'high', status: second },
        { content: 'Run the test suite', priority: 'medium', status: third },
      ]
      await send({ sessionUpdate: 'plan', entries: planEntries('in_progress', 'pending') })
      await sleep(150)
      await send({ sessionUpdate: 'plan', entries: planEntries('completed', 'in_progress') })
      await send({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-edit',
        title: 'Edit src/app.ts',
        kind: 'edit',
        status: 'in_progress',
        locations: [{ path: '/work/src/app.ts' }],
        rawInput: { path: '/work/src/app.ts', oldText: 'const x = 1\n' },
      })
      await sleep(150)
      await send({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-edit',
        status: 'completed',
        content: [
          {
            type: 'diff',
            path: '/work/src/app.ts',
            oldText: 'const x = 1\n',
            newText: 'const x = 2\nconsole.log(x)\n',
          },
          { type: 'terminal', terminalId: 'term-fixture-1' },
          {
            type: 'content',
            content: {
              type: 'text',
              text: '$ pnpm vitest run\n Test Files  3 passed (3)\n      Tests  11 passed (11)\n',
            },
          },
        ],
        rawOutput: { changed: true },
      })
      if (has('rich-ui')) {
        // Terminal-shaped execute data exercises the native single-line
        // ellipsis treatment; a sentence-length non-execute title still wraps.
        await send({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-execute',
          title: 'Run fixture verification command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: {
            command:
              'pnpm vitest run packages/plugin --config ./configs/vitest.long-running-ui.config.ts --reporter=verbose --coverage.enabled=false --testNamePattern "external session rich turn terminal extraction" --pool=forks --maxWorkers=1 --root /work/repositories/deepseek-harness/dsh-external-agent-runtime',
            cwd: '/work/repo',
          },
        })
        await sleep(120)
        await send({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-execute',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'Test Files  3 passed (3)\n      Tests  11 passed (11)\n' },
            },
            { type: 'terminal', terminalId: 'term-fixture-execute' },
          ],
          rawOutput: { exit_code: 0 },
        })
        await send({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-long-read',
          title:
            'Read lines 1590-1675 in ./src/client/styles.ts, lines 1778-1805 in ./src/client/views.tsx, and lines 42-118 in ./src/client/surfaces.tsx while checking the wrapping behavior of a very long external harness tool title',
          kind: 'read',
          status: 'completed',
          locations: [{ path: '/work/src/client/styles.ts', line: 1590 }],
          rawInput: { file_path: 'src/client/styles.ts', offset: 1590, limit: 76 },
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: '1590  .ioCard {\n1591    display: grid;\n1592    grid-template-columns: max-content minmax(0, 1fr);\n',
              },
            },
          ],
        })
      }
      for (const text of ['Updated ', 'src/app.ts', ' and verified ', 'the suite stays green', '.']) {
        await send({
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-reply',
          content: { type: 'text', text },
        })
        await sleep(120)
      }
      return { stopReason: 'end_turn' }
    }

    if (has('tool')) {
      await send({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Read file',
        kind: 'read',
        status: 'in_progress',
        locations: [{ path: '/tmp/x.txt', line: 3 }],
        rawInput: { path: '/tmp/x.txt' },
      })
      await send({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'file body' } }],
        rawOutput: { bytes: 9 },
      })
      await send(chunk('done'))
      return { stopReason: 'end_turn' }
    }

    const iterations = has('slow') ? 50 : has('cancel-honor') || has('cancel-ignore') ? 100 : 2
    for (let i = 0; i < iterations; i += 1) {
      if (has('cancel-honor') && cancelled.has(sessionId)) {
        return { stopReason: 'cancelled' }
      }
      await send(
        chunk(
          has('slow') || has('cancel-honor') || has('cancel-ignore')
            ? `tick-${i} `
            : i === 0
              ? 'Hello'
              : ' world',
        ),
      )
      if (has('slow') || has('cancel-honor') || has('cancel-ignore')) await sleep(100)
    }
    return { stopReason: 'end_turn' }
  })

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
app.connect(stream)
