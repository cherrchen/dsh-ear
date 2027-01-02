/**
 * Browser E2E lane — real DSH `web` profile + real Chromium.
 *
 * One host boot shared by every scenario (sequential, `workers: 1`):
 *
 * 1. create external session through the hero/sidebar entry, send a prompt,
 *    and assert the streamed turn renders every plugin node kind —
 *    assistant message, harness-reported reasoning, plan card, tool card
 *    with diff + terminal reference — inside the native conversation UI;
 * 2. change a runtime config option through the header badge's Settings
 *    entry and prove it reached the harness (fixture session store) and came
 *    back through the projection; the composer mode chip drives harness modes
 *    while the native permission chip is hidden;
 * 3. reload the page and prove history replays the identical chat nodes;
 * 4. route a harness permission request through the native ApprovalPanel —
 *    approve maps to the offered `allow_once` option, reject to
 *    `reject_once` (never the `*_always` variants);
 * 5. stop a slow turn and assert only the native-style stopped marker renders;
 * 6. a native session coexists in the same workspace list;
 * 7. restart the host process and prove the external session reopens and
 *    continues (persistence + lazy resume).
 *
 * Screenshots land under `artifacts/e2e/<date>/` (gitignored).
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { setLoaderEntryDisabled } from '../integration/support/loader.ts'
import {
  agentYaml,
  artifactDir,
  bootWebHost,
  buildOverlay,
  createWorkspace,
  dismissBlockingDialogs,
  dismissFirstRun,
  expandTurnProcess,
  dshRuntimeLib,
  E2E_OVERLAY_TAIL,
  FIXTURE_REL,
  openApp,
  prepareScratchHome,
  readFixtureStore,
  service,
  shot,
  writeJsonArtifact,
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

/** Chat-node snapshot: kind + key pairs, stable across reload/restart. */
async function chatNodeSnapshot(page: Page): Promise<{ kind: string | null; key: string | null }[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-chat-node-key]')].map((el) => ({
      kind: el.getAttribute('data-chat-flow-kind'),
      key: el.getAttribute('data-chat-node-key'),
    })),
  )
}

/** Persist one element screenshot into the dated artifact dir. */
async function elementShot(locator: Locator, name: string): Promise<void> {
  await locator.screenshot({ path: join(artifactDir(), `${name}.png`) })
}

/**
 * Create an external session through the NATIVE entry (Phase B):
 * New session → native model picker → virtual `<runtime>/<model>`.
 *
 * The Host promotes the blank native Session to an ExternalAgent session and
 * the client navigates on the session projection; the hero's bare `dsh-ear`
 * preset label is the universal creation-complete signal (the header badge
 * only mounts once the Session is non-blank; a mode chip exists only when the
 * harness advertises modes).
 */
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

  try {
    await page.getByText('dsh-ear', { exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 })
  } catch (error) {
    console.log('=== native-flow creation failed; page state ===')
    console.log((await page.locator('body').innerText()).slice(0, 3000))
    console.log('open dialogs:', await page.getByRole('dialog').count())
    for (const d of await page.getByRole('dialog').all()) {
      console.log('dialog text:', (await d.innerText().catch(() => '')).slice(0, 400))
    }
    throw error
  }
  await page.waitForTimeout(800)
}

/** Type a prompt into the composer and send it. */
async function sendPrompt(page: Page, text: string): Promise<void> {
  await dismissBlockingDialogs(page, 12)
  const composer = page.locator('[role="textbox"]').first()
  await composer.click()
  await page.keyboard.type(text)
  await page.getByRole('button', { name: 'Send message' }).click()
}

/**
 * Open a session from the sidebar Sessions tree. Session rows are
 * `treeitem`s (not buttons/links), and the workspace node may start
 * collapsed in a fresh browser context — expand it when the row is absent.
 */
