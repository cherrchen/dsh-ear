/**
 * Model-transition acceptance: every animation frame's native model label is
 * recorded next to the host's durable selection events, so a transient
 * target → default → target reversion fails the run even though the final
 * model is correct.
 */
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
  service,
  shot,
  writeJsonArtifact,
  writeOverlay,
  type BootedHost,
} from './support.ts'
import { installScriptedLlm, SCRIPTED_PROVIDER } from '../integration/support/scripted-llm.ts'

const SCENARIO = 'resume,config-categories'
const EFFORTS = ['low', 'medium', 'high']

/** One run of identical consecutive frames. */
interface FrameRun {
  readonly at: number
  readonly model: string
  readonly editors: number
  frames: number
}

interface HostEvent {
  readonly at: number
  readonly sessionId: string
  readonly type: string
  readonly value: string
}

const TRIGGER = 'button[aria-label^="Select model"]'

const NATIVE = { provider: SCRIPTED_PROVIDER, model: 'plain' }

let host: BootedHost
let home: string
let page: Page
const hostEvents: HostEvent[] = []

const gate = (id: string): string => join(home, `${id}.sessions.json`)

function gatedAgent(id: string, models: readonly string[], scenario: string): string {
  const block = agentYaml(home, fixture, id, scenario, id, models)
  return [
    block.replace(
      '        env:\n',
      `        env:\n          FIXTURE_MODELS: ${JSON.stringify(models.join(','))}\n`,
    ),
    '        reasoning:',
    '          defaultEffort: medium',
    '          efforts:',
    ...EFFORTS.flatMap((id) => [`            - id: ${id}`, `              name: ${id}`]),
  ].join('\n')
}
let fixture = ''

async function openModels(): Promise<void> {
  await page.locator(TRIGGER).first().click()
  const submenu = page.getByRole('menuitem', { name: /^Model / }).first()
  await submenu.or(page.getByRole('menuitemradio').first()).first().waitFor()
  if (await submenu.isVisible()) await submenu.click()
}

async function pick(provider: string, model: string): Promise<void> {
  await openModels()
  await page
    .locator(`button[role="menuitemradio"]:has([data-provider-id="${provider}"][data-model-id="${model}"])`)
    .first()
    .click({ timeout: 5000 })
}

async function pickEffort(name: string): Promise<void> {
  await page.locator(TRIGGER).first().click()
  await page
    .getByRole('menuitem', { name: /effort|thinking|reasoning/i })
    .first()
    .click()
  await page
    .getByRole('menuitemradio', { name: new RegExp(`^${name}`, 'i') })
    .first()
    .click()
}

const seat = (provider: string, model: string) =>
  page.locator(`${TRIGGER} [data-provider-id="${provider}"][data-model-id="${model}"]`).first()

/** Sample the model seat and composer count on every animation frame. */
async function record(): Promise<() => Promise<FrameRun[]>> {
  const runs = await page.evaluateHandle((trigger) => {
    const state: { stop: boolean; runs: { at: number; model: string; editors: number; frames: number }[] } = {
      stop: false,
      runs: [],
    }
    const visible = (element: Element): boolean => element.getClientRects().length > 0
    const frame = (): void => {
      if (state.stop) return
      const seats = [...document.querySelectorAll(trigger)].filter(visible).map((element) => {
        const model = element.querySelector('[data-provider-id][data-model-id]')
        return model === null
          ? `(${element.textContent?.trim() ?? ''})`
          : `${model.getAttribute('data-provider-id')}/${model.getAttribute('data-model-id')}`
      })
      const model = seats.join('|') || '(no seat)'
      const editors = [...document.querySelectorAll('[role="textbox"]')].filter(visible).length
      const last = state.runs.at(-1)
      if (last !== undefined && last.model === model && last.editors === editors) last.frames += 1
      else state.runs.push({ at: Date.now(), model, editors, frames: 1 })
      requestAnimationFrame(frame)
    }
    frame()
    return state
  }, TRIGGER)
  return async () => {
    // A few settled frames after the last assertion catch a late reversion.
    await page.waitForTimeout(900)
    return runs.evaluate((state) => {
      state.stop = true
      return state.runs
    })
  }
}

