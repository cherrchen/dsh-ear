/**
 * Real-host G4 lane: Tool Contribution & MCP Bridge inside a REAL DSH
 * 0.3.0-rc.4 `web` profile. A second out-of-tree bundle —
 * `tests/fixtures/tool-contributor-plugin` — is installed by the real
 * `dsh plugin add` chain and registers `echo`/`add` tools through
 * `ctx.externalAgentRuntime.tools`. The ACP fixture agent runs its `mcp`
 * scenario: a real MCP client that connects to the session endpoint the core
 * publishes through `session/new` / `session/resume` `mcpServers`.
 *
 * Verified here (all through the real host, no mocks):
 *  - zero injection: a session with no attached tools gets `mcpServers: []`;
 *  - attach + grant + re-attach (session-start injection is honest: ACP has
 *    no live MCP update, so the endpoint arrives on `session/resume`);
 *  - the fixture calls the contributed tool over MCP and the handler —
 *    executing inside the host — records the call;
 *  - revoke denies the next call while a sibling grant keeps working.
 *
 * Lane: `pnpm test:host`. Requires `pnpm build` first.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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
  outputEventTypes,
  outputText,
  pluginRecords,
  readAllEvents,
  type WireEvent,
} from './support/events.ts'

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')
const CONTRIBUTOR_REL = join('..', '..', 'tests', 'fixtures', 'tool-contributor-plugin')

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let contributorDir = ''
let mcpLogPath = ''
const hosts: BootedHost[] = []
let overlayPath = ''

const ids = { zero: '', tools: '', real: '' }

/**
 * Real-harness probes (same convention as the G3 lane): evaluated at
 * collection time so `it.runIf` skips cleanly when a binary is absent.
 * Presence of the binary is NOT proof of a working model login — a failing
 * prompt surfaces as a FAILED test, which is the honest signal.
 */