async function openSessionFromSidebar(page: Page, title: string): Promise<void> {
  // Match on the treeitem's accessible name — `hasText` would also hit the
  // workspace ancestor whose subtree contains the session title.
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
  home = await prepareScratchHome(`e2e-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  overlayPath = writeOverlay(
    home,
    'ear-e2e.overlay.yml',
    buildOverlay([
      agentYaml(
        home,
        fixtureAgent,
        'e2e-main',
        'rich,rich-ui,resume,config-categories,config-mode,modes',
        'e2e-main',
        ['fast', 'smart'],
        // Deliberately different from the id: the header badge must render the
        // registry display name, not the agent definition id.
        'E2E Harness',
      ),
      agentYaml(home, fixtureAgent, 'e2e-perm', 'permission-full,resume', 'e2e-perm', ['fast']),
      agentYaml(home, fixtureAgent, 'e2e-slow', 'slow,cancel-honor,resume', 'e2e-slow', ['fast']),
      agentYaml(home, fixtureAgent, 'e2e-crash', 'crash,resume', 'e2e-crash', ['fast']),
      agentYaml(home, fixtureAgent, 'e2e-toolstop', 'tool-pending,slow,cancel-honor,resume', 'e2e-toolstop', [
        'fast',
      ]),
    ]) + E2E_OVERLAY_TAIL,
  )
  const installCode = await lib.installPluginProfile('web', home, process.env.DSH_SMOKE_PLUGIN_SOURCE)
  expect(installCode).toBe(0)
  host = await bootWebHost({ home, overlayPath, workdir })
})

test.afterAll(async () => {
  await host?.shutdown.shutdown(0).catch(() => {})
})

test('rich turn renders every external node kind', async ({ page }) => {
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

  await createExternalViaNativeUi(page, 'e2e-main', 'fast')
  await shot(page, 'e2e-01-created')

  // The composer mode chip renders immediately; no dock notice exists. The
  // header badge only mounts once the first turn clears the native blank state.
  const modeChip = page.locator('[data-external-mode-select]').first()
  await expect(modeChip.locator('button').first()).toBeVisible()
  await expect(page.locator('[data-external-runtime-notice]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'External harness mode: Agent' }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: /^Access mode/ }).first()).toBeHidden()
  const composerProbe = await page.evaluate(() => {
    const chip = document.querySelector('[data-external-mode-select]')
    const slot = chip?.closest('[data-slot="conversation.input.left"]')
    const previous = slot?.previousElementSibling
    return {
      hasChip: chip instanceof HTMLElement,
      inInputLeftSlot: slot !== null,
      hasImmediateModesSibling: previous instanceof HTMLElement,
      modesDisplay: previous instanceof HTMLElement ? getComputedStyle(previous).display : null,
    }
  })
  expect(composerProbe).toEqual({
    hasChip: true,
    inInputLeftSlot: true,
    hasImmediateModesSibling: true,
    modesDisplay: 'none',
  })
  await elementShot(modeChip.locator('button').first(), 'e2e-01-composer-mode')

  await sendPrompt(page, 'run the rich scenario')
  // The final streamed chunk proves the turn completed end-to-end.
  await expect(
    page.locator('[data-chat-flow-kind="external-message"]').filter({ hasText: 'stays green' }).first(),
  ).toBeVisible({ timeout: 30_000 })
  const badge = page.locator('[data-external-session-badge]').first()
  await expect(badge).toBeVisible({ timeout: 15_000 })
  await expect(badge.locator('[data-runtime-state]')).toBeVisible()
  expect(await badge.innerText()).not.toMatch(/\bExternal\b/)
  expect(await badge.locator('[data-tone]').count()).toBe(0)
  await elementShot(badge, 'e2e-02-header-badge')
  // The native mode label renders the plugin's bare sentinel (not a
  // subpackage-like id); the harness display name resolves into our badge.
  await expect(page.getByText('dsh-ear', { exact: true }).first()).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('[data-external-agent-name="E2E Harness"]').first()).toBeVisible()
  expect(await page.locator('body').innerText()).not.toContain('dsh-ear/external')
  await shot(page, 'e2e-02-rich-turn')

  // Assistant message node carries the streamed reply.
  const message = page.locator('[data-chat-flow-kind="external-message"]').first()
  await expect(message).toContainText('Updated src/app.ts')

  // Reasoning / plan / tool fold into the collapsed turn-process row.
  await expandTurnProcess(page)
  const reasoning = page.locator('[data-chat-flow-kind="external-reasoning"]').first()
  if (!(await reasoning.isVisible().catch(() => false))) {
    const chain = await reasoning.evaluate((el) => {
      const out: string[] = []
      let node: Element | null = el
      while (node !== null && out.length < 12) {
        const cs = getComputedStyle(node)
        out.push(
          `${node.tagName.toLowerCase()}#${node.id || '-'} cls=${(node.getAttribute('class') ?? '').slice(0, 60)} ` +
            `hidden=${node.hasAttribute('hidden')} dp=${cs.display} vis=${cs.visibility} h=${node.getBoundingClientRect().height.toFixed(0)}`,
        )
        node = node.parentElement
      }
      return out.join('\n')
    })
    console.log('=== hidden ancestor chain ===\n' + chain)
  }
  // Each external process node is a DisclosureRow collapsed by default: the
  // action title plus first-line summary shows first, the body mounts on click.
  await expect(reasoning).toBeVisible()
  await expect(reasoning).toContainText('Think')
  await expect(reasoning).toContainText('Inspecting the workspace')
  expect(await reasoning.locator('[data-tone]').count()).toBe(0)

  // The collapsed Think row keeps the native one-line ellipsized shape even
  // though the fixture's first reasoning sentence is deliberately far wider
  // than the row.
  const reasoningRow = reasoning.locator('[data-disclosure-row]').first()
  const reasoningProbe = await reasoningRow.evaluate((row) => {
    const summary = row.querySelector('[class*="thinkSummaryText"]')
    const box = row.getBoundingClientRect()
    if (!(summary instanceof HTMLElement)) {
      return { height: box.height, textOverflow: null, scrollWidth: 0, clientWidth: 1 }
    }
    const style = getComputedStyle(summary)
    return {
      height: box.height,
      textOverflow: style.textOverflow,
      scrollWidth: summary.scrollWidth,
      clientWidth: summary.clientWidth,
    }
  })
  expect(reasoningProbe.height).toBeLessThanOrEqual(26)
  expect(reasoningProbe.textOverflow).toBe('ellipsis')
  expect(reasoningProbe.scrollWidth).toBeGreaterThan(reasoningProbe.clientWidth)

  const longRead = page
    .locator('[data-chat-flow-kind="external-tool"]')
    .filter({ hasText: 'Read lines 1590-1675' })
    .first()
  await expect(longRead).toBeVisible()
  await expect(longRead).toContainText('Read')
  const longRow = longRead.locator('[data-disclosure-row]').first()
  // Every tool row is the native 24px one-line shape: even a sentence-length
  // harness title clips with ellipsis instead of wrapping.
  const wrapProbe = await longRow.evaluate((row) => {
    const box = row.getBoundingClientRect()
    const summary = row.querySelector('[class*="summary"]:not([class*="summarySuffix"])')
    return {
      height: box.height,
      whiteSpace: summary === null ? null : getComputedStyle(summary).whiteSpace,
      clipped: summary instanceof HTMLElement && summary.scrollWidth > summary.clientWidth,
    }
  })
  expect(wrapProbe.height).toBeLessThanOrEqual(26)
  expect(wrapProbe.whiteSpace).toBe('nowrap')
  expect(wrapProbe.clipped).toBe(true)
  await elementShot(longRead, 'e2e-03-long-tool-wrap')
  const reasoningBox = await reasoningRow.boundingBox()
  const longReadBox = await longRow.boundingBox()
  if (reasoningBox === null || longReadBox === null) {
    throw new Error('expected collapsed Think and wrapped tool rows to have layout boxes')
  }
  const clipX = Math.floor(Math.min(reasoningBox.x, longReadBox.x))
  const clipY = Math.floor(Math.min(reasoningBox.y, longReadBox.y))
  const clipRight = Math.ceil(
    Math.max(reasoningBox.x + reasoningBox.width, longReadBox.x + longReadBox.width),
  )
  const clipBottom = Math.ceil(
    Math.max(reasoningBox.y + reasoningBox.height, longReadBox.y + longReadBox.height),
  )
  await page.screenshot({
    path: join(artifactDir(), 'e2e-03-think-truncate-tool-wrap.png'),
    clip: { x: clipX, y: clipY, width: clipRight - clipX, height: clipBottom - clipY },
  })
  await shot(page, 'e2e-03-process-open')

  await reasoningRow.click()
  const reasoningBody = reasoning.locator('[class*="thinkBody"]').first()
  await expect(reasoningBody).toContainText('detailed body is expanded')

  const plan = page.locator('[data-chat-flow-kind="external-plan"]').first()
  await expect(plan).toBeVisible()
  const planRowProbe = await plan
    .locator('[data-disclosure-row]')
    .first()
    .evaluate((row) => {
      const separator = row.querySelector('[data-shimmer-decoration]')
      const separatorBox = separator?.getBoundingClientRect()
      return {
        height: row.getBoundingClientRect().height,
        separatorWidth: separatorBox?.width ?? 0,
        separatorHeight: separatorBox?.height ?? 0,
      }
    })
  expect(planRowProbe.height).toBeLessThanOrEqual(26)
  expect(planRowProbe.separatorWidth).toBeGreaterThan(1)
  expect(planRowProbe.separatorHeight).toBeGreaterThan(1)
  await plan.locator('[data-disclosure-row]').click()
  const planCard = plan.locator('[class*="detailsRoot"]').first()
  await expect(planCard).toBeVisible()
  await expect(plan.locator('[data-plan-entries]')).toHaveAttribute('data-plan-entries', '3')
  await expect(planCard).toContainText('Inspect call sites')
  const planCardProbe = await planCard.evaluate((card) => {
    const style = getComputedStyle(card)
    return {
      marginLeft: style.marginLeft,
      borderTopStyle: style.borderTopStyle,
      backgroundColor: style.backgroundColor,
    }
  })
  expect(planCardProbe.marginLeft).toBe('4px')
  expect(planCardProbe.borderTopStyle).toBe('solid')
  expect(planCardProbe.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
  await elementShot(plan, 'e2e-03-plan-card')

  const tool = page.locator('[data-chat-flow-kind="external-tool"]').filter({ hasText: 'src/app.ts' }).first()
  await expect(tool).toBeVisible()
  await expect(tool).toContainText('Edit')
  // The title names exactly the call's one path, so the summary is the native
  // dotted file link instead of the repeated harness title.
  expect(await tool.locator('[data-disclosure-row] button[class*="fileLink"]').count()).toBe(1)
  expect(await tool.innerText()).not.toContain('Executed by')
  expect(await tool.locator('[data-tone]').count()).toBe(0)

  // Enter on the focused file link activates the link itself; it must not
  // bubble into the disclosure row's keydown handler and toggle expansion.
  const editRow = tool.locator('[data-disclosure-row]').first()
  const expandedBefore = await editRow.getAttribute('aria-expanded')
  await tool.locator('button[class*="fileLink"]').first().focus()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(400)
  expect(await editRow.getAttribute('aria-expanded')).toBe(expandedBefore)
  await dismissBlockingDialogs(page, 4)

  const execute = page
    .locator('[data-chat-flow-kind="external-tool"]')
    .filter({ hasText: 'pnpm vitest run packages/plugin' })
    .first()
  await expect(execute).toBeVisible()
  await expect(execute).toContainText('Bash')
  await expect(execute).toContainText('pnpm vitest run packages/plugin')
  const executeRowProbe = await execute
    .locator('[data-disclosure-row]')
    .first()
    .evaluate((row) => {
      const summaryText = row.querySelector<HTMLElement>('[class*="summary"]:not([class*="summarySuffix"])')
      const separatorBox = row.querySelector('[data-shimmer-decoration]')?.getBoundingClientRect()
      const style = summaryText === null ? null : getComputedStyle(summaryText)
      return {
        height: row.getBoundingClientRect().height,
        separatorWidth: separatorBox?.width ?? 0,
        whiteSpace: style?.whiteSpace ?? null,
        textOverflow: style?.textOverflow ?? null,
        clipped: summaryText !== null && summaryText.scrollWidth > summaryText.clientWidth,
      }
    })
  expect(executeRowProbe.height).toBeLessThanOrEqual(26)
  expect(executeRowProbe.separatorWidth).toBeGreaterThan(1)
  expect(executeRowProbe.whiteSpace).toBe('nowrap')
  expect(executeRowProbe.textOverflow).toBe('ellipsis')
  expect(executeRowProbe.clipped).toBe(true)

  // Expand the edit card itself: diff + terminal reference + captured output.
  await tool.locator('[data-disclosure-row]').click()
  const toolBody = page.locator('[data-tool-call="tc-edit"]')
  await expect(toolBody).toBeVisible({ timeout: 10_000 })
  await expect(toolBody).toContainText('console.log(x)')
  await expect(toolBody.locator('[data-terminal-ref="term-fixture-1"]')).toBeVisible()
  await expect(toolBody).toContainText('Test Files')

  // Expand the execute card: the extracted command becomes a TerminalBlock.
  await execute.locator('[data-disclosure-row]').click()
  const executeBody = page.locator('[data-tool-call="tc-execute"]')
  await expect(executeBody).toBeVisible({ timeout: 10_000 })
  await expect(executeBody).toContainText('pnpm vitest run packages/plugin')
  await expect(executeBody).toContainText('Test Files  3 passed (3)')
  expect(await executeBody.locator('[data-terminal-ref="term-fixture-execute"]').count()).toBe(0)
  await elementShot(execute, 'e2e-04-execute-terminal')
  await shot(page, 'e2e-04-tool-card')

  // Expand the read card: non-terminal calls use the native IN/OUT card,
  // with no raw-JSON details disclosure underneath.
  await longRead.locator('[data-disclosure-row]').click()
  const readBody = page.locator('[data-tool-call="tc-long-read"]')
  await expect(readBody).toBeVisible({ timeout: 10_000 })
  const ioCard = readBody.locator('[class*="ioCard"]').first()
  await expect(ioCard).toBeVisible()
  await expect(ioCard).toContainText('"file_path": "src/client/styles.ts"')
  await expect(ioCard).toContainText('"offset": 1590')
  await expect(ioCard).toContainText('display: grid')
  await expect(ioCard.locator('[class*="ioLabel"]').nth(0)).toHaveText('IN')
  await expect(ioCard.locator('[class*="ioLabel"]').nth(1)).toHaveText('OUT')
  await expect(readBody).not.toContainText('Raw input')
  await expect(readBody).not.toContainText('Raw output')
  await expect(readBody).not.toContainText('原始输入')
  await expect(readBody).not.toContainText('原始输出')
  expect(await readBody.locator('details').count()).toBe(0)
  const ioProbe = await ioCard.evaluate((card) => {
    const section = card.querySelector('[class*="ioSection"]')
    const label = card.querySelector('[class*="ioLabel"]')
    if (
      !(card instanceof HTMLElement) ||
      !(section instanceof HTMLElement) ||
      !(label instanceof HTMLElement)
    ) {
      throw new Error('expected the io card, section, and gutter label to be elements')
    }
    const sectionStyle = getComputedStyle(section)
    return {
      cardDisplay: getComputedStyle(card).display,
      sectionMaxHeight: sectionStyle.maxHeight,
      sectionOverflowY: sectionStyle.overflowY,
      labelPosition: getComputedStyle(label).position,
    }
  })
  expect(ioProbe).toEqual({
    cardDisplay: 'grid',
    sectionMaxHeight: '150px',
    sectionOverflowY: 'auto',
    labelPosition: 'sticky',
  })
  await elementShot(longRead, 'e2e-05-io-card')
  await elementShot(ioCard, 'e2e-05-io-card-crop')
  await shot(page, 'e2e-05-io-card-page')
  console.log('=== console errors/warnings ===')
  console.log(consoleLines.slice(0, 40).join('\n') || '(none)')
})

