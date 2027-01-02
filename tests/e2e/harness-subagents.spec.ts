/**
 * Browser E2E lane — ADR-0016 harness-OWNED child sessions.
 *
 * One real DSH `web` profile + Chromium. A fixture harness session emits
 * real ACP v1 Subagents traffic; the projection materializes each child as
 * a native one-shot subagent session. The lane drives the parent's native
 * subagent UI exactly like a user would:
 *
 * 1. `sub-basic` — a completed child: opened from the parent's catalog, the
 *    composer is the native READ-ONLY notice (never a textbox), the header
 *    badge carries the Subagent/Read-only source label, and only the child's
 *    own output renders;
 * 2. `sub-cancellable` — a still-running child: screenshot mid-run, then the
 *    badge's Stop button cancels it through the real wire;
 * 3. `sub-nested` — the grandchild is cataloged on the outer child's page;
 * 4. `sub-outlive` + host restart — the outliving child reads back
 *    disconnected, still openable read-only.
 *
 * Screenshots land in `artifacts/e2e/<date>/` and are copied to
 * `artifacts/harness-subagents/` for review.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import {
  bootWebHost,
  buildOverlay,
  agentYaml,
  createWorkspace,
  dismissBlockingDialogs,
  dismissFirstRun,
  dshRuntimeLib,
  E2E_OVERLAY_TAIL,
  FIXTURE_REL,
  openApp,
  prepareScratchHome,
  shot,
  writeOverlay,
  type BootedHost,
  type DshRuntimeLib,
} from './support.ts'
import { installScriptedLlm } from '../integration/support/scripted-llm.ts'
import { service } from '../integration/support/host.ts'

const RUNTIME_ID = 'e2e-harness-sub'

let home = ''
let workdir = ''
let overlayPath = ''
let host: BootedHost | undefined
let page: Page

async function sendPrompt(text: string): Promise<void> {
  await dismissBlockingDialogs(page, 12)
  const composer = page.locator('[role="textbox"]').first()
  await composer.click()
  await page.keyboard.type(text)
  await page.getByRole('button', { name: 'Send message' }).click()
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const lib: DshRuntimeLib = await dshRuntimeLib()
  home = await prepareScratchHome(`e2e-harness-subagents-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  const fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(
    home,
    'ear-harness-subagents-e2e.overlay.yml',
    buildOverlay([
      ...['devin', 'agy'].map((id) =>
        agentYaml(home, fixtureAgent, id, 'recorded-' + id, id, ['fast'], 'Recorded ' + id),
      ),
      agentYaml(
        home,
        fixtureAgent,
        RUNTIME_ID,
        'subagents,resume',
        'e2ehc',
        ['fast'],
        'E2E Harness Children',
      ),
    ]) + E2E_OVERLAY_TAIL,
  )
  expect(await lib.installPluginProfile('web', home, process.env.DSH_SMOKE_PLUGIN_SOURCE)).toBe(0)
  host = await bootWebHost({ home, overlayPath, workdir })
  installScriptedLlm(host.ctx, async () => ({ text: 'scripted-final' }))
  await service<any>(host.ctx, 'agentDefaultModel').saveSelection({ provider: 'scripted', model: 'plain' })
  page = await (await browser.newContext({ locale: 'en-US' })).newPage()
  await openApp(page, host)
  await dismissFirstRun(page)
  await createWorkspace(page, workdir)
})

test.afterAll(async () => {
  await page?.close()
  if (host !== undefined) await host.shutdown.shutdown(0).catch(() => {})
})

/** Create the external session through the native model picker (once). */
async function createSession(provider = RUNTIME_ID): Promise<void> {
  await dismissBlockingDialogs(page, 12)
  await page
    .getByRole('button', { name: /new session/i })
    .first()
    .click({ timeout: 15_000 })
  await page.waitForTimeout(1_000)
  const trigger = page.locator('button[aria-label^="Select model"]').first()
  await trigger.waitFor({ state: 'visible', timeout: 15_000 })
  await trigger.click()
  const submenu = page.getByRole('menuitem', { name: /^Model / }).first()
  await submenu.or(page.getByRole('menuitemradio').first()).first().waitFor()
  if (await submenu.isVisible()) await submenu.click()
  const row = page
    .locator(`button[role="menuitemradio"]:has([data-provider-id="${provider}"][data-model-id="fast"])`)
    .first()
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  await row.click()
  await page.getByText('dsh-ear', { exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForTimeout(1_000)
}

for (const [provider, title, task] of [
  ['devin', 'Inspect workspace', 'Check project layout.'],
  ['agy', 'Workspace Smoke Tester', 'Run a smoke test.'],
] as const) {
  test('opens the recorded ' + provider + ' tool invocation as a read-only child', async () => {
    await createSession(provider)
    await sendPrompt('Replay ' + provider)
    const row = page.getByText(title, { exact: true }).and(page.locator('[data-activity-text]'))
    await expect(row).toHaveCount(1, { timeout: 30_000 })
    await shot(page, 'recorded-' + provider + '-catalog')
    await row.click()
    await expect(page.locator('[data-harness-child-activity="idle"]').first()).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByText('One-shot tasks do not accept follow-ups').first()).toBeVisible()
    await expect(page.locator('[data-harness-child-stop]')).toHaveCount(0)
    await expect(page.locator('[data-notice-kind="session-message"]')).toContainText(task)
    if (provider === 'devin') {
      await expect(page.locator('[data-harness-child-error]')).toHaveText('Canceled due to user interrupt')
    }
    await shot(page, 'recorded-' + provider + '-child')
  })
}

test('harness-owned children in the native subagent UI', async () => {
  test.setTimeout(420_000)

  // One parent session per scenario: the fixture intentionally reuses its
  // deterministic child id across scenarios (reopen semantics are covered in
  // the host lane), so sharing one parent would collapse every scenario onto
  // the same catalog row.
  const scenario = async (prompt: string): Promise<void> => {
    await createSession()
    await sendPrompt(prompt)
  }

  // --- completed child -------------------------------------------------
  await scenario('sub-basic')
  const basicRow = page.getByRole('button', { name: /basic child/i }).first()
  await basicRow.waitFor({ state: 'visible', timeout: 60_000 })
  await shot(page, 'harness-subagents-parent-panel')
  await basicRow.click()
  await page.waitForTimeout(1_500)

  // Read-only: the native read-only notice replaces the composer — no
  // textbox — and the badge carries the source + activity labels.
  await expect(page.locator('[data-harness-child-source]').first()).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('[data-harness-child-source]').first()).toContainText('Read-only')
  await expect(page.getByText('One-shot tasks do not accept follow-ups').first()).toBeVisible()
  // Only the child's own output renders in its transcript.
  await expect(page.getByText('child independent output').first()).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('parent tool output')).toHaveCount(0)
  await shot(page, 'harness-subagents-child-completed')

  // --- running child, cancelled through the badge's Stop button --------
  await scenario('sub-cancellable')
  const cancellableRow = page.getByRole('button', { name: /cancellable child/i }).first()
  await cancellableRow.waitFor({ state: 'visible', timeout: 60_000 })
  await cancellableRow.click()
  await page.waitForTimeout(1_500)
  await expect(page.locator('[data-harness-child-activity="running"]').first()).toBeVisible({
    timeout: 15_000,
  })
  await shot(page, 'harness-subagents-child-running')
  const stop = page.locator('[data-harness-child-stop]').first()
  await expect(stop).toBeVisible()
  await stop.click()
  // The fixture observes session/cancel and reports idle/cancelled.
  await expect(page.locator('[data-harness-child-activity="idle"]').first()).toBeVisible({ timeout: 30_000 })
  await shot(page, 'harness-subagents-child-cancelled')

  // --- nested children ---------------------------------------------------
  await scenario('sub-nested')
  const outerRow = page.getByRole('button', { name: /outer child/i }).first()
  await outerRow.waitFor({ state: 'visible', timeout: 60_000 })
  await outerRow.click()
  await page.waitForTimeout(1_500)
  // The grandchild is cataloged on the OUTER child's page, not the root's.
  const grandchildRow = page.getByRole('button', { name: /inner grandchild/i }).first()
  await grandchildRow.waitFor({ state: 'visible', timeout: 30_000 })
  await grandchildRow.click()
  await page.waitForTimeout(1_500)
  await expect(page.getByText('grandchild output').first()).toBeVisible({ timeout: 30_000 })
  await shot(page, 'harness-subagents-nested')

  // --- disconnected after a host restart --------------------------------
  await scenario('sub-outlive')
  const outliveRow = page.getByRole('button', { name: /outliving child/i }).first()
  await outliveRow.waitFor({ state: 'visible', timeout: 60_000 })
  // Kill the host with the child still running, reboot against the same
  // home, and reload the app: the child reads back disconnected.
  await host!.shutdown.shutdown(0).catch(() => {})
  host = await bootWebHost({ home, overlayPath, workdir })
  installScriptedLlm(host.ctx, async () => ({ text: 'scripted-final' }))
  await service<any>(host.ctx, 'agentDefaultModel').saveSelection({ provider: 'scripted', model: 'plain' })
  await openApp(page, host)
  await dismissBlockingDialogs(page, 12)
  await page.waitForTimeout(3_000)
  // Reopen the outlive session from the sidebar: resuming it is what marks
  // the still-active child disconnected.
  await page.getByText('sub-outlive').first().click()
  await page.waitForTimeout(2_000)
  const outliveRowAfter = page.getByRole('button', { name: /outliving child/i }).first()
  await outliveRowAfter.waitFor({ state: 'visible', timeout: 60_000 })
  await outliveRowAfter.click()
  await page.waitForTimeout(1_500)
  await expect(page.locator('[data-harness-child-activity="disconnected"]').first()).toBeVisible({
    timeout: 30_000,
  })
  await expect(page.getByText('One-shot tasks do not accept follow-ups').first()).toBeVisible()
  await shot(page, 'harness-subagents-child-disconnected')
})
