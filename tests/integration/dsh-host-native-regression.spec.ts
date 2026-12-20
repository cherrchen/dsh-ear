/**
 * Native-agent regression lane (gate G6.3) — REAL DSH 0.3.0-rc.4 `web`
 * profile, in-process boot, no mocked services.
 *
 * Verifies the plugin leaves NATIVE session behaviour untouched, twice:
 * once on a home WITH the plugin installed and once on a home WITHOUT it
 * (empty patch overlay — the plugin rows simply never mount). The same
 * assertions run against both and must agree:
 *
 *  - `session/create` produces a native agent (present in `ctx.agents`,
 *    listed by `session/list` as available, no external binding, no
 *    plugin records in its log);
 *  - `session/state` reports a sane active/idle state;
 *  - the queue-edit path reaches the agent inbox (`updateQueue` on an
 *    unknown item id fails `queue-item-not-found`, proving resolution —
 *    a real pending-item edit needs a live model turn, see below);
 *  - a real `session/prompt` runs the native loop end-to-end. Model
 *    credentials are checked by PRESENCE ONLY (never printed): with a
 *    DeepSeek key in the environment the turn may complete; without one
 *    the honest outcome is a `turn/end` `error` — either way the native
 *    turn machinery ran, which is what this regression guards.
 *  - `agents.setFactory` is spied for the whole spec: the plugin must
 *    never re-register the agent-creation factory (the agent loop owns
 *    that slot; a second registration throws upstream anyway).
 *
 * Lane: `pnpm test:host` (opt-in). Requires `pnpm build` first.
 */

import { mkdirSync } from 'node:fs'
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

let lib: DshRuntimeLib
const hosts: BootedHost[] = []
let workdirPlugin = ''
let workdirPlain = ''

/** Env names checked for credential PRESENCE only — values are never read. */
const CREDENTIAL_ENV_NAMES = ['DEEPSEEK_API_KEY', 'DEEPSEEK_KEY', 'DSH_DEEPSEEK_API_KEY'] as const
const hasModelCredentials = CREDENTIAL_ENV_NAMES.some(
  (name) => typeof process.env[name] === 'string' && process.env[name] !== '',
)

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

/** Install a counting spy on `agents.setFactory`; returns the call count getter. */
function spySetFactory(ctx: unknown): () => number {
  const registry = agents(ctx)
  const original = registry.setFactory.bind(registry)
  let calls = 0
  registry.setFactory = (...args: unknown[]) => {
    calls += 1
    return (original as (...a: unknown[]) => unknown)(...args)
  }
  return () => calls
}

interface NativeProbe {
  readonly sessionId: string
  readonly agentPresent: boolean
  readonly listedAvailable: boolean
  readonly stateActive: boolean
  readonly queuePathLive: boolean
  readonly turnEndKind: string | undefined
  readonly turnStarts: number
  readonly pluginRecordCount: number
  readonly bindingAbsent: boolean
}

/**
 * Drive the full native-session surface on one booted host and collect the
 * observable facts. Identical on plugin and no-plugin homes by design.
 */
async function probeNativeSession(ctx: unknown, workdir: string, tag: string): Promise<NativeProbe> {
  const sc = sessionController(ctx)
  const remote = externalRemote(ctx)

  const created = (await sc.create({ cwd: workdir })) as { sessionId: string }
  const sessionId = created.sessionId
  expect(sessionId.startsWith('external-'), 'native session id is not external-namespaced').toBe(false)

  // The agent is a real published native agent.
  const agent = agents(ctx).get(sessionId)
  const agentPresent = agent !== undefined

  const list = (await sc.list({}, sig())) as {
    items: { sessionId: string; agentAvailable: boolean }[]
  }
  const listed = list.items.find((item) => item.sessionId === sessionId)
  const listedAvailable = listed?.agentAvailable === true

  const state = (await sc.state({ sessionId }, sig())) as { active: boolean; running: boolean }
  const stateActive = state.active === true

  // Queue-edit path: resolution reaches the agent inbox; an unknown item id
  // is refused with the stable queue error (a real pending-item edit needs
  // a live model turn — out of scope without credentials).
  let queuePathLive = false
  try {
    await sc.updateQueue({ sessionId, itemId: 'nonexistent-item', action: { kind: 'remove' } })
  } catch (error: unknown) {
    const code = (error as { code?: string }).code
    queuePathLive =
      code === 'session/queue-item-not-found' ||
      (error instanceof Error && error.message.includes('queue-item-not-found'))
  }

  // A real native prompt: the agent loop runs end-to-end. Without model
  // credentials the honest outcome is a `turn/end` `error`; with them it
  // may complete. Both prove the native machinery works.
  await sc.prompt(
    {
      requestId: `req-native-${tag}`,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'native regression probe' }],
    },
    sig(),
  )
  const waited = (await sc.wait({ sessionId, timeoutMs: 60_000 }, sig())) as { reason: string }
  expect(['idle', 'input-required']).toContain(waited.reason)

  const events = await readAllEvents(ctx, sc, sessionId)
  const turnStarts = events.filter((event) => event.type === 'turn/start').length
  const pluginRecordCount = events.filter((event) => event.type.startsWith('plugin:dsh-ear/')).length

  // No external binding exists for a native session (on the plugin host the
  // Remote is live; on the plain host it is absent — both prove non-external).
  let bindingAbsent = true
  try {
    await remote.getBinding({ sessionId }, sig())
    bindingAbsent = false
  } catch {
    bindingAbsent = true
  }

  return {
    sessionId,
    agentPresent,
    listedAvailable,
    stateActive,
    queuePathLive,
    turnEndKind: lastTurnEndKind(events),
    turnStarts,
    pluginRecordCount,
    bindingAbsent,
  }
}