test('config modal round-trips a runtime option to the harness', async ({ page }) => {
  test.setTimeout(180_000)
  await openApp(page, host!)
  await dismissFirstRun(page)
  // Each test gets a fresh browser context: reopen the rich e2e-main session
  // from the sidebar, then use the header gear — the only config-modal entry.
  await openSessionFromSidebar(page, 'run the rich scenario')
  await expect(page.locator('[data-external-session-badge]').first()).toBeVisible({ timeout: 20_000 })
  const gear = page
    .locator('[data-external-session-badge]')
    .getByRole('button', { name: 'Open external harness settings' })
    .first()
  await expect(gear).toBeVisible({ timeout: 15_000 })
  await gear.click()

  const modal = page.getByRole('dialog').filter({ hasText: 'External harness settings' }).last()
  await expect(modal).toBeVisible()
  await shot(page, 'e2e-05-config-modal')

  // The harness-reported options render grouped as native menu buttons; the
  // model control starts at 'Fast'.
  const modelTrigger = modal.getByRole('button', { name: 'Model Fast' })
  await expect(modelTrigger).toBeVisible({ timeout: 10_000 })
  await expect(modelTrigger).toHaveAttribute('aria-haspopup', 'menu')
  await expect(modal.locator('select')).toHaveCount(0)

  await modelTrigger.click()
  await shot(page, 'e2e-05-config-menu')
  await page.getByRole('menuitem', { name: 'Smart' }).click()
  // The write goes Remote → runtime → ACP session/set_config_option; the
  // fixture's persisted session record is the ground truth.
  await expect
    .poll(
      () => {
        const store = readFixtureStore(home, 'e2e-main')
        const extId = Object.keys(store.sessions)[0]
        return extId === undefined
          ? undefined
          : store.sessions[extId]?.configOptions?.find((o) => o.id === 'model')?.currentValue
      },
      { timeout: 20_000 },
    )
    .toBe('smart')
  // …and the projection folded the resulting config.updated record back, so
  // the control itself shows the new value without a manual refresh.
  await expect(modal.getByRole('button', { name: 'Model Smart' })).toBeVisible({ timeout: 15_000 })
  await shot(page, 'e2e-06-config-applied')
  await page.keyboard.press('Escape')

  // Verify the selected route on the trigger itself. An unselected model
  // can also be visible once the native picker is open.
  const picker = page.getByRole('button', { name: /select model/i }).first()
  await expect(picker.locator('[data-provider-id="e2e-main"][data-model-id="smart"]')).toBeVisible({
    timeout: 10_000,
  })
  await picker.click()
  await shot(page, 'e2e-07-native-picker-virtual-model')
  await page.keyboard.press('Escape')
})