/** Distinct model labels in display order. */
function labels(runs: readonly FrameRun[]): string[] {
  return runs.map((run) => run.model).filter((model, index, all) => index === 0 || all[index - 1] !== model)
}

function assertSingleComposer(runs: readonly FrameRun[]): void {
  expect(runs.filter((run) => run.editors === 0)).toEqual([])
  expect(runs.filter((run) => run.editors > 1)).toEqual([])
}

/** Persist and check one transition's frame trace beside the host events. */
async function settle(
  name: string,
  stop: () => Promise<FrameRun[]>,
  since: number,
  expected: readonly string[],
): Promise<void> {
  const runs = await stop()
  const events = hostEvents.filter((event) => event.at >= since)
  writeJsonArtifact(`model-transition-${name}`, { expected, labels: labels(runs), runs, events })
  console.log(name, labels(runs))
  await shot(page, `model-transition-${name}`)
  assertSingleComposer(runs)
  expect(labels(runs)).toEqual(expected)
}

async function newSession(): Promise<void> {
  await page
    .getByRole('button', { name: /new session/i })
    .first()
    .click()
  await expect(seat(NATIVE.provider, NATIVE.model)).toBeVisible({ timeout: 15000 })
}

const nativeLabel = (): string => `${NATIVE.provider}/${NATIVE.model}`
const composer = () => page.locator('[role="textbox"]:visible').first()

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ browser }) => {
  const lib = await dshRuntimeLib()
  home = await prepareScratchHome(`transition-${process.pid}`)
  fixture = join(lib.REPO_ROOT, FIXTURE_REL)
  const workdir = join(home, 'work')
  mkdirSync(workdir, { recursive: true })
  process.env.DSH_TELEMETRY_DISABLED = '1'
  const overlayPath = writeOverlay(
    home,
    'transition.overlay.yml',
    buildOverlay([
      gatedAgent('devin', ['swe-2-high', 'swe-2-low'], `${SCENARIO},gate-create`),
      gatedAgent('other', ['fast', 'smart'], SCENARIO),
      gatedAgent('broken', ['fast'], `${SCENARIO},gate-create,auth`),
      gatedAgent('cancelme', ['fast'], `${SCENARIO},gate-create`),
      gatedAgent('stale', ['fast'], `${SCENARIO},gate-create`),
    ]) + E2E_OVERLAY_TAIL,
  )
  expect(await lib.installPluginProfile('web', home, process.env.DSH_SMOKE_PLUGIN_SOURCE)).toBe(0)
  host = await bootWebHost({ home, overlayPath, workdir })
  installScriptedLlm(host.ctx)
  await service<any>(host.ctx, 'agentDefaultModel').saveSelection(NATIVE)
  ;(host.ctx as any).on(
    'session/event',
    (session: { id: string }, event: { type: string; data: any }) => {
      if (event.type !== 'model/selection' && !/dsh-ear\/(promotion|handoff)$/.test(event.type)) return
      hostEvents.push({
        at: Date.now(),
        sessionId: session.id,
        type: event.type,
        value:
          event.type === 'model/selection'
            ? `${event.data.provider}/${event.data.model}`
            : JSON.stringify(event.data?.data ?? event.data),
      })
    },
    { global: true },
  )
  page = await (await browser.newContext({ locale: 'en-US' })).newPage()
  await openApp(page, host)
  await dismissFirstRun(page)
  await createWorkspace(page, workdir)
})

test.afterAll(async () => {
  await page?.close()
  await host?.shutdown.shutdown(0)
})

const defaultModel = (): { provider: string; model: string } =>
  service<any>(host.ctx, 'agentDefaultModel').currentSelection()