function probeAgent(command: string): boolean {
  try {
    execFileSync(command, ['--version'], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return true
  } catch {
    return false
  }
}
const devinAvailable = probeAgent('devin')
const agyAvailable = probeAgent('agy')
const opencodeAvailable = probeAgent('opencode')

function sig(): AbortSignal {
  return AbortSignal.timeout(170_000)
}

function sessionController(ctx: unknown): any {
  return service(ctx, 'sessionController')
}

function externalRemote(ctx: unknown): any {
  return service(ctx, 'externalAgentRuntimeRemote')
}

function runtime(ctx: unknown): any {
  return service(ctx, 'externalAgentRuntime')
}

function fixtureTools(ctx: unknown): any {
  return service(ctx, 'earFixtureTools')
}

/** The `fixture-mcp` agent row: real ACP fixture in its MCP-client scenario. */
function agentYaml(): string {
  return [
    '      - id: "fixture-mcp"',
    '        displayName: "Fixture MCP"',
    `        command: ${JSON.stringify(process.execPath)}`,
    '        args:',
    `          - ${JSON.stringify(fixtureAgent)}`,
    '        env:',
    '          FIXTURE_SCENARIO: "mcp,resume"',
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, 'mcptools.sessions.json'))}`,
    `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, 'mcptools.pid'))}`,
    `          FIXTURE_MCP_LOG: ${JSON.stringify(mcpLogPath)}`,
  ].join('\n')
}

/** A real installed harness as an agent definition (`<cmd> acp`). */
function realAgentYaml(id: string, command: string): string {
  return [
    `      - id: ${JSON.stringify(id)}`,
    `        displayName: ${JSON.stringify(id)}`,
    `        command: ${JSON.stringify(command)}`,
    '        args:',
    '          - "acp"',
  ].join('\n')
}

function buildOverlay(): string {
  const entries = [agentYaml()]
  if (devinAvailable) entries.push(realAgentYaml('devin-tools', 'devin'))
  if (agyAvailable) entries.push(realAgentYaml('agy-tools', 'agy'))
  if (opencodeAvailable) entries.push(realAgentYaml('opencode-tools', 'opencode'))
  return ['- id: dsh-ear-service', '  config:', '    agents:', ...entries, ''].join('\n')
}

interface McpLogLine {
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

async function promptAndWait(
  ctx: unknown,
  sessionId: string,
  requestId: string,
  text: string,
  timeoutMs = 60_000,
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
  const waited = (await sc.wait({ sessionId, timeoutMs }, sig())) as {
    reason: string
  }
  expect(waited.reason).toBe('idle')
  return readAllEvents(ctx, sc, sessionId)
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`host-tools-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  contributorDir = join(lib.REPO_ROOT, CONTRIBUTOR_REL)
  mcpLogPath = join(home, 'mcptools.mcp.jsonl')
  expect(existsSync(fixtureAgent), `fixture agent exists at ${fixtureAgent}`).toBe(true)
  expect(existsSync(contributorDir), `contributor plugin exists at ${contributorDir}`).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(home, 'ear-host-tools.overlay.yml', buildOverlay())
  // The REAL install chain for BOTH bundles: the runtime plugin first, then
  // the fixture contributor — each is a `dsh plugin --profile web add`.
  expect(await lib.installPluginProfile('web', home), 'main plugin install').toBe(0)
  expect(await lib.installPluginProfile('web', home, contributorDir), 'contributor plugin install').toBe(0)
  const host = await bootWebHost({ home, overlayPath, workdir })
  hosts.push(host)
  console.log(`[host-tools] scratch $DSH_HOME: ${home}`)
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('real DSH host: tool contribution over MCP (G4)', () => {
  it('mounts the contributor plugin; sessions get zero injection by default', async () => {
    const ctx = hosts[0]!.ctx
    const fx = fixtureTools(ctx)
    expect(fx, 'earFixtureTools service provided by the fixture plugin').toBeDefined()
    expect(fx.contributorId).toBe('fixture.tools')
    expect(typeof fx.registrations.echo.toolId).toBe('string')
    expect(typeof fx.registrations.add.toolId).toBe('string')

    const remote = externalRemote(ctx)
    const created = (await remote.createExternalSession({ agentId: 'fixture-mcp', cwd: workdir }, sig())) as {
      sessionId: string
    }
    ids.zero = created.sessionId

    const events = await promptAndWait(ctx, ids.zero, 'req-mcp-zero', 'status please')
    expect(lastTurnEndKind(events)).toBe('completed')
    // The fixture saw an empty mcpServers list and reports no tools.
    expect(outputText(events)).toContain('mcp-tools:none')
    const serverEvents = mcpEvents('mcp-servers')
    expect(serverEvents.length).toBeGreaterThan(0)
    expect(serverEvents.every((line) => line.count === 0)).toBe(true)
    expect(mcpEvents('mcp-connect')).toHaveLength(0)
  }, 180_000)

  it('attach+grant+resume injects the endpoint; the fixture calls tools; revoke denies', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const rt = runtime(ctx)
    const fx = fixtureTools(ctx)

    const created = (await remote.createExternalSession({ agentId: 'fixture-mcp', cwd: workdir }, sig())) as {
      sessionId: string
    }
    ids.tools = created.sessionId
    const sessionId = ids.tools

    // Register-side state is already live (the plugin registered at boot);
    // attach + grant are per-session decisions the spec drives through the
    // same `ctx.externalAgentRuntime.tools` surface any cordis plugin gets.
    const contributor = rt.tools.contributor('fixture.tools')
    const echoId = fx.registrations.echo.toolId as string
    const addId = fx.registrations.add.toolId as string
    await contributor.attach(sessionId, echoId)
    await contributor.attach(sessionId, addId)
    const echoGrant = contributor.grant(sessionId, echoId)
    contributor.grant(sessionId, addId)

    // session-start injection is honest: ACP v1 has no live MCP update, so
    // the endpoint is published on the NEXT attach. Detach + eager resume
    // makes the adapter send session/resume with mcpServers.
    const handle = rt.getSession(sessionId)
    expect(handle, 'runtime session handle for the DSH session').toBeDefined()
    await handle.detach()
    await rt.resumeSession(sessionId)

    // The fixture connected during session/resume — before it answered.
    // One MCP server per session endpoint; both tools arrive on it.
    const lastConnect = mcpEvents('mcp-connect').at(-1)
    expect(lastConnect, 'fixture MCP connect logged').toBeDefined()
    expect([...(lastConnect?.tools ?? [])].sort()).toEqual(['fixture_tools__add', 'fixture_tools__echo'])

    // The fixture calls echo through the real MCP bridge; the contributor
    // handler runs inside the host and records the call.
    const callsBefore = fx.calls.length as number
    const events = await promptAndWait(
      ctx,
      sessionId,
      'req-mcp-call-1',
      'mcp-call fixture_tools__echo {"value":"hello-g4"}',
    )
    expect(lastTurnEndKind(events)).toBe('completed')
    expect(outputText(events)).toContain('echo:hello-g4')
    expect(outputEventTypes(events)).toContain('tool.observed')
    expect(fx.calls.length).toBe(callsBefore + 1)
    expect(fx.calls.at(-1)).toMatchObject({ tool: 'echo', args: { value: 'hello-g4' } })

    const mcpCalls = mcpEvents('mcp-call')
    expect(mcpCalls.at(-1)).toMatchObject({ tool: 'fixture_tools__echo', isError: false })
    expect(mcpCalls.at(-1)?.text).toContain('echo:hello-g4')

    // add works through the same endpoint.
    await promptAndWait(ctx, sessionId, 'req-mcp-call-2', 'mcp-call fixture_tools__add {"a":2,"b":3}')
    expect(fx.calls.at(-1)).toMatchObject({ tool: 'add', args: { a: 2, b: 3 } })

    // Revoke echo: the next call is denied by the gateway; add still works.
    contributor.revoke(echoGrant.grantId)
    const deniedEvents = await promptAndWait(
      ctx,
      sessionId,
      'req-mcp-call-3',
      'mcp-call fixture_tools__echo {"value":"denied"}',
    )
    expect(lastTurnEndKind(deniedEvents)).toBe('completed')
    expect(outputText(deniedEvents)).toContain('grant-revoked')
    const callsAfterRevoke = fx.calls.length as number
    expect(mcpEvents('mcp-call').at(-1)).toMatchObject({
      tool: 'fixture_tools__echo',
      isError: true,
    })
    expect(mcpEvents('mcp-call').at(-1)?.text).toContain('grant-revoked')

    await promptAndWait(ctx, sessionId, 'req-mcp-call-4', 'mcp-call fixture_tools__add {"a":4,"b":5}')
    expect(fx.calls.length).toBe(callsAfterRevoke + 1)
    expect(fx.calls.at(-1)).toMatchObject({ tool: 'add', args: { a: 4, b: 5 } })

    // The turn stream itself is intact: native turn events + plugin records.
    const types = deniedEvents.map((event) => event.type)
    expect(types).toContain('turn/start')
    expect(types).toContain('turn/end')
    expect(pluginRecords(deniedEvents, 'output').length).toBeGreaterThan(0)
  }, 240_000)

  /**
   * Real harnesses ask permission before running MCP tools; M5 owns the
   * native permission surface, so the lane answers `allow-once` directly on
   * the runtime handle — the same auto-allow the G2 validation script uses.
   */
  function autoApprovePermissions(handle: any): void {
    handle.subscribe((envelope: any) => {
      const event = envelope.event
      if (event?.type !== 'permission.requested') return
      const options = event.request?.options ?? []
      const allow =
        options.find((option: any) => option.kind === 'allow-once') ??
        options.find((option: any) => String(option.kind).startsWith('allow'))
      if (allow !== undefined) {
        try {
          handle.respondToPermission(event.request.id, {
            kind: 'selected',
            optionId: allow.optionId,
          })
        } catch {
          // request already settled — nothing to do
        }
      }
    })
  }

  /**
   * Drive one real harness through the whole G4 chain, mirroring
   * `scripts/validate-agent-tools.mjs`: create → attach+grant → warm-up turn
   * (persisted history — `session/load` agents like devin refuse to load a
   * turn-less session) → detach+resume (session-start MCP injection) →
   * prompt that asks the agent to call `fixture_tools__echo` → assert the
   * in-host handler ran → revoke → prompt again → assert it stayed silent.
   * `warmupCheck` lets a caller skip honestly (e.g. exhausted model quota).
   */
  async function driveRealAgent(
    agentId: string,
    requestTag: string,
    options?: {
      configure?: (sessionId: string) => Promise<void>
      warmupCheck?: (events: readonly WireEvent[]) => string | undefined
    },
  ): Promise<{ sessionId: string; warmupEvents: readonly WireEvent[]; skipped?: string }> {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const rt = runtime(ctx)
    const fx = fixtureTools(ctx)

    const created = (await remote.createExternalSession({ agentId, cwd: workdir }, sig())) as {
      sessionId: string
    }
    const sessionId = created.sessionId
    ids.real = sessionId
    await options?.configure?.(sessionId)

    const contributor = rt.tools.contributor('fixture.tools')
    const echoId = fx.registrations.echo.toolId as string
    await contributor.attach(sessionId, echoId)
    const grant = contributor.grant(sessionId, echoId)

    const live = rt.getSession(sessionId)
    expect(live, `runtime handle for ${agentId} session`).toBeDefined()
    autoApprovePermissions(live)

    // Warm-up turn through the native prompt path: proves the baseline works
    // and leaves persisted history for load-strategy resumes.
    const warmupEvents = await promptAndWait(
      ctx,
      sessionId,
      `req-${requestTag}-warmup`,
      'Reply with exactly the word OK and do nothing else.',
      150_000,
    )
    expect(lastTurnEndKind(warmupEvents)).toBe('completed')
    const skipped = options?.warmupCheck?.(warmupEvents)
    if (skipped !== undefined) {
      await live.detach().catch(() => {})
      return { sessionId, warmupEvents, skipped }
    }

    await live.detach()
    const resumed = await rt.resumeSession(sessionId)
    autoApprovePermissions(resumed)

    const callsBefore = fx.calls.length as number
    const events = await promptAndWait(
      ctx,
      sessionId,
      `req-${requestTag}-call`,
      'Use the MCP tool named fixture_tools__echo: call it with arguments {"value":"g4-real"} and then reply with the tool result.',
      150_000,
    )
    expect(lastTurnEndKind(events)).toBe('completed')
    const callSkipped = options?.warmupCheck?.(events)
    if (callSkipped !== undefined) return { sessionId, warmupEvents, skipped: callSkipped }
    // The decisive evidence: the contributor handler — running inside the
    // host — executed with this session's grant.
    expect(fx.calls.length, `${agentId}: contributor handler executed via MCP`).toBe(callsBefore + 1)
    expect(fx.calls.at(-1)).toMatchObject({ tool: 'echo', args: { value: 'g4-real' } })

    contributor.revoke(grant.grantId)
    const callsAtRevoke = fx.calls.length as number
    const deniedEvents = await promptAndWait(
      ctx,
      sessionId,
      `req-${requestTag}-denied`,
      'Call the MCP tool fixture_tools__echo once more with arguments {"value":"g4-denied"} and report what it returns.',
      150_000,
    )
    expect(lastTurnEndKind(deniedEvents)).toBe('completed')
    // After revoke the gateway refuses before the handler: the in-host call
    // log must not grow. (The agent sees an isError tool result; whether it
    // quotes 'grant-revoked' verbatim is model-dependent, so the hard
    // assertion is on execution, not phrasing.)
    expect(fx.calls.length, `${agentId}: handler stayed silent after revoke`).toBe(callsAtRevoke)
    console.log(`[host-tools] ${agentId} post-revoke output: ${outputText(deniedEvents).slice(0, 400)}`)
    return { sessionId, warmupEvents }
  }

  it.runIf(devinAvailable)(
    'devin acp: contributed tool call + revoke through the real MCP bridge',
    async () => {
      const { sessionId } = await driveRealAgent('devin-tools', 'devin')
      const rt = runtime(hosts[0]!.ctx)
      await rt
        .getSession(sessionId)
        ?.close()
        .catch(() => {})
    },
    500_000,
  )

  it.runIf(agyAvailable)(
    'agy acp: contributed tool call + revoke through the real MCP bridge',
    async (ctx) => {
      const result = await driveRealAgent('agy-tools', 'agy', {
        // agy's backend is machine/account-specific: quota exhaustion, an
        // unsupported API location, or a new CLI without a usable executor all
        // mean the agent cannot call ANY tool. Detect those replies and skip
        // honestly rather than fake a pass.
        warmupCheck: (events) => {
          const output = outputText(events)
          if (output.includes('quota')) {
            return 'agy model quota exhausted — G4 real-agent check BLOCKED until reset'
          }
          if (
            output.includes('plan model not specified') ||
            output.includes('User location is not supported')
          ) {
            return 'agy model backend unavailable on this machine — G4 real-agent check BLOCKED'
          }
          return undefined
        },
      })
      const rt = runtime(hosts[0]!.ctx)
      await rt
        .getSession(result.sessionId)
        ?.close()
        .catch(() => {})
      if (result.skipped !== undefined) ctx.skip(result.skipped)
    },
    500_000,
  )

  it.runIf(opencodeAvailable)(
    'opencode acp: contributed tool call + revoke through the real MCP bridge',
    async () => {
      // OpenCode's default model provider is unauthenticated on this machine;
      // the compatibility matrix records the fix as a per-session
      // set_config_option to the configured deepseek provider — session
      // config only, no global config touched.
      const remote = externalRemote(hosts[0]!.ctx)
      const { sessionId } = await driveRealAgent('opencode-tools', 'opencode', {
        configure: async (id) => {
          const options = (await remote.configOptions({ sessionId: id }, sig())) as {
            id: string
          }[]
          const model = options.find((option) => option.id === 'model') ?? options[0]
          if (model === undefined) return
          await remote.setConfigOption(
            { sessionId: id, optionId: model.id, value: 'deepseek/deepseek-flash' },
            sig(),
          )
        },
      })
      const rt = runtime(hosts[0]!.ctx)
      await rt
        .getSession(sessionId)
        ?.close()
        .catch(() => {})
    },
    500_000,
  )
})
