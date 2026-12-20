/**
 * `/api` wire lane for the `externalAgentRuntime` Remote namespace.
 *
 * The other host specs call `ctx.externalAgentRuntimeRemote` in-process —
 * the same object the Remote gateway dispatches to, but NOT the wire path a
 * browser client actually travels. This spec proves the whole chain the
 * client bundle relies on:
 *
 *   POST /api/externalAgentRuntime/<method>
 *     → client-connection shared-channel fetch handler (cookie auth)
 *     → api-gateway `/api` interceptor → typert descriptor resolution
 *       (param names `request`/`signal` become the wire contract)
 *     → ExternalAgentRuntimeRemoteService method
 *
 * Authentication mirrors the browser exactly: the `webserver/entry-url`
 * collector mints the launch-token URL (the same one the `dsh web` startup
 * print carries), the token exchange trades it for the signed session
 * cookie, and every `/api` POST carries that cookie plus the
 * `Origin` header a real browser would send.
 *
 * Lane: `pnpm test:host` (opt-in; shares `vitest.host.config.ts`). Requires
 * `pnpm build` first — the profile installs the plugin package's `lib/`.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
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

const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')

interface WireEvent {
  readonly seq: number
  readonly type: string
  readonly data: unknown
}

interface RpcEnvelope {
  readonly type: string
  readonly rpcId: string
  readonly result:
    | { readonly ok: true; readonly value: unknown }
    | {
        readonly ok: false
        readonly error: { readonly code: string; readonly message: string; readonly details?: unknown }
      }
}

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let host: BootedHost | undefined
let origin = ''
let cookie = ''

const ids = { main: '', perm: '' }

function sig(): AbortSignal {
  return AbortSignal.timeout(120_000)
}

function sessionController(ctx: unknown): any {
  return service(ctx, 'sessionController')
}

/** One `agentYaml` block per configured fixture agent. */
function agentYaml(id: string, scenario: string): string {
  return [
    `      - id: ${JSON.stringify(id)}`,
    `        displayName: ${JSON.stringify(id)}`,
    `        command: ${JSON.stringify(process.execPath)}`,
    `        args:`,
    `          - ${JSON.stringify(fixtureAgent)}`,
    `        env:`,
    `          FIXTURE_SCENARIO: ${JSON.stringify(scenario)}`,
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, `${id}.sessions.json`))}`,
  ].join('\n')
}

function buildOverlay(): string {
  return [
    '- id: dsh-ear-service',
    '  config:',
    '    agents:',
    agentYaml('wire-main', 'rich,resume,config-categories,modes'),
    agentYaml('wire-perm', 'permission-full,resume'),
    '',
  ].join('\n')
}

async function readAllEvents(ctx: unknown, sc: any, sessionId: string): Promise<WireEvent[]> {
  const live = service<any>(ctx, 'sessions').get(sessionId) as
    { snapshotEvents(): readonly { seq: number; type: string; data: unknown }[] } | undefined
  if (live !== undefined) {
    return live.snapshotEvents().map((event) => ({
      seq: event.seq,
      type: event.type,
      data: event.data,
    }))
  }
  return []
}

function pluginRecords(events: readonly WireEvent[], kind: string): WireEvent[] {
  return events.filter((event) => event.type === `plugin:dsh-ear/${kind}`)
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await delay(100)
  }
}

/**
 * One `/api` RPC exactly as the browser's `connection.rpc.call` issues it:
 * POST `<origin>/api/<namespace>/<method>` with the client-request envelope
 * `{type, rpcId, method, payload:{args}}`.
 */
async function apiCall(method: string, request: Record<string, unknown>): Promise<RpcEnvelope['result']> {
  const rpcId = randomUUID()
  const endpoint = `externalAgentRuntime/${method}`
  const response = await fetch(`${origin}/api/${endpoint}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie,
      origin,
    },
    body: JSON.stringify({
      type: 'client-request',
      rpcId,
      method: endpoint,
      payload: { args: { request } },
    }),
  })
  expect(response.status, `POST /api/${endpoint} status`).toBe(200)
  const envelope = (await response.json()) as RpcEnvelope
  expect(envelope.type).toBe('server-response')
  expect(envelope.rpcId).toBe(rpcId)
  return envelope.result
}

