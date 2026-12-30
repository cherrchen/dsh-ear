/**
 * Shared boot helpers for the browser E2E lane.
 *
 * Reuses the real-host machinery (`tests/integration/support/host.ts`) —
 * the same `dsh plugin --profile web add` install + in-process `runProfile`
 * boot the host lane uses — then hands Playwright the launch-token URL the
 * `dsh` CLI itself prints on startup.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import {
  bootWebHost,
  dshRuntimeLib,
  prepareScratchHome,
  service,
  writeOverlay,
  type BootedHost,
  type DshRuntimeLib,
} from '../integration/support/host.ts'

export { service }
export type { BootedHost, DshRuntimeLib }
export { bootWebHost, dshRuntimeLib, prepareScratchHome, writeOverlay }

export const FIXTURE_REL = join('..', 'adapter-acp', 'test', 'fixtures', 'fixture-agent.mjs')

/** Artifact root for this run (`artifacts/e2e/<date>/`, gitignored). */
export function artifactDir(...segments: string[]): string {
  const root = process.env.E2E_ARTIFACT_DIR ?? 'artifacts/e2e/local'
  const dir = join(root, ...segments)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** One `agentYaml` block per configured fixture agent. */
export function agentYaml(
  home: string,
  fixtureAgent: string,
  id: string,
  scenario: string,
  tag: string,
  models?: readonly string[],
  displayName?: string,
): string {
  return [
    `      - id: ${JSON.stringify(id)}`,
    `        displayName: ${JSON.stringify(displayName ?? id)}`,
    `        command: ${JSON.stringify(process.execPath)}`,
    `        args:`,
    `          - ${JSON.stringify(fixtureAgent)}`,
    `        env:`,
    `          FIXTURE_SCENARIO: ${JSON.stringify(scenario)}`,
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, `${tag}.sessions.json`))}`,
    `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, `${tag}.pid`))}`,
    ...(models === undefined || models.length === 0
      ? []
      : ['        models:', ...models.map((model) => `          - ${model}`)]),
  ].join('\n')
}

/** The `--patch` overlay configuring `agents[]` for the service row. */
export function buildOverlay(entries: readonly string[]): string {
  return ['- id: dsh-ear-service', '  config:', '    agents:', ...entries, ''].join('\n')
}

/**
 * Patch entries every e2e boot applies on top of the agent roster.
 *
 * `ui-settings-models` defaults `credentialOnboarding: true`, which makes the
 * first-run `DeepSeekOnboardingDialog` auto-mount the account `SignInDialog`
 * whenever no provider credential exists — and it re-mounts on every models
 * store refresh, so dismissing it is a race the test cannot win. The web
 * profile has no native credential shell, but the e2e lane never exercises
 * native model calls, so the honest fix is the plugin's own public config:
 * `credentialOnboarding: false` leaves the step available on explicit request
 * (settings UI) while never auto-showing it.
 */
export const E2E_OVERLAY_TAIL = [
  '- id: ui-settings-models',
  '  config:',
  '    credentialOnboarding: false',
  '',
].join('\n')

/** The bound origin of a booted web host (`http://127.0.0.1:<port>`). */
export function originOf(host: BootedHost): string {
  return service<any>(host.ctx, 'webServer').getOrigin() as string
}

/**
 * The URL a real browser opens: the `webserver/entry-url` collector mints the
 * launch-token URL exactly the way the `dsh web` startup print does (0.3.0
 * retired `connection.authenticatedUrl`; the token plugin contributes the
 * entry through this event). The index route trades the token for the signed
 * session cookie and redirects to the clean app URL; Playwright follows the
 * redirect and keeps the cookie.
 */
export function appUrl(host: BootedHost): string {
  const origin = originOf(host)
  const webServer = service<any>(host.ctx, 'webServer')
  const entries: { label: string; url: string; open?: boolean }[] = []
  ;(host.ctx as any).emit(webServer, 'webserver/entry-url', `${origin}/`, entries)
  const entry = entries.find((candidate) => candidate.label === 'dsh web')
  if (entry?.url === undefined) throw new Error('webserver/entry-url contributed no `dsh web` launch URL')
  return entry.url
}

