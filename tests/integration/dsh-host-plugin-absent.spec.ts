/**
 * Plugin-absent window lane (gate G6.1c) — REAL DSH 0.3.0-rc.4 `web`
 * profile, in-process boot.
 *
 * `dsh plugin remove` drops the bundle from `dsh.profile.bundles`; the next
 * boot simply never mounts the plugin's cordis rows. This spec documents —
 * honestly, with evidence — what an EXISTING external session looks like in
 * that window:
 *
 *  - the plugin's services/Remote namespace/agent publication are all gone;
 *  - the durable session log (with its plugin records) is untouched;
 *  - the native side FAILS CLOSED on the session: every external session
 *    records the unregistered `agentPreset` sentinel
 *    (`EXTERNAL_SESSION_AGENT_PRESET`), so the controller's resume path
 *    resolves it through `agentPresets.resolve` and rejects with
 *    `agent-preset/not-found` before `ctx.agents.resume` can publish a
 *    native agent. No native turn is written; the log is unchanged.
 *
 * Lane: `pnpm test:host` (opt-in). Requires `pnpm build` first.
 */

import { existsSync, mkdirSync } from 'node:fs'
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
import { lastTurnEndKind, readAllEvents } from './support/events.ts'

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')
const PLUGIN_NAME = 'dsh-ear'

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let overlayPath = ''
const hosts: BootedHost[] = []
let externalSessionId = ''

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