test('reload replays the identical chat nodes', async ({ page }) => {
  test.setTimeout(180_000)
  await openApp(page, host!)
  await dismissFirstRun(page)

  // Make sure the rich e2e-main session is the one on screen.
  if ((await page.locator('[data-chat-flow-kind="external-message"]').count()) === 0) {
    await openSessionFromSidebar(page, 'run the rich scenario')
    await page
      .locator('[data-chat-flow-kind="external-message"]')
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
  }
  await expandTurnProcess(page)
  const before = await chatNodeSnapshot(page)
  expect(before.filter((n) => n.kind === 'external-message').length).toBeGreaterThan(0)
  expect(before.filter((n) => n.kind === 'external-tool').length).toBeGreaterThan(0)
  writeJsonArtifact('e2e-nodes-before-reload', before)

  await page.reload({ waitUntil: 'domcontentloaded' })
  await dismissFirstRun(page)
  // The app restores the last-open session; if it lands on the hero instead,
  // reopen the session from the sidebar.
  if ((await page.locator('[data-chat-flow-kind="external-message"]').count()) === 0) {
    await openSessionFromSidebar(page, 'run the rich scenario')
  }
  await page
    .locator('[data-chat-flow-kind="external-message"]')
    .first()
    .waitFor({ state: 'visible', timeout: 20_000 })
  await expandTurnProcess(page)
  const after = await chatNodeSnapshot(page)
  writeJsonArtifact('e2e-nodes-after-reload', after)

  // Event-sourced replay: identical node kinds in identical order.
  expect(after.map((n) => n.kind)).toEqual(before.map((n) => n.kind))
  await expect(
    page.locator('[data-chat-flow-kind="external-message"]').filter({ hasText: 'stays green' }).first(),
  ).toBeVisible()
  await shot(page, 'e2e-08-after-reload')
})