/** Open the app the way `dsh` tells the user to: token URL → cookie → SPA. */
export async function openApp(page: Page, host: BootedHost): Promise<void> {
  await page.goto(appUrl(host), { waitUntil: 'domcontentloaded' })
}

export interface ApiResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly code?: string; readonly message?: string }
}

/**
 * One `/api` RPC issued from inside the page — same origin, so the session
 * cookie the token exchange set authenticates it exactly like the client
 * bundle's `connection.rpc.call`. Returns the server-response `result`.
 */
export async function apiCall(
  page: Page,
  namespace: string,
  method: string,
  request: Record<string, unknown>,
): Promise<ApiResult> {
  const endpoint = `${namespace}/${method}`
  const rpcId = randomUUID()
  return page.evaluate(
    async ({ endpoint: ep, rpcId: id, request: req }) => {
      const response = await fetch(`/api/${ep}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: id,
          method: ep,
          payload: { args: { request: req } },
        }),
      })
      const envelope = (await response.json()) as {
        type?: string
        result?: { ok: boolean; value?: unknown; error?: { code?: string; message?: string } }
      }
      return envelope.result ?? { ok: false, error: { message: `HTTP ${response.status}` } }
    },
    { endpoint, rpcId, request },
  )
}

/**
 * Register `path` as a Workspace through the public `workspace/create`
 * remote. External sessions only get a usable composer when their cwd
 * resolves to a registered workspace (the hero composer is workspace-gated),
 * so e2e scenarios point the create dialog at a workspace-owned directory.
 */
export async function createWorkspace(page: Page, path: string): Promise<void> {
  const result = await apiCall(page, 'workspace', 'create', { path })
  if (!result.ok) {
    throw new Error(`workspace/create failed: ${JSON.stringify(result.error)}`)
  }
}

/**
 * Dismiss every first-run surface currently blocking the app, in whatever
 * order they arrive. They mount asynchronously and can re-appear minutes
 * into a run — the models-settings join that gates the credential step
 * resolves long after page load — so callers re-run this sweep before
 * interactions that pointer events could hit a modal mask on:
 *
 * - preview welcome notice ("Continue");
 * - `SignInDialog` (account OAuth card: "Sign in" primary + "Add API key"
 *   outline + an X close) — ONLY the X/`Close` is safe: the primary button
 *   starts a real OAuth attempt;
 * - `OnboardingModal` credential editor ("Configure later" completes
 *   without a key; "Save and continue" also completes).
 *
 * The sweep continues until no dialog is visible AND the app root is no
 * longer inert, bounded so a genuinely stuck modal still fails loudly.
 * Returns the names of the surfaces it dismissed for the test log.
 */
export async function dismissBlockingDialogs(page: Page, maxRounds = 40): Promise<string[]> {
  const dismissed: string[] = []
  // The onboarding modal re-renders while its settings write is in flight,
  // so a normal click can chase a detaching node forever. dispatchEvent
  // fires the handler without the actionability dance.
  const clickButton = async (dialog: Locator, name: string | RegExp): Promise<boolean> => {
    const button = dialog.getByRole('button', { name })
    if ((await button.count()) === 0) return false
    await button.first().dispatchEvent('click', undefined, { timeout: 10_000 })
    return true
  }
  for (let round = 0; round < maxRounds; round += 1) {
    const dialogs = page.getByRole('dialog')
    const count = await dialogs.count()
    let acted = false
    for (let index = count - 1; index >= 0; index -= 1) {
      const dialog = dialogs.nth(index)
      if (!(await dialog.isVisible().catch(() => false))) continue
      const text = (await dialog.innerText().catch(() => '')).slice(0, 300)
      console.log(`[first-run] dialog: ${text.replace(/\s+/g, ' ').slice(0, 140)}`)
      if (text.includes('still in preview')) {
        await clickButton(dialog, 'Continue')
        dismissed.push('preview-notice')
        acted = true
      } else if (text.includes('Sign in to your DeepSeek account') || /Add API ?[Kk]ey/i.test(text)) {
        // SignInDialog / onboarding sign-in card: the X close (aria-label
        // "Close") completes the step. NEVER click the primary "Sign in" —
        // it starts a real OAuth attempt.
        const closed = await clickButton(dialog, 'Close')
        if (!closed) await clickButton(dialog, /^close$|关闭/i)
        dismissed.push('sign-in-gate')
        acted = true
      } else if (/api key|API key|API キー/i.test(text)) {
        // Onboarding credential step: "Configure later" completes without a
        // key; fall back to Close for locale variants.
        const later = await clickButton(dialog, /configure later|later|skip/i)
        if (!later) await clickButton(dialog, 'Close')
        dismissed.push('onboarding')
        acted = true
      } else {
        console.log('[first-run] unrecognized dialog left in place')
      }
    }
    const inert = await page.evaluate(() => document.getElementById('root')?.inert === true)
    if (!acted && count === 0 && !inert) return dismissed
    await page.waitForTimeout(800)
  }
  return dismissed
}

/**
 * Dismiss the first-run surfaces a fresh `$DSH_HOME` always shows. They
 * arrive asynchronously and in varying order, so this runs once per page
 * load after the composer proves the app shell is up; later arrivals are
 * handled by {@link dismissBlockingDialogs} at each interaction point.
 */
export async function dismissFirstRun(page: Page): Promise<string[]> {
  // The composer is the app's readiness signal — the event WebSocket keeps
  // `networkidle` from ever firing.
  await page.locator('[role="textbox"]').first().waitFor({ state: 'visible', timeout: 90_000 })
  return dismissBlockingDialogs(page)
}

/** Persist one screenshot into the dated artifact dir. */
export async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(artifactDir(), `${name}.png`), fullPage: false })
}

export interface WireEvent {
  readonly seq: number
  readonly type: string
  readonly data: unknown
}

/** Live-session event snapshot (announced sessions only — enough for e2e). */
export function snapshotEvents(ctx: unknown, sessionId: string): WireEvent[] {
  const live = service<any>(ctx, 'sessions').get(sessionId) as
    { snapshotEvents(): readonly { seq: number; type: string; data: unknown }[] } | undefined
  if (live === undefined) return []
  return live.snapshotEvents().map((event) => ({
    seq: event.seq,
    type: event.type,
    data: event.data,
  }))
}

export function pluginRecords(events: readonly WireEvent[], kind: string): WireEvent[] {
  return events.filter((event) => event.type === `plugin:dsh-ear/${kind}`)
}

export function readFixtureStore(
  home: string,
  tag: string,
): {
  counter: number
  sessions: Record<string, { configOptions?: { id: string; currentValue: unknown }[] }>
} {
  const file = join(home, `${tag}.sessions.json`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function writeJsonArtifact(name: string, value: unknown): string {
  const path = join(artifactDir(), `${name}.json`)
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
  return path
}

export function readJsonArtifact<T>(name: string): T | undefined {
  const path = join(artifactDir(), `${name}.json`)
  if (!existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

export { randomUUID }

/**
 * Expand the folded disclosures so member nodes become visible. Two
 * nested layers exist: the `turn-process` seat button (mounts only once
 * the Turn is closed) and each `[data-step-process]` group header, whose
 * body carries `hidden` while collapsed.
 */
export async function expandTurnProcess(page: Page): Promise<void> {
  const button = page.locator('[data-chat-flow-kind="turn-process"] button').first()
  await button.waitFor({ state: 'visible', timeout: 20_000 }).catch(() => {})
  if (await button.isVisible().catch(() => false)) {
    if ((await button.getAttribute('data-open')) === null) {
      await button.click()
      await page.waitForTimeout(600)
    }
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const collapsed = page.locator('[data-step-process] button[aria-expanded="false"]').first()
    if ((await collapsed.count()) === 0) return
    await collapsed.click().catch(() => {})
    await page.waitForTimeout(500)
  }
}
