/**
 * Browser E2E lane — ADR-0015 native subagent delegation.
 *
 * One real DSH `web` profile + Chromium. A fixture harness session (opted
 * into delegation through its harness config) delegates to a DSH-NATIVE
 * subagent whose loop runs against the scripted model; the child is then
 * opened from the parent's NATIVE subagent UI exactly like a user would:
 *
 * 1. create the external session through the native model picker, type the
 *    delegation call into the composer (the fixture is a real MCP client of
 *    the session endpoint), and watch the child appear in the parent's
 *    subagent catalog;
 * 2. open the child from the header lineage switcher, screenshot the
 *    running child page, then the completed one — the result text renders
 *    in the child transcript and the composer is the native continuable
 *    one (a real textbox, not the read-only replacement);
 * 3. the parent page shows the catalog entry throughout.
 *
 * Screenshots land in `artifacts/e2e/<date>/` and are copied to
 * `artifacts/native-subagents/` for review.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import {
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
  shot,
  writeOverlay,
  type BootedHost,
  type DshRuntimeLib,
} from './support.ts'
import { installScriptedLlm, type ScriptedReply } from '../integration/support/scripted-llm.ts'
import { service } from '../integration/support/host.ts'

const RUNTIME_ID = 'e2e-sub'
const CHILD_RESULT = 'e2e-child-result-text'

let home = ''
let workdir = ''
let host: BootedHost | undefined
let mcpLogPath = ''
let page: Page

/** Fixture agent row with the delegation opt-in and the MCP log env. */
function subAgentYaml(fixtureAgent: string): string {
  return [
    `      - id: ${JSON.stringify(RUNTIME_ID)}`,
    `        displayName: ${JSON.stringify('E2E Subagents')}`,
    `        command: ${JSON.stringify(process.execPath)}`,
    '        args:',
    `          - ${JSON.stringify(fixtureAgent)}`,
    '        env:',
    '          FIXTURE_SCENARIO: "mcp,resume"',
    `          FIXTURE_SESSION_STORE: ${JSON.stringify(join(home, 'e2esub.sessions.json'))}`,
    `          FIXTURE_PIDFILE: ${JSON.stringify(join(home, 'e2esub.pid'))}`,
    `          FIXTURE_MCP_LOG: ${JSON.stringify(mcpLogPath)}`,
    '        nativeSubagents: true',
    '        models:',
    '          - fast',
  ].join('\n')
}

/** Slow enough that the running child page can be screenshot mid-turn. */
async function e2eRouter(call: { readonly text: string }): Promise<ScriptedReply> {
  if (call.text.includes('e2e-delegation-task')) {
    await new Promise((resolve) => setTimeout(resolve, 8_000))
    return { text: CHILD_RESULT }
  }
  return { text: 'scripted-final' }
}

interface McpLogLine {
  readonly event: string
  readonly tools?: string[]
  readonly tool?: string
  readonly text?: string
  readonly isError?: boolean
}

function readMcpLog(): McpLogLine[] {
  if (!existsSync(mcpLogPath)) return []
  return readFileSync(mcpLogPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as McpLogLine)
}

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
  home = await prepareScratchHome(`e2e-subagents-${process.pid}`)
  workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  mcpLogPath = join(home, 'e2esub.mcp.jsonl')
  const fixtureAgent = join(lib.REPO_ROOT, FIXTURE_REL)
  process.env.DSH_TELEMETRY_DISABLED = '1'
  const overlayPath = writeOverlay(
    home,
    'ear-subagents-e2e.overlay.yml',
    buildOverlay([subAgentYaml(fixtureAgent)]) + E2E_OVERLAY_TAIL,
  )
  expect(await lib.installPluginProfile('web', home, process.env.DSH_SMOKE_PLUGIN_SOURCE)).toBe(0)
  host = await bootWebHost({ home, overlayPath, workdir })
  installScriptedLlm(host.ctx, e2eRouter)
  await service<any>(host.ctx, 'agentDefaultModel').saveSelection({ provider: 'scripted', model: 'plain' })
  page = await (await browser.newContext({ locale: 'en-US' })).newPage()
  await openApp(page, host)
  await dismissFirstRun(page)
  await createWorkspace(page, workdir)
})

test.afterAll(async () => {
  await page?.close()
  await host?.shutdown.shutdown(0)
})