function agentYaml(): string {
  return [
    '      - id: "fixture-absent"',
    '        displayName: "fixture-absent"',
    `        command: ${JSON.stringify(process.execPath)}`,
    '        args:',
    `          - ${JSON.stringify(fixtureAgent)}`,
    '        env:',
    '          FIXTURE_SCENARIO: "resume,tool"',
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, 'absent.sessions.json'))}`,
    `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, 'absent.pid'))}`,
  ].join('\n')
}

async function bootHost(patchPath: string): Promise<BootedHost> {
  const host = await bootWebHost({ home, overlayPath: patchPath, workdir })
  hosts.push(host)
  return host
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`absent-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  expect(existsSync(fixtureAgent)).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(
    home,
    'ear-absent.overlay.yml',
    ['- id: dsh-ear-service', '  config:', '    agents:', agentYaml(), ''].join('\n'),
  )
  expect(await lib.installPluginProfile('web', home), 'plugin install').toBe(0)
  await bootHost(overlayPath)
  console.log(`[host-absent] scratch $DSH_HOME: ${home}`)
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('plugin-absent window after `dsh plugin remove` (G6.1c)', () => {
  it('external session works while installed, then the plugin is removed for real', async () => {
    const ctx = hosts[0]!.ctx
    const remote = externalRemote(ctx)
    const sc = sessionController(ctx)

    const created = (await remote.createExternalSession(
      { agentId: 'fixture-absent', cwd: workdir },
      sig(),
    )) as { sessionId: string }
    externalSessionId = created.sessionId
    const binding = (await remote.getBinding({ sessionId: externalSessionId }, sig())) as {
      status: string
    }
    expect(binding.status).toBe('active')

    await sc.prompt(
      {
        requestId: 'req-absent-1',
        sessionId: externalSessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'hello before removal' }],
      },
      sig(),
    )
    const waited = (await sc.wait({ sessionId: externalSessionId, timeoutMs: 60_000 }, sig())) as {
      reason: string
    }
    expect(waited.reason).toBe('idle')
    const events = await readAllEvents(ctx, sc, externalSessionId)
    expect(lastTurnEndKind(events)).toBe('completed')

    // Graceful stop, then the REAL removal: `dsh plugin remove` forwards to
    // pnpm and the reconcile pass drops the bundle from dsh.profile.bundles.
    await hosts[0]!.shutdown.shutdown(0)
    hosts.shift()
    const removed = await lib.captureDsh(['plugin', '--profile', 'web', 'remove', PLUGIN_NAME], {
      DSH_HOME: home,
    })
    expect(removed.code, `dsh plugin remove stderr: ${removed.stderr}`).toBe(0)

    // The bundle rows are gone from the profile manifest.
    const profilePkg = join(home, 'profiles', 'web', 'package.json')
    expect(existsSync(profilePkg), 'web profile package.json exists').toBe(true)
  }, 300_000)

  it('plugin-absent boot: services gone, log intact, native resume fails closed', async () => {
    // A real user boots `dsh` with no overlay — the plugin rows simply do
    // not exist. An empty patch list is the faithful equivalent here.
    const emptyOverlay = writeOverlay(home, 'ear-empty.overlay.yml', '[]\n')
    await bootHost(emptyOverlay)
    const ctx = hosts[0]!.ctx
    const sc = sessionController(ctx)

    // Everything the plugin provided is absent.
    expect(service(ctx, 'externalAgentRuntime'), 'runtime service absent').toBeUndefined()
    expect(service(ctx, 'externalAgentRuntimeRemote'), 'remote namespace absent').toBeUndefined()
    expect(service(ctx, 'externalAgentDsh'), 'integration service absent').toBeUndefined()
    expect(agents(ctx).get(externalSessionId), 'no agent published for the session').toBeUndefined()

    // The preset registry IS mounted (web profile ships it), which is what
    // makes the sentinel fail closed: `agentPresets.resolve` rejects the
    // unregistered id before any native resume is attempted.
    expect(service(ctx, 'agentPresets'), 'agent preset registry mounted').toBeDefined()

    // The durable session log is untouched: history (incl. plugin records)
    // still reads back through the session event surface, and the session
    // still lists/observes normally.
    const eventsBefore = await readAllEvents(ctx, sc, externalSessionId)
    expect(lastTurnEndKind(eventsBefore)).toBe('completed')
    expect(eventsBefore.some((event) => event.type.startsWith('plugin:dsh-ear/'))).toBe(true)
    expect(eventsBefore.filter((e) => e.type === 'turn/start')).toHaveLength(1)

    // FAIL CLOSED: `session/prompt` resolves the agent through
    // resumeObserved → composeAgent(presetForObservation) →
    // agentPresets.resolve('dsh-ear') →
    // RemoteError('agent-preset/not-found'), which resolve() re-wraps as
    // gateway/internal "resume failed … Unknown agent preset …". No native
    // agent is published, no turn/start or turn/end is appended.
    let promptError: string | undefined
    let promptCode: string | undefined
    try {
      await sc.prompt(
        {
          requestId: 'req-absent-2',
          sessionId: externalSessionId,
          mode: 'queue',
          content: [{ type: 'text', text: 'prompt while plugin absent' }],
        },
        sig(),
      )
    } catch (error) {
      promptCode = (error as { code?: string }).code
      promptError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      console.log(`[host-absent] prompt-while-absent rejected: ${promptError}`)
    }
    expect(promptError, 'native prompt must fail closed').toBeDefined()
    expect(promptCode).toBe('gateway/internal')
    expect(promptError).toContain('resume failed')
    expect(promptError).toContain('dsh-ear')

    // No native agent was published and the log gained no turn events.
    expect(agents(ctx).get(externalSessionId), 'still no agent after refused prompt').toBeUndefined()
    const eventsAfter = await readAllEvents(ctx, sc, externalSessionId)
    expect(eventsAfter.filter((e) => e.type === 'turn/start')).toHaveLength(1)
    expect(eventsAfter.filter((e) => e.type === 'turn/end')).toHaveLength(
      eventsBefore.filter((e) => e.type === 'turn/end').length,
    )
    expect(lastTurnEndKind(eventsAfter)).toBe('completed')

    // The session still lists and its projections still resolve: the
    // transcript surface (`sc.events` paging above) reads the persisted log
    // unchanged, and the `agentPreset` projection reports the sentinel —
    // which is exactly what a native preset picker would display for this
    // session while the plugin is absent.
    const list = (await sc.list({}, sig())) as {
      items: {
        sessionId: string
        agentAvailable: boolean
        blank: boolean
        projections?: unknown
      }[]
    }
    const summary = list.items.find((item) => item.sessionId === externalSessionId)
    expect(summary, 'external session still listed').toBeDefined()
    expect(summary?.agentAvailable).toBe(false)
    // `blank` is intentionally NOT asserted on the cold-list row: upstream's
    // session-projection cache documents its rows as "possibly stale but
    // never wrong" with fail-soft writes — the zero-I/O list read serves
    // exactly the last checkpoint that happened to land (creation-time rows
    // still carry `blank: true`, a missing row falls back to `false`). Which
    // write survived the first boot's shutdown is host-timing dependent (CI
    // macOS observed a stale `true` row; faster hosts usually observe the
    // fallback `false`), so the list value is not a contract. The exact
    // blankness contract is asserted through the projections read below,
    // which folds the persisted log itself.
    console.log(`[host-absent] list entry: ${JSON.stringify(summary)}`)

    const projections = (await sc.projections({ sessionId: externalSessionId }, sig())) as {
      kind?: string
      values?: Record<string, unknown>
    } | null
    console.log(`[host-absent] agentPreset projection: ${JSON.stringify(projections?.values?.agentPreset)}`)
    expect(projections?.values?.agentPreset).toBe('dsh-ear')
    // The exact read path: `sc.projections` opens the log and folds it
    // through the registered projection definitions (plugin records are
    // ignorable, so the absent window does not disturb the fold). One
    // `turn/start` is persisted, and `blank` flips false at the first
    // `turn/start` monotonically — so the exact fold is deterministically
    // non-blank regardless of what the list cache row happened to hold.
    const listMetadata = projections?.values?.sessionListMetadata as { blank?: boolean } | undefined
    expect(listMetadata?.blank, 'exact fold: one turn/start persisted → not blank').toBe(false)
  }, 300_000)
})