test('permission request answers through the native ApprovalPanel', async ({ page }) => {
  test.setTimeout(240_000)
  await openApp(page, host!)
  await dismissFirstRun(page)
  await createExternalViaNativeUi(page, 'e2e-perm', 'fast')

  // Approve once → the harness must receive the offered allow_once option.
  await sendPrompt(page, 'do the privileged thing')
  const approval = page.locator('[data-approval-key]').first()
  await approval.waitFor({ state: 'visible', timeout: 20_000 })
  await expect(approval).toContainText('Fixture privileged tool')
  await shot(page, 'e2e-09-approval')
  await approval.getByRole('button', { name: 'Allow once' }).click()
  await expect(
    page
      .locator('[data-chat-flow-kind="external-message"], [data-chat-flow-kind="external-notice"]')
      .filter({ hasText: 'perm:allow-once' })
      .first(),
  ).toBeVisible({ timeout: 20_000 })
  await shot(page, 'e2e-10-approved')

  // Reject → reject_once, never reject_always.
  await sendPrompt(page, 'do the privileged thing again')
  await approval.waitFor({ state: 'visible', timeout: 20_000 })
  await approval.getByRole('button', { name: /^Reject$/ }).click()
  await expect(
    page
      .locator('[data-chat-flow-kind="external-message"], [data-chat-flow-kind="external-notice"]')
      .filter({ hasText: 'perm:reject-once' })
      .first(),
  ).toBeVisible({ timeout: 20_000 })
  await shot(page, 'e2e-11-rejected')
})

