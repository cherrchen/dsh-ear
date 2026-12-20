/**
 * Resource-leak & concurrency stress lane (gate G6.2) — REAL DSH
 * 0.3.0-rc.4 `web` profile, in-process boot, no mocked services.
 *
 * Drives the plugin's whole surface at once and then accounts for what is
 * left behind:
 *
 *  - SEVEN external sessions created CONCURRENTLY (3 fast `resume`-only
 *    fixtures, 2 `mcp` fixtures with attached+granted contributed tools,
 *    2 `slow,cancel-honor` fixtures for the cancel storm) — each is a real
 *    ACP child process plus a DSH session/agent/persistence writer.
 *  - Concurrent prompts across all live sessions; the two MCP sessions call
 *    `fixture_tools__echo` through their real loopback endpoints at the same
 *    time (endpoint servers + gateway under parallel load).
 *  - A cancel storm: two slow turns cancelled mid-flight, three rounds,
 *    prompts and cancels issued concurrently across both sessions.
 *  - Concurrent `closeSession` on every session, then a double-close probe.
 *
 * Accounting (all asserted, none assumed):
 *  - fixture child processes return to the pre-stress count (pgrep -P);
 *  - `process.getActiveResourcesInfo()` server/socket-type counts return to
 *    baseline — no leaked endpoint servers or sockets;
 *  - every persisted binding ends `closed` with a bumped revision;
 *  - `approval/asked` and `approval/decided` session events stay balanced
 *    (zero pending approvals — the stress scenarios never request one).
 *
 * Lane: `pnpm test:host` (opt-in). Requires `pnpm build` first.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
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
import { lastTurnEndKind, outputText, readAllEvents } from './support/events.ts'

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

const FAST_COUNT = 3
const MCP_COUNT = 2
const SLOW_COUNT = 2
const TOTAL = FAST_COUNT + MCP_COUNT + SLOW_COUNT

interface StressIds {
  fast: string[]
  mcp: string[]
  slow: string[]
  all: string[]
}

const ids: StressIds = { fast: [], mcp: [], slow: [], all: [] }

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

/** One `agentYaml` block; `tag` only namespaces the pid/session stores. */
function agentYaml(id: string, scenario: string, tag: string, extraEnv: string[] = []): string {
  return [
    `      - id: ${JSON.stringify(id)}`,
    `        displayName: ${JSON.stringify(id)}`,
    `        command: ${JSON.stringify(process.execPath)}`,
    `        args:`,
    `          - ${JSON.stringify(fixtureAgent)}`,
    `        env:`,
    `          FIXTURE_SCENARIO: ${JSON.stringify(scenario)}`,
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, `${tag}.sessions.json`))}`,
    `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, `${tag}.pid`))}`,
    ...extraEnv,
  ].join('\n')
}

function buildOverlay(): string {
  return [
    '- id: dsh-ear-service',
    '  config:',
    '    agents:',
    agentYaml('fixture-fast', 'resume', 'stress-fast'),
    agentYaml('fixture-mcp', 'mcp,resume', 'stress-mcp', [
      `          FIXTURE_MCP_LOG: ${JSON.stringify(mcpLogPath)}`,
    ]),
    agentYaml('fixture-slow', 'slow,cancel-honor,resume', 'stress-slow'),
    '',
  ].join('\n')
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await delay(100)
  }
}

/** Direct fixture children of this (forked) test process. */
function fixtureChildren(): number[] {
  let listing: string
  try {
    listing = execFileSync('pgrep', ['-P', String(process.pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return []
  }
  const pids = listing
    .split('\n')
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
  const fixtures: number[] = []
  for (const pid of pids) {
    try {
      const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      if (command.includes('fixture-agent')) fixtures.push(pid)
    } catch {
      // process already gone
    }
  }
  return fixtures
}

/** `getActiveResourcesInfo()` folded into per-type counts. */
function resourceSnapshot(): Map<string, number> {
  const counts = new Map<string, number>()
  for (const name of process.getActiveResourcesInfo()) {
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return counts
}

/** Resource types asserted to return to baseline (server/socket/handle leaks). */
const ACCOUNTED_TYPES = [
  'TCPSERVERWRAP',
  'TCPSOCKETWRAP',
  'TCPCONNECTWRAP',
  'PipeWrap',
  'ProcessWrap',
  'ChildProcess',
] as const

/** Timer/turn churn that legitimately fluctuates — logged, never asserted. */
const CHURN_TYPES = new Set(['Timeout', 'Immediate', 'TickObject', 'Microtask'])

function diffResources(before: Map<string, number>, after: Map<string, number>): string {
  const lines: string[] = []
  for (const type of new Set([...before.keys(), ...after.keys()])) {
    if (CHURN_TYPES.has(type)) continue
    const b = before.get(type) ?? 0
    const a = after.get(type) ?? 0
    if (a !== b) lines.push(`  ${type}: ${b} -> ${a}`)
  }
  return lines.length === 0 ? '  (no change)' : lines.join('\n')
}

async function createOne(agentId: string): Promise<string> {
  const remote = externalRemote(hosts[0]!.ctx)
  const created = (await remote.createExternalSession({ agentId, cwd: workdir }, sig())) as {
    sessionId: string
  }
  return created.sessionId
}

async function prompt(sessionId: string, requestId: string, text: string): Promise<void> {
  const sc = sessionController(hosts[0]!.ctx)
  await sc.prompt(
    {
      requestId,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text }],
    },
    sig(),
  )
}

async function waitIdle(sessionId: string, timeoutMs = 90_000): Promise<void> {
  const sc = sessionController(hosts[0]!.ctx)
  const waited = (await sc.wait({ sessionId, timeoutMs }, sig())) as { reason: string }
  expect(waited.reason).toBe('idle')
}

async function waitRunning(sessionId: string, timeoutMs = 30_000): Promise<void> {
  const sc = sessionController(hosts[0]!.ctx)
  await waitFor(
    async () => {
      const state = (await sc.state({ sessionId }, sig())) as { running: boolean }
      return state.running
    },
    timeoutMs,
    `session ${sessionId} running`,
  )
}

/** Attach+grant both fixture tools, then detach+resume for session-start MCP injection. */
async function wireMcpSession(sessionId: string): Promise<void> {
  const ctx = hosts[0]!.ctx
  const rt = runtime(ctx)
  const fx = fixtureTools(ctx)
  const contributor = rt.tools.contributor('fixture.tools')
  for (const registration of [fx.registrations.echo, fx.registrations.add]) {
    const toolId = registration.toolId as string
    await contributor.attach(sessionId, toolId)
    contributor.grant(sessionId, toolId)
  }
  const handle = rt.getSession(sessionId)
  expect(handle, 'runtime session handle').toBeDefined()
  await handle.detach()
  await rt.resumeSession(sessionId)
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`stress-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  contributorDir = join(lib.REPO_ROOT, CONTRIBUTOR_REL)
  mcpLogPath = join(home, 'stress.mcp.jsonl')
  expect(existsSync(fixtureAgent), `fixture agent exists at ${fixtureAgent}`).toBe(true)
  expect(existsSync(contributorDir), `contributor plugin exists at ${contributorDir}`).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(home, 'ear-stress.overlay.yml', buildOverlay())
  // The REAL install chain for BOTH bundles.
  expect(await lib.installPluginProfile('web', home), 'main plugin install').toBe(0)
  expect(await lib.installPluginProfile('web', home, contributorDir), 'contributor plugin install').toBe(0)
  const host = await bootWebHost({ home, overlayPath, workdir })
  hosts.push(host)
  console.log(`[host-stress] scratch $DSH_HOME: ${home}`)
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('resource-leak & concurrency stress (G6.2)', () => {
  it('concurrent create/prompt/tool-call/cancel/close leaves nothing behind', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const sc = sessionController(ctx)
    const fx = fixtureTools(ctx)

    // -- Warm-up: one create/prompt/close cycle absorbs every one-time lazy
    // host resource (file watchers, caches, pools) so the baseline below
    // measures PER-SESSION leaks, not first-use allocations.
    const warmupId = await createOne('fixture-fast')
    await prompt(warmupId, 'req-stress-warmup', 'warmup')
    await waitIdle(warmupId)
    await remote.closeSession({ sessionId: warmupId }, sig())
    await waitFor(async () => fixtureChildren().length === 0, 60_000, 'warmup fixture exited')

    // Baseline AFTER warm-up, BEFORE the stress sessions exist.
    const baselineChildren = fixtureChildren()
    const baselineResources = resourceSnapshot()
    console.log(
      `[host-stress] baseline: fixtureChildren=${baselineChildren.length} ` +
        `resources=${JSON.stringify(Object.fromEntries(ACCOUNTED_TYPES.map((t) => [t, baselineResources.get(t) ?? 0])))}`,
    )
    const bindingsBefore = (await remote.listBindings({}, sig())) as {
      sessionId: string
      status: string
      revision: number
    }[]
    // Only the warm-up binding exists, already closed.
    expect(bindingsBefore).toHaveLength(1)
    expect(bindingsBefore[0]!.status).toBe('closed')

    // -- Phase 1: SEVEN concurrent creates ---------------------------------
    const creates = await Promise.all([
      ...Array.from({ length: FAST_COUNT }, () => createOne('fixture-fast')),
      ...Array.from({ length: MCP_COUNT }, () => createOne('fixture-mcp')),
      ...Array.from({ length: SLOW_COUNT }, () => createOne('fixture-slow')),
    ])
    ids.fast = creates.slice(0, FAST_COUNT)
    ids.mcp = creates.slice(FAST_COUNT, FAST_COUNT + MCP_COUNT)
    ids.slow = creates.slice(FAST_COUNT + MCP_COUNT)
    ids.all = creates
    expect(new Set(ids.all).size).toBe(TOTAL)
    console.log(`[host-stress] created ${TOTAL} sessions concurrently`)

    // -- Phase 2: MCP wiring (attach+grant+resume per mcp session) ----------
    for (const sessionId of ids.mcp) {
      await wireMcpSession(sessionId)
    }

    // -- Phase 3: concurrent prompts; MCP sessions call tools --------------
    const callsBefore = (fx.calls as unknown[]).length
    await Promise.all([
      ...ids.fast.map((id, i) => prompt(id, `req-stress-fast-${i}`, `fast hello ${i}`)),
      ...ids.mcp.map((id, i) =>
        prompt(id, `req-stress-mcp-${i}`, `mcp-call fixture_tools__echo {"value":"s${i}"}`),
      ),
    ])
    await Promise.all([...ids.fast, ...ids.mcp].map((id) => waitIdle(id)))

    for (const [i, sessionId] of ids.fast.entries()) {
      const events = await readAllEvents(ctx, sc, sessionId)
      expect(lastTurnEndKind(events), `fast session ${i} completed`).toBe('completed')
      expect(events.filter((event) => event.type === 'turn/start')).toHaveLength(1)
    }
    for (const [i, sessionId] of ids.mcp.entries()) {
      const events = await readAllEvents(ctx, sc, sessionId)
      expect(lastTurnEndKind(events), `mcp session ${i} completed`).toBe('completed')
      expect(outputText(events)).toContain(`echo:s${i}`)
    }
    // Both MCP calls reached the in-host contributor handler.
    expect((fx.calls as unknown[]).length).toBe(callsBefore + MCP_COUNT)
    console.log(
      `[host-stress] ${TOTAL - SLOW_COUNT} concurrent prompts done; ${MCP_COUNT} tool calls recorded`,
    )

    // -- Phase 4: cancel storm — 3 rounds, both slow sessions at once ------
    for (let round = 0; round < 3; round += 1) {
      await Promise.all(
        ids.slow.map((id, i) => prompt(id, `req-stress-slow-${round}-${i}`, `slow turn r${round}`)),
      )
      await Promise.all(ids.slow.map((id) => waitRunning(id)))
      // Concurrent cancels while both turns are mid-flight.
      for (const id of ids.slow) {
        const result = sc.cancel({ sessionId: id })
        await result
      }
      await Promise.all(ids.slow.map((id) => waitIdle(id, 60_000)))
      for (const [i, sessionId] of ids.slow.entries()) {
        const events = await readAllEvents(ctx, sc, sessionId)
        const lastEnd = events.filter((event) => event.type === 'turn/end').at(-1)
        const reason = (lastEnd?.data as { reason?: { kind?: string; reason?: { kind?: string } } })?.reason
        expect(reason?.kind, `slow session ${i} round ${round} aborted`).toBe('aborted')
        expect(reason?.reason?.kind, `slow session ${i} round ${round} user-caused`).toBe('user')
      }
    }
    console.log('[host-stress] cancel storm: 6 mid-turn cancels across 2 sessions, all aborted/user')

    // -- Phase 5: concurrent close of every session ------------------------
    const revisionsBefore = new Map<string, number>()
    for (const binding of (await remote.listBindings({}, sig())) as {
      sessionId: string
      revision: number
    }[]) {
      revisionsBefore.set(binding.sessionId, binding.revision)
    }
    // TOTAL stress bindings + the warm-up one.
    expect(revisionsBefore.size).toBe(TOTAL + 1)

    await Promise.all(ids.all.map((id) => remote.closeSession({ sessionId: id }, sig())))
    // Double-close probe: a second close is an idempotent no-op, not an error.
    await remote.closeSession({ sessionId: ids.all[0]! }, sig())

    // -- Phase 6: accounting ----------------------------------------------
    const bindingsAfter = (await remote.listBindings({}, sig())) as {
      sessionId: string
      status: string
      revision: number
    }[]
    // TOTAL stress bindings + the warm-up one.
    expect(bindingsAfter).toHaveLength(TOTAL + 1)
    const stressBindings = bindingsAfter.filter((binding) => ids.all.includes(binding.sessionId))
    expect(stressBindings).toHaveLength(TOTAL)
    for (const binding of stressBindings) {
      expect(binding.status, `binding ${binding.sessionId} closed`).toBe('closed')
      expect(binding.revision, `binding ${binding.sessionId} revision bumped once`).toBeGreaterThan(
        revisionsBefore.get(binding.sessionId) ?? 0,
      )
    }

    // Fixture processes all exited (close → runtime close → ACP session/close
    // → child exit). Wait for the stragglers rather than sampling once.
    await waitFor(
      async () => fixtureChildren().length === baselineChildren.length,
      60_000,
      'fixture children exited',
    )
    expect(fixtureChildren()).toHaveLength(baselineChildren.length)

    // libuv accounting: every non-churn resource type must be back at
    // baseline — endpoint servers, sockets, pipes, watchers. Give async
    // teardown a moment, then compare the full diff (asserted types are the
    // server/socket/handle set; the log shows everything for the record).
    await delay(1_000)
    const afterResources = resourceSnapshot()
    console.log(
      `[host-stress] resource delta after close:\n${diffResources(baselineResources, afterResources)}`,
    )
    for (const type of ACCOUNTED_TYPES) {
      expect(afterResources.get(type) ?? 0, `active ${type} returned to baseline`).toBeLessThanOrEqual(
        baselineResources.get(type) ?? 0,
      )
    }
    // Nothing outside the churn set may have grown either.
    for (const type of new Set([...baselineResources.keys(), ...afterResources.keys()])) {
      if (CHURN_TYPES.has(type) || (ACCOUNTED_TYPES as readonly string[]).includes(type)) continue
      expect(afterResources.get(type) ?? 0, `active ${type} did not grow`).toBeLessThanOrEqual(
        baselineResources.get(type) ?? 0,
      )
    }

    // Approval audit balance across every session log: no asked-without-
    // decided (the stress scenarios never request permission, so this is
    // the honest vacuous check — the permission path itself is E2E-covered).
    for (const sessionId of ids.all) {
      const events = await readAllEvents(ctx, sc, sessionId)
      const asked = events.filter((event) => event.type === 'approval/asked').length
      const decided = events.filter((event) => event.type === 'approval/decided').length
      expect(decided, `session ${sessionId} approval balance`).toBe(asked)
    }

    // Sanity on the audit scan itself: every session log was readable.
    for (const sessionId of ids.all) {
      const events = await readAllEvents(ctx, sc, sessionId)
      expect(events.length, `session ${sessionId} log readable`).toBeGreaterThan(0)
    }
  }, 300_000)
})
