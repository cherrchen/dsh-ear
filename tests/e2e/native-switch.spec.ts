import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import {
  agentYaml,
  bootWebHost,
  buildOverlay,
  createWorkspace,
  dismissFirstRun,
  dshRuntimeLib,
  E2E_OVERLAY_TAIL,
  FIXTURE_REL,
  openApp,
  prepareScratchHome,
  writeJsonArtifact,
  writeOverlay,
} from './support.ts'

async function pick(page: Page, provider: string, model: string) {
  await page.locator('button[aria-label^="Select model"]').first().click()
  const submenu = page.getByRole('menuitem', { name: /^Model / }).first()
  await submenu.or(page.getByRole('menuitemradio').first()).first().waitFor()
  if (await submenu.isVisible()) await submenu.click()
  await page
    .locator(`button[role="menuitemradio"]:has([data-provider-id="${provider}"][data-model-id="${model}"])`)
    .first()
    .click({ timeout: 5000 })
}

test('native picker keeps a single composer through promotion and handoff', async ({ page }) => {
  const lib = await dshRuntimeLib()
  const home = await prepareScratchHome(`switch-${process.pid}`)
  const workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  process.env.DSH_TELEMETRY_DISABLED = '1'
  const overlayPath = writeOverlay(
    home,
    'switch.overlay.yml',
    buildOverlay(
      ['switch-a', 'switch-b'].map((id) =>
        agentYaml(
          home,
          join(lib.REPO_ROOT, FIXTURE_REL),
          id,
          'resume,config-categories,config-mode,modes' + (id === 'switch-a' ? ',gate-create' : ''),
          id,
          ['fast', 'smart'],
        ),
      ),
    ) + E2E_OVERLAY_TAIL,
  )
  expect(await lib.installPluginProfile('web', home, process.env.DSH_SMOKE_PLUGIN_SOURCE)).toBe(0)
  const host = await bootWebHost({ home, overlayPath, workdir })
  try {
    await openApp(page, host)
    await dismissFirstRun(page)
    await createWorkspace(page, workdir)
    await page
      .getByRole('button', { name: /new session/i })
      .first()
      .click()
    const composer = page.locator('[role="textbox"]:visible').first()
    await composer.click()
    await page.keyboard.type('unsent')
    await expect(composer).toContainText('unsent')
    const probe = await page.evaluateHandle(() => {
      const counts = { frames: 0, blank: 0, duplicate: 0, replacements: 0 }
      let previous: Element | undefined
      function frame() {
        const editors = Array.from(document.querySelectorAll('[role="textbox"]')).filter(
          (e) => e.getClientRects().length,
        )
        counts.frames++
        if (!editors.length) counts.blank++
        if (editors.length > 1) counts.duplicate++
        if (previous && editors[0] && previous !== editors[0]) counts.replacements++
        previous = editors[0] ?? previous
        requestAnimationFrame(frame)
      }
      frame()
      return counts
    })
    await pick(page, 'switch-a', 'fast')
    const gate = join(home, 'switch-a.sessions.json')
    await expect.poll(() => existsSync(gate + '.waiting'), { timeout: 15000 }).toBe(true)
    await composer.press('Enter')
    await expect(page.getByText(/Switching to an external session/).first()).toBeVisible()
    await expect(composer).toContainText('unsent')
    writeFileSync(gate + '.release', '1')
    await expect(page.locator('[data-external-mode-select]').first()).toBeVisible({ timeout: 20000 })
    const promotion = { ...(await probe.jsonValue()), draft: await composer.innerText() }
    console.log({ promotion })
    expect(promotion).toMatchObject({ blank: 0, duplicate: 0, draft: 'unsent' })
    await pick(page, 'switch-a', 'smart')
    await pick(page, 'switch-a', 'fast')
    await pick(page, 'switch-b', 'smart')
    await expect(
      page
        .locator('button[aria-label^="Select model"] [data-provider-id="switch-b"][data-model-id="smart"]')
        .first(),
    ).toBeVisible({ timeout: 15000 })
    const total = { ...(await probe.jsonValue()), draft: await composer.innerText() }
    console.log({ total })
    writeJsonArtifact('native-switch', { promotion, total })
    expect(total).toMatchObject({ blank: 0, duplicate: 0, draft: 'unsent' })
  } finally {
    await host.shutdown.shutdown(0)
  }
})