test('stop cancels a slow turn and renders only the native quiet stopped tag', async ({ page }) => {
  test.setTimeout(180_000)
  await openApp(page, host!)
  await dismissFirstRun(page)
  await createExternalViaNativeUi(page, 'e2e-slow', 'fast')

  await sendPrompt(page, 'stream slowly')
  // The fixture ticks every 100 ms; the stop control appears while running.
  const stopButton = page.getByRole('button', { name: /stop|cancel/i }).first()
  await stopButton.waitFor({ state: 'visible', timeout: 15_000 })
  await stopButton.click()

  // The host closes the turn as aborted: the native process row reads Stopped.
  const processRow = page.locator('[data-chat-flow-kind="turn-process"]').first()
  await expect(processRow).toContainText('Stopped', { timeout: 20_000 })

  // Exactly one quiet inline tag continues the partial reply — no bordered
  // notice, no icon, no amber, and no 'Turn cancelled' copy anywhere.
  const tag = page.locator('[data-notice-outcome="cancelled"]').first()
  await expect(tag).toBeVisible({ timeout: 20_000 })
  expect(await page.locator('[data-notice-outcome="cancelled"]').count()).toBe(1)
  await expect(tag).toHaveText('Stopped')
  const tagProbe = await tag.evaluate((el) => {
    const style = getComputedStyle(el)
    return {
      fontSize: style.fontSize,
      lineHeight: style.lineHeight,
      padding: `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`,
      borderWidth: style.borderTopWidth,
      backgroundColor: style.backgroundColor,
    }
  })
  expect(tagProbe.fontSize).toBe('11px')
  expect(tagProbe.lineHeight).toBe('18px')
  expect(tagProbe.padding).toBe('0px 6px 0px 6px')
  expect(tagProbe.borderWidth).toBe('0px')
  expect(tagProbe.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
  expect(await page.locator('body').innerText()).not.toContain('Turn cancelled')

  // The tag continues the partial text at the native 16px body gap.
  const gapProbe = await page.evaluate(() => {
    const tagEl = document.querySelector('[data-notice-outcome="cancelled"]')
    const tagFlow = tagEl?.closest('[data-chat-flow-kind]')
    const message = [...document.querySelectorAll('[data-chat-flow-kind="external-message"]')].at(-1)
    if (!(tagFlow instanceof HTMLElement) || !(message instanceof HTMLElement)) return null
    return tagFlow.getBoundingClientRect().top - message.getBoundingClientRect().bottom
  })
  expect(gapProbe).not.toBeNull()
  expect(Math.abs((gapProbe ?? 0) - 16)).toBeLessThanOrEqual(2)
  await shot(page, 'e2e-12-cancelled')
})

test('a crashing harness yields exactly one red failure row for the turn', async ({ page }) => {
  test.setTimeout(240_000)
  await openApp(page, host!)
  await dismissFirstRun(page)
  await createExternalViaNativeUi(page, 'e2e-crash', 'fast')

  await sendPrompt(page, 'crash mid turn')
  // The harness exits(42) after one chunk: the Host closes the turn with the
  // native error row, and the plugin's own notices must not duplicate it.
  await expandTurnProcess(page)
  await page.waitForTimeout(2_000)
  // Every failure row — native or plugin — shares the turn-error geometry,
  // so a single class-family count catches duplicates from either side.
  const probe = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[class*="turnErrorRow"]')].map((el) => ({
      text: el.textContent?.slice(0, 200) ?? '',
      flowKind: el.closest('[data-chat-flow-kind]')?.getAttribute('data-chat-flow-kind') ?? null,
    }))
    const pluginNotices = [...document.querySelectorAll('[data-notice-kind]')].map((el) => ({
      kind: el.getAttribute('data-notice-kind'),
      outcome: el.getAttribute('data-notice-outcome'),
      text: el.textContent?.slice(0, 160) ?? '',
    }))
    return { rows, pluginNotices }
  })
  console.log('crash probe:', JSON.stringify(probe))
  // Exactly one red failure row total: the native turn-error row alone, with
  // no plugin notice duplicating it.
  expect(probe.rows.length).toBe(1)
  expect(probe.pluginNotices.length).toBe(0)
  await shot(page, 'e2e-17-crash')
})