test('delegate to a native subagent and open it from the parent UI', async () => {
  test.setTimeout(240_000)
  // --- create the external session through the native entry -----------
  await dismissBlockingDialogs(page, 12)
  await page
    .getByRole('button', { name: /new session/i })
    .first()
    .click({ timeout: 15_000 })
  await page.waitForTimeout(1_000)
  const trigger = page.locator('button[aria-label^="Select model"]').first()
  await trigger.waitFor({ state: 'visible', timeout: 15_000 })
  await trigger.click()
  // The hero seats the picker behind a `Model …` submenu; the session
  // header shows the radio rows directly — tolerate both.
  const submenu = page.getByRole('menuitem', { name: /^Model / }).first()
  await submenu.or(page.getByRole('menuitemradio').first()).first().waitFor()
  if (await submenu.isVisible()) await submenu.click()
  const row = page
    .locator(`button[role="menuitemradio"]:has([data-provider-id="${RUNTIME_ID}"][data-model-id="fast"])`)
    .first()
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  await row.click()
  await page.getByText('dsh-ear', { exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForTimeout(1_000)

  await trigger.click()
  const summary = page.locator('[data-model-menu-pane="external-native-subagents"]')
  await expect(summary).toContainText('DSH Subagent')
  await page.screenshot({ path: join(artifactDir(), 'mode-picker.png'), animations: 'disabled' })
  const menu = page.getByRole('menu').filter({ has: summary }).last()
  await menu.screenshot({ path: join(artifactDir(), 'menu-dsh.png'), animations: 'disabled' })
  await summary.click()
  const paneSwitch = page.getByRole('switch', { name: 'DSH Subagent', exact: true })
  await expect(paneSwitch).toBeChecked()
  await page.screenshot({ path: join(artifactDir(), 'mode-pane.png'), animations: 'disabled' })
  await page
    .locator('[data-native-subagents-row]')
    .screenshot({ path: join(artifactDir(), 'switch-on.png'), animations: 'disabled' })
  await paneSwitch.click()
  await expect(paneSwitch).not.toBeChecked()
  await page.screenshot({ path: join(artifactDir(), 'mode-pane-native.png'), animations: 'disabled' })
  await page
    .locator('[data-native-subagents-row]')
    .screenshot({ path: join(artifactDir(), 'switch-off.png'), animations: 'disabled' })
  await paneSwitch.click()
  await expect(paneSwitch).toBeChecked()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')

  // --- delegate: the fixture is a real MCP client of the endpoint -----
  const exposedStart = (): string | null =>
    (
      readMcpLog()
        .filter((line) => line.event === 'mcp-connect')
        .at(-1)?.tools ?? []
    ).find((name) => name.endsWith('dsh_subagent_start')) ?? null
  await expect.poll(exposedStart, { timeout: 30_000 }).not.toBeNull()
  const startTool = exposedStart() as string

  await sendPrompt(`mcp-call ${startTool} {"description":"e2e child","prompt":"e2e-delegation-task"}`)

  // The child id comes from the in-host tool result captured in the MCP log.
  let childId = ''
  await expect
    .poll(
      () => {
        const call = readMcpLog()
          .filter((line) => line.event === 'mcp-call' && line.tool?.endsWith('dsh_subagent_start'))
          .at(-1)
        if (call?.text === undefined) return null
        try {
          childId = String(JSON.parse(call.text).id ?? '')
        } catch {
          return null
        }
        return childId === '' ? null : childId
      },
      { timeout: 60_000 },
    )
    .not.toBeNull()
  expect(childId).toMatch(/^session-/)

  // --- open the child from the parent's native subagent UI ------------
  // The session panel catalogs the child under "Subagents"; clicking the
  // row opens the child page exactly like the native UI offers it.
  const childRow = page.getByRole('button', { name: /e2e child/i }).first()
  await childRow.waitFor({ state: 'visible', timeout: 30_000 })
  await shot(page, 'native-subagents-parent-catalog')
  await childRow.click()
  await page.waitForTimeout(1_500)
  await shot(page, 'native-subagents-child-running')

  // The composer is the native continuable one — never the read-only
  // replacement — and the header lineage names the child under its parent.
  await expect(page.locator('[role="textbox"]').first()).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('e2e child').first()).toBeVisible()

  // --- completion: the scripted result text renders in the transcript -
  await expect(page.getByText(CHILD_RESULT).first()).toBeVisible({ timeout: 60_000 })
  await page.screenshot({
    path: join(artifactDir(), 'native-subagents-child-completed.png'),
    animations: 'disabled',
  })

  // The parent page keeps the catalog entry: returning to the parent
  // through the lineage breadcrumb, the child row is still the way in.
  await page
    .getByText(/mcp-call dsh-ear/)
    .first()
    .click()
  await page.waitForTimeout(1_000)
  await expect(page.getByRole('button', { name: /e2e child/i }).first()).toBeVisible({ timeout: 15_000 })
  const card = page.locator('[data-subagent-task="result"]')
  await expect(card).toContainText('Running')
  await expandTurnProcess(page)
  const invocation = page.locator('[data-subagent-task="start"]')
  await expect(invocation).toContainText('e2e child')
  await shot(page, 'native-subagents-parent-after')
  await invocation.getByRole('button').first().click()
  // The task prompt sits in the collapsible Task group inside the details card.
  const promptGroup = invocation.locator('details summary').first()
  await expect(promptGroup).toHaveCount(1)
  await promptGroup.click()
  await expect(invocation).toContainText('e2e-delegation-task')
  // The result echo starts open — it is the assistant's actual answer — so
  // the child id is already visible in its details card without toggling.
  await expect(card).toContainText(childId)
  await page.screenshot({ path: join(artifactDir(), 'task-details.png'), animations: 'disabled' })

  const statusTool = readMcpLog()
    .find((line) => line.event === 'mcp-connect')
    ?.tools?.find((name) => name.endsWith('dsh_subagent_status'))
  expect(statusTool).toBeTruthy()
  await sendPrompt(`mcp-call ${statusTool} {"id":"${childId}","wait_seconds":15}`)
  await expect(card.last()).toContainText(CHILD_RESULT, { timeout: 30000 })
  await page.screenshot({ path: join(artifactDir(), 'task-result.png'), animations: 'disabled' })

  await page.getByRole('button', { name: 'Open external harness settings' }).first().click()
  const rowSettings = page.locator('[data-native-subagents-row]')
  await expect(rowSettings).toContainText('DSH Subagent')
  await expect(rowSettings).toContainText('Delegate through DSH')
  const mode = rowSettings.getByRole('switch')
  await expect(mode).toBeChecked()
  await page.screenshot({ path: join(artifactDir(), 'mode-dsh.png'), animations: 'disabled' })
  await mode.click()
  await expect(mode).not.toBeChecked()
  await expect(mode).toBeEnabled()
  await page.screenshot({ path: join(artifactDir(), 'mode-native.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await trigger.click()
  await expect(summary).toContainText('Native Subagent')
  await menu.screenshot({ path: join(artifactDir(), 'menu-native.png'), animations: 'disabled' })
  await page.screenshot({ path: join(artifactDir(), 'mode-picker-native.png'), animations: 'disabled' })
})