async function apiOk<T>(method: string, request: Record<string, unknown>): Promise<T> {
  const result = await apiCall(method, request)
  expect(result.ok, `externalAgentRuntime/${method} ok`).toBe(true)
  if (!result.ok) throw new Error(`unreachable: ${method} failed`)
  return result.value as T
}

beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`api-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  expect(existsSync(fixtureAgent), `fixture agent exists at ${fixtureAgent}`).toBe(true)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  const overlayPath = writeOverlay(home, 'ear-api.overlay.yml', buildOverlay())
  const installCode = await lib.installPluginProfile('web', home)
  expect(installCode, 'dsh plugin --profile web add exits 0').toBe(0)
  host = await bootWebHost({ home, overlayPath, workdir })

  const ctx = host.ctx
  const webServer = service<any>(ctx, 'webServer')
  origin = webServer.getOrigin() as string
  expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

  // The browser's auth exchange: the `webserver/entry-url` collector mints
  // the launch-token URL; moving that token onto `/connect` trades it for
  // the signed API session cookie (302 → ./api/remote.mux). Every later
  // `/api` POST authenticates with that cookie.
  const entries: { label: string; url: string; open?: boolean }[] = []
  ;(ctx as any).emit(webServer, 'webserver/entry-url', `${origin}/`, entries)
  const entry = entries.find((candidate) => candidate.label === 'dsh web')
  expect(entry?.url).toBeDefined()
  const launch = new URL(entry!.url)
  const connect = new URL('/connect', origin)
  connect.searchParams.set('token', launch.searchParams.get('token') ?? '')
  expect(connect.searchParams.get('token')).not.toBe('')
  const exchange = await fetch(connect, {
    redirect: 'manual',
  })
  expect(exchange.status).toBe(302)
  const setCookies = exchange.headers.getSetCookie()
  expect(setCookies.length).toBeGreaterThan(0)
  cookie = setCookies[0]!.split(';', 1)[0]!
  expect(cookie).toContain('=')
}, 600_000)

afterAll(async () => {
  await host?.shutdown.shutdown(0).catch(() => {})
}, 120_000)

describe('/api wire: externalAgentRuntime namespace', () => {
  it('listAgents returns the configured definitions over the wire', async () => {
    const agents = await apiOk<{ id: string }[]>('listAgents', {})
    for (const agent of agents) {
      expect(agent).not.toHaveProperty('launch')
      expect(agent).not.toHaveProperty('runtimeOptions')
    }
    const ids = agents.map((agent) => agent.id)
    expect(ids).toContain('wire-main')
    expect(ids).toContain('wire-perm')
  })

  it('createExternalSession + getBinding round-trip the durable binding', async () => {
    const created = await apiOk<{ sessionId: string }>('createExternalSession', {
      agentId: 'wire-main',
      cwd: workdir,
    })
    ids.main = created.sessionId
    expect(ids.main).not.toBe('')

    const binding = await apiOk<{
      status: string
      host?: { kind: string }
      agentDefinitionId: string
    }>('getBinding', { sessionId: ids.main })
    expect(binding.status).toBe('active')
    expect(binding.host?.kind).toBe('dsh')
    expect(binding.agentDefinitionId).toBe('wire-main')
  })

  it('configOptions + setConfigOption drive the runtime-owned config over the wire', async () => {
    const ctx = host!.ctx
    const sc = sessionController(ctx)
    // Attach the harness so the session advertises its negotiated config.
    await sc.prompt(
      {
        requestId: 'req-api-1',
        sessionId: ids.main,
        mode: 'queue',
        content: [{ type: 'text', text: 'hello wire' }],
      },
      sig(),
    )
    const waited = (await sc.wait({ sessionId: ids.main, timeoutMs: 60_000 }, sig())) as {
      reason: string
    }
    expect(waited.reason).toBe('idle')

    const options = await apiOk<
      { id: string; category?: string; currentValue: string; values: { value: string }[] }[]
    >('configOptions', { sessionId: ids.main })
    const byId = new Map(options.map((option) => [option.id, option]))
    expect(byId.get('model')?.category).toBe('model')
    expect(byId.get('effort')?.category).toBe('thought_level')
    expect(byId.has('acp.mode')).toBe(true)
    expect(byId.get('verbose')?.currentValue).toBe('false')

    const updated = await apiOk<typeof options>('setConfigOption', {
      sessionId: ids.main,
      optionId: 'model',
      value: 'smart',
    })
    expect(updated.find((option) => option.id === 'model')?.currentValue).toBe('smart')

    // The harness really applied it: the fixture's persisted session record
    // carries the new currentValue.
    const store = JSON.parse(readFileSync(join(home, 'wire-main.sessions.json'), 'utf8')) as {
      sessions: Record<string, { configOptions?: { id: string; currentValue: unknown }[] }>
    }
    const externalId = Object.keys(store.sessions)[0]!
    const model = store.sessions[externalId]?.configOptions?.find((o) => o.id === 'model')
    expect(model?.currentValue).toBe('smart')
  })

  it('respondToPermission answers a pending harness ask over the wire', async () => {
    const ctx = host!.ctx
    const sc = sessionController(ctx)
    const created = await apiOk<{ sessionId: string }>('createExternalSession', {
      agentId: 'wire-perm',
      cwd: workdir,
    })
    ids.perm = created.sessionId

    await sc.prompt(
      {
        requestId: 'req-api-perm',
        sessionId: ids.perm,
        mode: 'queue',
        content: [{ type: 'text', text: 'do the privileged thing' }],
      },
      sig(),
    )

    // Wait for the permission.requested record, then answer it through the
    // Remote namespace — the same call the plugin's own UI would issue.
    let requestId: string | undefined
    await waitFor(async () => {
      const events = await readAllEvents(ctx, sc, ids.perm)
      const record = pluginRecords(events, 'permission')
        .map((event) => event.data as { event?: { type?: string; request?: { id?: string } } })
        .find((data) => data.event?.type === 'permission.requested')
      requestId = record?.event?.request?.id
      return requestId !== undefined
    }, 30_000)
    expect(requestId).toBeDefined()

    await apiOk('respondToPermission', {
      sessionId: ids.perm,
      requestId,
      outcome: { kind: 'selected', optionId: 'allow-once' },
    })

    const waited = (await sc.wait({ sessionId: ids.perm, timeoutMs: 30_000 }, sig())) as {
      reason: string
    }
    expect(waited.reason).toBe('idle')

    const events = await readAllEvents(ctx, sc, ids.perm)
    const resolved = pluginRecords(events, 'permission')
      .map((event) => event.data as { event?: { type?: string; outcome?: unknown } })
      .find((data) => data.event?.type === 'permission.resolved')
    expect(resolved?.event?.outcome).toMatchObject({
      kind: 'selected',
      optionId: 'allow-once',
    })
    const deltas = pluginRecords(events, 'output')
      .map((event) => JSON.stringify(event.data))
      .join('\n')
    expect(deltas).toContain('perm:allow-once')
  })

  it('closeSession marks the binding closed over the wire', async () => {
    await apiOk('closeSession', { sessionId: ids.main })
    const binding = await apiOk<{ status: string }>('getBinding', { sessionId: ids.main })
    expect(binding.status).toBe('closed')
  })

  it('unknown sessions surface the typed not-found error over the wire', async () => {
    const result = await apiCall('getBinding', { sessionId: 'session-that-never-existed' })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.error.code).toBe('external-agent/not-found')
  })
})