test('native → devin/swe-2-high with a slow harness never reverts', async () => {
  await newSession()
  await composer().click()
  await page.keyboard.type('carried draft')
  const since = Date.now()
  const stop = await record()
  await pick('devin', 'swe-2-high')
  await expect.poll(() => existsSync(`${gate('devin')}.waiting`), { timeout: 15000 }).toBe(true)
  await expect(seat('devin', 'swe-2-high')).toBeVisible()
  await composer().press('Enter')
  await expect(page.getByText(/Switching to an external session/).first()).toBeVisible()
  writeFileSync(`${gate('devin')}.release`, '1')
  await expect
    .poll(() => hostEvents.some((event) => event.at >= since && event.type.endsWith('/promotion')), {
      timeout: 20000,
    })
    .toBe(true)
  await expect(composer()).toContainText('carried draft')
  await settle('native-to-ear', stop, since, [nativeLabel(), 'devin/swe-2-high'])
  expect(defaultModel()).toMatchObject(NATIVE)
})

test('same harness model and effort switches move once', async () => {
  let since = Date.now()
  let stop = await record()
  await pick('devin', 'swe-2-low')
  await expect(seat('devin', 'swe-2-low')).toBeVisible()
  await settle('same-harness-model', stop, since, ['devin/swe-2-high', 'devin/swe-2-low'])
  since = Date.now()
  stop = await record()
  await pickEffort('high')
  await settle('same-harness-effort', stop, since, ['devin/swe-2-low'])
  await expect(page.locator(TRIGGER).first()).toContainText(/high/i)
  expect(defaultModel()).toMatchObject(NATIVE)
})

test('EAR → EAR hands over once', async () => {
  const since = Date.now()
  const stop = await record()
  await pick('other', 'smart')
  await expect(seat('other', 'smart')).toBeVisible({ timeout: 20000 })
  await expect(composer()).toContainText('carried draft')
  await settle('ear-to-ear', stop, since, ['devin/swe-2-low', 'other/smart'])
  expect(defaultModel()).toMatchObject(NATIVE)
})

test('EAR → native hands over once', async () => {
  const since = Date.now()
  const stop = await record()
  await pick(NATIVE.provider, NATIVE.model)
  await expect(seat(NATIVE.provider, NATIVE.model)).toBeVisible({ timeout: 20000 })
  await expect(composer()).toContainText('carried draft')
  await settle('ear-to-native', stop, since, ['other/smart', nativeLabel()])
})

test('a failed promotion rolls back once and says why', async () => {
  const since = Date.now()
  const stop = await record()
  await pick('broken', 'fast')
  await expect(seat('broken', 'fast')).toBeVisible()
  writeFileSync(`${gate('broken')}.release`, '1')
  await expect(seat(NATIVE.provider, NATIVE.model)).toBeVisible({ timeout: 20000 })
  await expect(page.locator('[data-external-runtime-error]')).toBeVisible()
  await expect(composer()).toContainText('carried draft')
  await settle('failure', stop, since, [nativeLabel(), 'broken/fast', nativeLabel()])
  expect(defaultModel()).toMatchObject(NATIVE)
})

test('picking a native model cancels an in-flight promotion', async () => {
  const since = Date.now()
  const stop = await record()
  await pick('cancelme', 'fast')
  await expect(seat('cancelme', 'fast')).toBeVisible()
  await pick(NATIVE.provider, NATIVE.model)
  await expect(seat(NATIVE.provider, NATIVE.model)).toBeVisible()
  writeFileSync(`${gate('cancelme')}.release`, '1')
  await settle('cancel', stop, since, [nativeLabel(), 'cancelme/fast', nativeLabel()])
  expect(hostEvents.filter((event) => event.at >= since && event.type.endsWith('/promotion'))).toEqual([])
  await expect(composer()).toContainText('carried draft')
})

test('the newest of two quick picks wins and a stale target never opens', async () => {
  const since = Date.now()
  const stop = await record()
  await pick('stale', 'fast')
  await expect(seat('stale', 'fast')).toBeVisible()
  await pick('other', 'fast')
  await expect(seat('other', 'fast')).toBeVisible()
  writeFileSync(`${gate('stale')}.release`, '1')
  await expect
    .poll(() => hostEvents.filter((event) => event.at >= since && event.type.endsWith('/promotion')).length, {
      timeout: 20000,
    })
    .toBe(1)
  await settle('rapid', stop, since, [nativeLabel(), 'stale/fast', 'other/fast'])
  await expect(composer()).toContainText('carried draft')
  expect(defaultModel()).toMatchObject(NATIVE)
})