test('stopping during an unfinished tool call freezes the row as stopped', async ({ page }) => {
  test.setTimeout(240_000)
  await openApp(page, host!)
  await dismissFirstRun(page)
  await createExternalViaNativeUi(page, 'e2e-toolstop', 'fast')

  await sendPrompt(page, 'run the endless tool')
  // The fixture emits the never-settling execute call at prompt start, so the
  // call is already in flight when the turn starts running. Stop as soon as
  // the composer confirms the running turn — waiting for streamed output
  // would eat the short turn window.
  const stopButton = page.getByRole('button', { name: /stop generating/i }).first()
  await stopButton.waitFor({ state: 'visible', timeout: 15_000 })
  const probe = await page.evaluate(() => ({
    toolFlowItems: document.querySelectorAll('[data-chat-flow-kind="external-tool"]').length,
    visibleToolText: [...document.querySelectorAll('[data-chat-flow-kind="external-tool"]')]
      .map((el) => (el instanceof HTMLElement ? el.innerText.slice(0, 120) : ''))
      .join('|'),
  }))
  console.log('mid-turn tool visibility probe:', JSON.stringify(probe))
  await stopButton.click()

  // Once the turn closes, the unsettled call renders the warning-coloured
  // stopped summary instead of shimmering forever.
  await expandTurnProcess(page)
  const tool = page.locator('[data-chat-flow-kind="external-tool"]').first()
  await expect(tool).toBeVisible({ timeout: 20_000 })
  await expect(tool).toContainText('Stopped', { timeout: 20_000 })
  const stoppedProbe = await tool
    .locator('[data-disclosure-row]')
    .first()
    .evaluate((row) => {
      const summary = row.querySelector('[class*="stoppedSummary"]')
      const shimmer = row.querySelector('[data-shimmer="true"]')
      return {
        hasStoppedSummary: summary instanceof HTMLElement,
        color: summary instanceof HTMLElement ? getComputedStyle(summary).color : null,
        stillShimmering: shimmer !== null,
      }
    })
  expect(stoppedProbe.hasStoppedSummary).toBe(true)
  expect(stoppedProbe.stillShimmering).toBe(false)
  await shot(page, 'e2e-18-stop-in-tool')
})

