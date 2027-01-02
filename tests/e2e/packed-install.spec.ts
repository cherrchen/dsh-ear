/**
 * Packed-artifact browser lane (gate G6.6) — the SAME browser E2E flow as
 * `external-session.spec.ts`, but the plugin inside the booted `web`
 * profile was installed from `pnpm pack` output (`dsh plugin add <tgz>`)
 * into a scratch `$DSH_HOME`, never from the workspace checkout.
 *
 * What this proves that the host lane cannot: `lib/client.js` INSIDE THE
 * TARBALL is what the web client-module scan picks up — the harness settings
 * section, the promotion navigation and the external node renderers only
 * exist if the packed client bundle executed in the browser. The Phase B
 * native flow (New session → native model picker → promoted external
 * session) is the creation proof; a rich-turn scenario renders every plugin
 * node kind.
 *
 * Lane: `pnpm test:e2e` (opt-in — never part of `pnpm test`).
 */

import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, test, type Page } from '@playwright/test'
import {
  agentYaml,
  bootWebHost,
  buildOverlay,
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

let lib: DshRuntimeLib
let home = ''
let workdir = ''
let fixtureAgent = ''
let host: BootedHost | undefined
let overlayPath = ''
let packDir = ''

interface PackModule {
  packTarball(): { dir: string; tarball: string }
}

// Imported via a computed file URL (same pattern as integration/support/host.ts)
// so tsc does not try to resolve the .mjs into the tests program.
const PACK_URL = new URL('../../packages/plugin/scripts/check-pack.mjs', import.meta.url)

/** Same native-flow helper as external-session.spec.ts (kept local). */
async function createExternalViaNativeUi(page: Page, runtimeId: string, modelId: string): Promise<void> {
  await dismissBlockingDialogs(page, 12)
  await page
    .getByRole('button', { name: /new session/i })
    .first()
    .click({ timeout: 15_000 })
  await page.waitForTimeout(1_000)
  const trigger = page.locator('button[aria-label^="Select model"]').first()
  await trigger.waitFor({ state: 'visible', timeout: 15_000 })
  await trigger.click()
  const row = page
    .locator(
      `button[role="menuitemradio"]:has([data-provider-id="${runtimeId}"][data-model-id="${modelId}"])`,
    )
    .first()
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  await row.click()
  await page
    .locator('[data-external-mode-select] button')
    .first()
    .waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForTimeout(800)
}

async function sendPrompt(page: Page, text: string): Promise<void> {
  await dismissBlockingDialogs(page, 12)
  const composer = page.locator('[role="textbox"]').first()
  await composer.click()
  await page.keyboard.type(text)
  await page.getByRole('button', { name: 'Send message' }).click()
}

async function expandTurnProcess(page: Page): Promise<void> {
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

/** Same sidebar reopen helper as external-session.spec.ts. */
async function openSessionFromSidebar(page: Page, title: string): Promise<void> {
  const row = page.getByRole('treeitem', { name: new RegExp(title) }).first()
  await row.waitFor({ state: 'visible', timeout: 10_000 }).catch(async () => {
    const workspace = page.getByRole('treeitem', { name: 'work', exact: true }).first()
    if ((await workspace.count()) > 0 && (await workspace.getAttribute('aria-expanded')) !== 'true') {
      await workspace.click().catch(() => {})
    }
    await row.waitFor({ state: 'visible', timeout: 15_000 })
  })
  await row.click({ timeout: 15_000 })
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  lib = await dshRuntimeLib()
  process.env.DSH_TELEMETRY_DISABLED = '1'

  const packModule = (await import(pathToFileURL(fileURLToPath(PACK_URL)).href)) as PackModule
  const pack = packModule.packTarball()
  packDir = pack.dir
  const tarball = pack.tarball
  console.log(`[e2e-packed] tarball: ${tarball}`)

  home = await prepareScratchHome(`e2e-packed-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  overlayPath = writeOverlay(
    home,
    'ear-e2e-packed.overlay.yml',
    buildOverlay([
      agentYaml(home, fixtureAgent, 'packed-main', 'rich,resume,config-categories,modes', 'packed-main', [
        'fast',
        'smart',
      ]),
    ]) + E2E_OVERLAY_TAIL,
  )
  const installCode = await lib.installPluginProfile('web', home, tarball)
  expect(installCode).toBe(0)
  host = await bootWebHost({ home, overlayPath, workdir })
})

test.afterAll(async () => {
  await host?.shutdown.shutdown(0).catch(() => {})
  if (packDir !== '') rmSync(packDir, { recursive: true, force: true })
})

test('packed install: client bundle creates an external session and renders the rich turn', async ({
  page,
}) => {
  test.setTimeout(300_000)
  const consoleLines: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      consoleLines.push(`[${msg.type()}] ${msg.text().slice(0, 300)}`)
    }
  })
  page.on('pageerror', (error) => consoleLines.push(`[pageerror] ${String(error).slice(0, 300)}`))

  await openApp(page, host!)
  await dismissFirstRun(page)
  await createWorkspace(page, workdir)

  // The native model picker shows the packed runtime's virtual provider and
  // the promotion navigation runs only because the TARBALL's lib/client.js
  // registered its slots — this is the client-bundle proof.
  await createExternalViaNativeUi(page, 'packed-main', 'fast')
  await shot(page, 'packed-01-created')

  await sendPrompt(page, 'run the rich scenario')
  await expect(
    page.locator('[data-chat-flow-kind="external-message"]').filter({ hasText: 'stays green' }).first(),
  ).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-external-session-badge]').first()).toBeVisible({ timeout: 15_000 })
  await shot(page, 'packed-02-rich-turn')

  await expandTurnProcess(page)
  await expect(page.locator('[data-chat-flow-kind="external-reasoning"]').first()).toBeVisible()
  await expect(page.locator('[data-chat-flow-kind="external-plan"]').first()).toBeVisible()
  const tool = page.locator('[data-chat-flow-kind="external-tool"]').first()
  await expect(tool).toBeVisible()
  await expect(tool).toContainText('Edit')
  expect(await tool.locator('[data-disclosure-row] button[class*="fileLink"]').count()).toBe(1)
  await expect(tool.locator('button[class*="fileLink"]').first()).toContainText('src/app.ts')
  expect(await tool.innerText()).not.toContain('Executed by')
  await shot(page, 'packed-03-nodes')
  console.log('=== console errors/warnings ===')
  console.log(consoleLines.slice(0, 40).join('\n') || '(none)')
  expect(consoleLines.filter((line) => line.startsWith('[error]') || line.startsWith('[pageerror]'))).toEqual(
    [],
  )
})

test('packed install: reload replays the identical chat nodes', async ({ page }) => {
  test.setTimeout(180_000)
  await openApp(page, host!)
  await dismissFirstRun(page)

  if ((await page.locator('[data-chat-flow-kind="external-message"]').count()) === 0) {
    await openSessionFromSidebar(page, 'run the rich scenario')
  }
  await page
    .locator('[data-chat-flow-kind="external-message"]')
    .first()
    .waitFor({ state: 'visible', timeout: 20_000 })
  await expandTurnProcess(page)
  const before = await page.evaluate(() =>
    [...document.querySelectorAll('[data-chat-node-key]')].map((el) => ({
      kind: el.getAttribute('data-chat-flow-kind'),
      key: el.getAttribute('data-chat-node-key'),
    })),
  )
  expect(before.filter((n) => n.kind === 'external-message').length).toBeGreaterThan(0)

  await page.reload({ waitUntil: 'domcontentloaded' })
  await dismissFirstRun(page)
  if ((await page.locator('[data-chat-flow-kind="external-message"]').count()) === 0) {
    await openSessionFromSidebar(page, 'run the rich scenario')
  }
  await page
    .locator('[data-chat-flow-kind="external-message"]')
    .first()
    .waitFor({ state: 'visible', timeout: 20_000 })
  await expandTurnProcess(page)
  const after = await page.evaluate(() =>
    [...document.querySelectorAll('[data-chat-node-key]')].map((el) => ({
      kind: el.getAttribute('data-chat-flow-kind'),
      key: el.getAttribute('data-chat-node-key'),
    })),
  )
  expect(after.map((n) => n.kind)).toEqual(before.map((n) => n.kind))
  await shot(page, 'packed-04-after-reload')
})