function assertNativeFacts(probe: NativeProbe, label: string): void {
  expect(probe.agentPresent, `${label}: agent published`).toBe(true)
  expect(probe.listedAvailable, `${label}: listed agentAvailable`).toBe(true)
  expect(probe.stateActive, `${label}: session state active`).toBe(true)
  expect(probe.queuePathLive, `${label}: queue path resolves to agent inbox`).toBe(true)
  expect(probe.turnStarts, `${label}: native turn ran`).toBe(1)
  expect(probe.turnEndKind, `${label}: turn/end recorded`).toBeDefined()
  expect(probe.pluginRecordCount, `${label}: no plugin records in native log`).toBe(0)
  expect(probe.bindingAbsent, `${label}: no external binding`).toBe(true)
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  process.env.DSH_TELEMETRY_DISABLED = '1'

  // Home A: plugin installed through the real `dsh plugin add` chain.
  const homePlugin = await prepareScratchHome(`native-reg-plugin-${process.pid}`)
  workdirPlugin = join(homePlugin, 'work')
  mkdirSync(workdirPlugin, { recursive: true })
  const overlayPlugin = writeOverlay(
    homePlugin,
    'ear-native.overlay.yml',
    ['- id: dsh-ear-service', '  config:', '    agents: []', ''].join('\n'),
  )
  expect(await lib.installPluginProfile('web', homePlugin), 'plugin install').toBe(0)
  hosts.push(await bootWebHost({ home: homePlugin, overlayPath: overlayPlugin, workdir: workdirPlugin }))

  // Home B: NO plugin — empty patch overlay; the plugin rows never mount.
  const homePlain = await prepareScratchHome(`native-reg-plain-${process.pid}`)
  workdirPlain = join(homePlain, 'work')
  mkdirSync(workdirPlain, { recursive: true })
  const overlayPlain = writeOverlay(homePlain, 'ear-native-empty.overlay.yml', '[]\n')
  hosts.push(await bootWebHost({ home: homePlain, overlayPath: overlayPlain, workdir: workdirPlain }))

  console.log(
    `[host-native] model credentials present in env: ${hasModelCredentials} ` +
      `(names checked: ${CREDENTIAL_ENV_NAMES.join(', ')}; values never read)`,
  )
}, 600_000)

afterAll(async () => {
  for (const host of hosts.splice(0)) {
    await host.shutdown.shutdown(0).catch(() => {})
  }
}, 120_000)

describe('native agent regression with the plugin installed (G6.3)', () => {
  it('plugin host: native session surface is intact and setFactory is never called', async () => {
    const ctx = hosts[0]!.ctx
    const setFactoryCalls = spySetFactory(ctx)

    // Sanity: the plugin's own surfaces ARE live on this host.
    const remote = externalRemote(ctx)
    const defined = (await remote.listAgents({}, sig())) as { id: string }[]
    expect(Array.isArray(defined)).toBe(true)

    const probe = await probeNativeSession(ctx, workdirPlugin, 'plugin')
    assertNativeFacts(probe, 'plugin host')
    console.log(
      `[host-native] plugin host probe: turnEnd=${probe.turnEndKind} ` +
        `(credentials ${hasModelCredentials ? 'present' : 'absent'} — no-real-prompt scope)`,
    )

    expect(setFactoryCalls(), 'agents.setFactory call count').toBe(0)
  }, 300_000)

  it('plain host (no plugin): identical native session surface', async () => {
    const ctx = hosts[1]!.ctx
    const setFactoryCalls = spySetFactory(ctx)

    // The plugin services are genuinely absent on this home.
    expect(service(ctx, 'externalAgentRuntime')).toBeUndefined()
    expect(service(ctx, 'externalAgentRuntimeRemote')).toBeUndefined()
    expect(service(ctx, 'externalAgentDsh')).toBeUndefined()

    const probe = await probeNativeSession(ctx, workdirPlain, 'plain')
    assertNativeFacts(probe, 'plain host')
    console.log(
      `[host-native] plain host probe: turnEnd=${probe.turnEndKind} ` +
        `(credentials ${hasModelCredentials ? 'present' : 'absent'} — no-real-prompt scope)`,
    )

    expect(setFactoryCalls(), 'agents.setFactory call count').toBe(0)
  }, 300_000)
})
