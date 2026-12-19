/**
 * Browser E2E lane — the External Harness settings page.
 *
 * One real DSH `web` profile + Chromium, driven through the native Settings
 * shell exactly like a user:
 *
 * 1. open Settings → "Harnesses" and read the roster (a cordis-config harness
 *    renders read-only, without Edit/Delete);
 * 2. register a harness through the form: the native card list, the inset
 *    editor, the folded advanced settings (ID / display name / command /
 *    arguments / environment) and the environment-policy select;
 * 3. "Fetch models" probes the harness over ACP and lists its catalog; the
 *    fixture advertises 150 models (Devin reports 185 in the field), proving
 *    a large catalog survives discovery, save and the edit round-trip;
 * 4. the saved entry reloads the persisted catalog when edited again;
 * 5. deleting the harness removes it from the roster without asking the user
 *    to close its sessions first.
 *
 * Screenshots of every step land under `artifacts/e2e/<date>/` (gitignored)
 * and are reviewed against the native Models page.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import {
  agentYaml,
  apiCall,
  bootWebHost,
  buildOverlay,
  createWorkspace,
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

const CATALOG_SIZE = 150

test.beforeAll(async () => {
  lib = await dshRuntimeLib()
  home = await prepareScratchHome(`e2e-settings-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  const overlayPath = writeOverlay(
    home,
    'ear-settings-e2e.overlay.yml',
    buildOverlay([
      // Config-declared harness: read-only row in the GUI roster.
      agentYaml(
        home,
        fixtureAgent,
        'e2e-settings-idle',
        'basic',
        'e2e-settings-idle',
        ['fast'],
        'Settings fixture',
      ),
    ]) + E2E_OVERLAY_TAIL,
  )
  const installCode = await lib.installPluginProfile('web', home)
  expect(installCode).toBe(0)
  host = await bootWebHost({ home, overlayPath, workdir })
})

test.afterAll(async () => {
  await host?.shutdown.shutdown(0).catch(() => {})
})

/** Open the native Settings shell and switch to the plugin's section. */
async function openHarnessSettings(page: Page): Promise<void> {
  // Settings lives in the sidebar's account menu in this DSH release.
  const account = page.getByRole('button', { name: 'Account menu' })
  await expect(account).toBeVisible({ timeout: 30_000 })
  await account.click()
  const settings = page.getByRole('menuitem', { name: /settings/i })
  await expect(settings).toBeVisible({ timeout: 15_000 })
  await settings.click()
  // Capture the native Models page as the visual reference for the restyle.
  const nativeModels = page.getByText('Models', { exact: true }).first()
  if ((await nativeModels.count()) > 0) {
    await nativeModels.click()
    await page.waitForTimeout(500)
    await shot(page, 'e2e-settings-00-native-models')
  }
  // The settings shell lists the section under `runtimes.nav` ("Harnesses").
  const nav = page.getByText('Harnesses', { exact: true }).first()
  await expect(nav).toBeVisible({ timeout: 20_000 })
  await nav.click()
  await expect(page.locator('[data-runtime-settings]')).toBeVisible({ timeout: 20_000 })
}

test('registers, fetches, edits and deletes an external harness', async ({ page }) => {
  test.setTimeout(300_000)
  await openApp(page, host!)
  await dismissFirstRun(page)
  await createWorkspace(page, workdir)

  await openHarnessSettings(page)
  await shot(page, 'e2e-settings-01-page')

  // A config-declared harness is honest about its source and read-only.
  const configRow = page.locator('[data-runtime-row="e2e-settings-idle"]')
  await expect(configRow.getByText('From config')).toBeVisible()
  await expect(configRow.getByRole('button', { name: 'Edit' })).toHaveCount(0)
  await expect(configRow.getByRole('button', { name: 'Delete' })).toHaveCount(0)

  await page.locator('[data-runtime-settings]').getByRole('button', { name: 'Add', exact: true }).click()
  const editor = page.locator('[data-runtime-editor]')
  await expect(editor).toBeVisible()
  await shot(page, 'e2e-settings-02-editor-empty')

  // Identity, launch spec and environment live in the folded advanced block.
  await editor.getByRole('button', { name: 'Advanced settings' }).click()
  await editor.getByLabel('ID').fill('fixture-gui')
  await editor.getByLabel('Display name').fill('Fixture GUI')
  await editor.getByLabel('Command').fill(process.execPath)
  await editor.getByLabel('Arguments (comma separated)').fill(fixtureAgent)
  await editor
    .getByLabel('Environment (KEY=VALUE)')
    .fill(`FIXTURE_SCENARIO=config-many\nFIXTURE_SESSION_STORE=${join(home, 'gui.sessions.json')}`)
  await expect(editor.getByLabel('Environment policy')).toHaveValue('minimal')

  await editor.getByRole('button', { name: 'Fetch models' }).click()
  await expect(editor.locator('code')).toHaveCount(CATALOG_SIZE, { timeout: 60_000 })
  await expect(editor.getByText('Reasoning levels: Low/Medium/High')).toBeVisible()
  await shot(page, 'e2e-settings-03-models-fetched')

  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  const row = page.locator('[data-runtime-row="fixture-gui"]')
  await expect(row).toBeVisible({ timeout: 30_000 })
  await expect(row.getByText('fixture-gui', { exact: true })).toBeVisible()
  await shot(page, 'e2e-settings-04-saved')

  // The edit round-trip reloads the persisted catalog, not just the draft.
  await row.getByRole('button', { name: 'Edit' }).click()
  const editEditor = page.locator('[data-runtime-row="fixture-gui"] [data-runtime-editor]')
  await expect(editEditor).toBeVisible()
  await expect(editEditor.locator('code')).toHaveCount(CATALOG_SIZE)
  await editEditor.getByRole('button', { name: 'Advanced settings' }).click()
  await expect(editEditor.getByLabel('Environment policy')).toHaveValue('minimal')
  await shot(page, 'e2e-settings-05-edit')
  await editEditor.getByRole('button', { name: 'Cancel', exact: true }).click()

  // A session already bound to the harness must not block deletion: create one
  // through the same public Remote the UI uses, then delete the registration.
  const bound = await apiCall(page, 'externalAgentRuntime', 'createExternalSession', {
    agentId: 'fixture-gui',
    cwd: workdir,
  })
  expect(bound.ok, JSON.stringify(bound.error)).toBe(true)
  const bindings = await apiCall(page, 'externalAgentRuntime', 'listBindings', {})
  expect((bindings.value as { agentDefinitionId: string }[]).length).toBeGreaterThan(0)

  await row.getByRole('button', { name: 'Delete' }).click()
  await expect(page.locator('[data-runtime-row="fixture-gui"]')).toHaveCount(0, {
    timeout: 20_000,
  })
  await expect(page.locator('[data-runtime-row="e2e-settings-idle"]')).toBeVisible()
  const roster = await apiCall(page, 'externalAgentRuntime', 'listRuntimes', {})
  expect((roster.value as { id: string }[]).map((view) => view.id)).not.toContain('fixture-gui')
  await shot(page, 'e2e-settings-06-deleted')
})