test('a native session coexists in the same workspace', async ({ page }) => {
  test.setTimeout(120_000)
  await openApp(page, host!)
  await dismissFirstRun(page)

  // New Session creates a plain native session — no external badge, and the
  // external sessions remain listed alongside it.
  await page
    .getByRole('button', { name: /new session/i })
    .first()
    .click()
  await page.waitForTimeout(1500)
  await expect(page.locator('[role="textbox"]').first()).toBeVisible()
  await expect(page.locator('[data-external-session-badge]')).toHaveCount(0)
  await shot(page, 'e2e-13-native-session')
})

test('a blank external session is declined by the native New Session probe', async ({ page }) => {
  test.setTimeout(180_000)
  await openApp(page, host!)
  await dismissFirstRun(page)

  // Create an external session but never send a prompt: it is still blank, so
  // the native New Session path probes it as a reusable blank. That probe must
  // decline through `agent-preset/locked` and mint a fresh native session —
  // never surface the raw dsh-scope "already bound to a parent" error.
  await createExternalViaNativeUi(page, 'e2e-main', 'fast')
  await expect(page.locator('[data-external-mode-select] button').first()).toBeVisible()

  // Keep the workspace and controller alive while EAR replaces its store.
  const ctx = host!.ctx
  await setLoaderEntryDisabled(ctx, { id: 'dsh-ear-service' }, true)
  await setLoaderEntryDisabled(ctx, { id: 'dsh-ear-service' }, false)
  await expect.poll(() => service(ctx, 'externalAgentRuntimeRemote') !== undefined).toBe(true)

  await page
    .getByRole('button', { name: /new session/i })
    .first()
    .click({ timeout: 15_000 })
  // The header badge is hidden even on blank external sessions. Check that
  // we actually left the external composer before accepting the new chat.
  await expect(page.locator('[data-external-mode-select]')).toHaveCount(0, { timeout: 15_000 })
  await expect(page.locator('[role="textbox"]').first()).toBeVisible()
  await expect(page.locator('[data-external-session-badge]')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText("domain 'dsh_ear' is closed")
  expect(await page.locator('body').innerText()).not.toContain('failed to create session')
  await shot(page, 'e2e-16-blank-external-new-session')
})

test('host restart: the external session reopens and continues', async ({ page }) => {
  test.setTimeout(300_000)
  // Graceful host shutdown, then a fresh in-process boot over the SAME
  // $DSH_HOME — plugin records and bindings persist on disk.
  await host!.shutdown.shutdown(0).catch(() => {})
  host = await bootWebHost({ home, overlayPath, workdir })
  await openApp(page, host)
  await dismissFirstRun(page)

  // Reopen the rich session from the sidebar and continue the conversation.
  await openSessionFromSidebar(page, 'run the rich scenario')
  await page
    .locator('[data-chat-flow-kind="external-message"]')
    .first()
    .waitFor({ state: 'visible', timeout: 30_000 })
  await expect(page.locator('[data-external-session-badge]').first()).toBeVisible()
  await shot(page, 'e2e-14-after-restart')

  await sendPrompt(page, 'one more turn after restart')
  // `.last()` cannot wait for the post-restart turn here: the reopened
  // history already renders one `stays green` message from the first turn,
  // so `.last()` resolves to it instantly and the assertion passes before
  // the new turn even starts — letting the afterAll shutdown race the
  // in-flight lazy re-attach. `.nth(1)` waits for the SECOND rendering of
  // the phrase, which only the completed post-restart turn produces.
  await expect(
    page.locator('[data-chat-flow-kind="external-message"]').filter({ hasText: 'stays green' }).nth(1),
  ).toBeVisible({ timeout: 40_000 })
  await shot(page, 'e2e-15-restart-turn')
})
