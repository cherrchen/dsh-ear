/**
 * DOM tests for the external Harness settings section: the native Models-page
 * layout (simplified rows, inset editor card, folded advanced settings),
 * detection-backed registration with preset defaults, connection check, model
 * discovery, and the create/edit/delete/enable flows. All writes go through
 * the mocked Remote client, mirroring the production surface.
 */
// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { RuntimeSectionIcon, RuntimeSettingsSection } from '../src/client/runtime-settings.tsx'
import type { ExternalAgentRuntimeClient } from '../src/client/rpc.ts'
import { zh } from '../src/client/locales.ts'
import type { DetectedHarness, RuntimeConfigView } from '../src/client/wire.ts'

afterEach(cleanup)

const t = (key: string, vars?: Record<string, unknown>): string => {
  let text = zh[key as keyof typeof zh] ?? key
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

const configRuntime: RuntimeConfigView = {
  id: 'devin',
  displayName: 'Devin',
  command: 'devin',
  args: ['acp'],
  envKeys: ['TOKEN'],
  envPolicy: 'minimal',
  passEnv: [],
  enabled: true,
  nativeSubagents: false,
  models: ['swe-2'],
  source: 'config',
  editable: false,
}

const registryRuntime: RuntimeConfigView = {
  id: 'local',
  displayName: 'Local',
  command: 'local',
  args: [],
  envKeys: ['LOCAL_TOKEN'],
  envPolicy: 'inherit',
  passEnv: ['HTTP_PROXY'],
  enabled: true,
  nativeSubagents: false,
  models: ['m1', 'm2'],
  source: 'registry',
  editable: true,
  revision: 3,
}

const detected: readonly DetectedHarness[] = [
  {
    id: 'devin',
    displayName: 'Devin',
    command: 'devin',
    args: ['acp'],
    path: '/opt/bin/devin',
    registered: true,
  },
  {
    id: 'opencode',
    displayName: 'opencode',
    command: 'opencode',
    args: ['acp'],
    path: '/opt/bin/opencode',
    registered: false,
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    command: 'gemini',
    args: ['--experimental-acp'],
    path: '/opt/bin/gemini',
    registered: false,
    flavor: 'gemini',
    envKeys: ['GEMINI_API_KEY'],
  },
]

interface MockCalls {
  listRuntimes: number
  detections: number
  create: unknown[]
  update: unknown[]
  drafts: unknown[]
  deleted: unknown[]
  enabled: unknown[]
  probes: string[]
  discoveries: string[]
}

function mockClient(
  options: {
    runtimes?: RuntimeConfigView[]
    detected?: readonly DetectedHarness[]
    fail?: 'list' | 'detect' | 'discover' | 'update'
  } = {},
) {
  let runtimes = options.runtimes ?? [configRuntime, registryRuntime]
  const calls: MockCalls = {
    listRuntimes: 0,
    detections: 0,
    create: [],
    update: [],
    drafts: [],
    deleted: [],
    enabled: [],
    probes: [],
    discoveries: [],
  }
  const client = {
    async listRuntimes() {
      calls.listRuntimes += 1
      if (options.fail === 'list') throw new Error('list down')
      return runtimes
    },
    async detectKnownHarnesses() {
      calls.detections += 1
      if (options.fail === 'detect') throw new Error('detect down')
      return options.detected ?? detected
    },
    async createRuntime(input: unknown) {
      calls.create.push(input)
      const draft = input as {
        id: string
        displayName: string
        command: string
        args?: readonly string[]
        env?: Readonly<Record<string, string>>
        envPolicy?: 'inherit' | 'minimal'
        passEnv?: readonly string[]
        models?: readonly string[]
        enabled?: boolean
        flavor?: string
        reasoning?: { efforts: readonly { id: string; name: string }[]; defaultEffort?: string }
      }
      const created: RuntimeConfigView = {
        id: draft.id,
        displayName: draft.displayName,
        command: draft.command,
        args: [...(draft.args ?? [])],
        envKeys: Object.keys(draft.env ?? {}),
        envPolicy: draft.envPolicy ?? 'minimal',
        passEnv: [...(draft.passEnv ?? [])],
        enabled: draft.enabled ?? true,
        nativeSubagents: (draft as { nativeSubagents?: boolean }).nativeSubagents ?? false,
        models: [...(draft.models ?? [])],
        source: 'registry',
        editable: true,
        revision: 0,
        ...(draft.flavor === undefined ? {} : { flavor: draft.flavor }),
        ...(draft.reasoning === undefined ? {} : { reasoning: draft.reasoning }),
      }
      runtimes = [...runtimes, created]
      return created
    },
    async updateRuntime(input: unknown) {
      calls.update.push(input)
      if (options.fail === 'update') throw new Error('update down')
      return registryRuntime
    },
    async deleteRuntime(id: string, revision?: number) {
      calls.deleted.push({ id, revision })
      runtimes = runtimes.filter((entry) => entry.id !== id)
    },
    async setRuntimeEnabled(id: string, enabled: boolean) {
      calls.enabled.push({ id, enabled })
      return { ...registryRuntime, enabled }
    },
    async probeRuntime(id: string) {
      calls.probes.push(id)
      return {
        definitionId: id,
        reachable: true,
        auth: 'authenticated',
        agentInfo: { name: 'devin', version: '1.2.3' },
        problems: [],
      }
    },
    async discoverRuntimeModels(id: string) {
      calls.discoveries.push(id)
      if (options.fail === 'discover') throw new Error('probe down')
      return {
        models: ['fast', 'smart'],
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'high',
        },
        notes: ['from harness'],
      }
    },
    async discoverDraftModels(launch: unknown) {
      calls.drafts.push(launch)
      return { models: ['draft-model'], notes: [] }
    },
  } as unknown as ExternalAgentRuntimeClient
  return { client, calls }
}

const Section = RuntimeSettingsSection as unknown as (props: Record<string, unknown>) => ReactElement
const SectionIcon = RuntimeSectionIcon as unknown as (props: Record<string, unknown>) => ReactElement

function props(client: ExternalAgentRuntimeClient): Record<string, unknown> {
  return {
    client,
    workspace: {},
    sessions: {},
    close: () => {},
    t,
  }
}

/** The open editor card. */
function editor(): HTMLElement {
  const element = document.querySelector('[data-runtime-editor]')
  if (!(element instanceof HTMLElement)) throw new Error('editor is not open')
  return element
}

/** Expand the folded advanced settings inside the open editor. */
function expandAdvanced(): void {
  fireEvent.click(within(editor()).getByRole('button', { name: zh['runtimes.advanced'] }))
}

/** The row card that hosts the given runtime name. */
function rowOf(name: string): HTMLElement {
  const element = screen.getByText(name).closest('[data-runtime-row]')
  if (!(element instanceof HTMLElement)) throw new Error(`no row for ${name}`)
  return element
}

describe('RuntimeSectionIcon', () => {
  it('renders the nav glyph at the shell-requested size', () => {
    const { container } = render(<SectionIcon size={16} active={false} />)
    const svg = container.querySelector('svg')
    expect(svg).toBeTruthy()
    expect(svg?.getAttribute('width')).toBe('16')
  })
})

describe('RuntimeSettingsSection', () => {
  it('renders simplified rows: name, enable switch, edit and delete only', async () => {
    const { client, calls } = mockClient()
    render(<Section {...props(client)} />)
    await screen.findByText('Devin')
    expect(calls.listRuntimes).toBe(1)
    expect(calls.detections).toBe(1)
    expect(screen.getByText('Local')).toBeTruthy()

    // Header actions are the compact native buttons with their DSH glyphs.
    const refresh = screen.getByRole('button', { name: zh['runtimes.detect'] })
    expect(refresh.getAttribute('data-stub')).toBe('Button')
    expect(refresh.getAttribute('data-size')).toBe('sm')
    expect(refresh.querySelector('svg[data-icon="refresh"]')).toBeTruthy()
    const add = screen.getByRole('button', { name: zh['runtimes.add'] })
    expect(add.getAttribute('data-stub')).toBe('Button')
    expect(add.getAttribute('data-size')).toBe('sm')
    expect(add.getAttribute('data-variant')).toBe('primary')
    expect(add.querySelector('svg[data-icon="plus"]')).toBeTruthy()

    // A config-owned runtime is read-only: source marker and a locked switch,
    // no edit/delete actions.
    const configRow = rowOf('Devin')
    expect(within(configRow).getByText(zh['runtimes.sourceConfig'])).toBeTruthy()
    expect(within(configRow).queryByText(zh['runtimes.edit'])).toBeNull()
    expect(within(configRow).queryByText(zh['runtimes.delete'])).toBeNull()
    expect(within(configRow).getByRole('switch')).toHaveProperty('disabled', true)

    // A registry runtime has its switch plus exactly the two row actions; the
    // old launch/models/environment detail lines and GUI-source tag are gone.
    const registryRow = rowOf('Local')
    const enableSwitch = within(registryRow).getByRole('switch')
    expect(enableSwitch).toHaveProperty('disabled', false)
    expect(enableSwitch.className).toContain('runtimeEnableSwitch')
    expect(within(registryRow).getByText(zh['runtimes.edit'])).toBeTruthy()
    expect(within(registryRow).getByText(zh['runtimes.delete'])).toBeTruthy()
    expect(within(registryRow).queryAllByRole('button')).toHaveLength(2)
    expect(within(registryRow).queryByText('界面注册')).toBeNull()
    expect(screen.queryByText(/启动命令/)).toBeNull()
    expect(screen.queryByText(/虚拟模型/)).toBeNull()
    expect(screen.queryByText(zh['runtimes.probe'])).toBeNull()
    expect(screen.queryByText(zh['runtimes.discover'])).toBeNull()
  })

  it('opens an inline editor card with folded advanced settings', async () => {
    const { client } = mockClient()
    render(<Section {...props(client)} />)
    await screen.findByText('Local')
    fireEvent.click(screen.getByText(zh['runtimes.edit']))

    const card = editor()
    // Title row: display name plus the runtime id.
    expect(within(card).getByText('Local')).toBeTruthy()
    expect(within(card).getByText('local')).toBeTruthy()

    // Environment settings start folded: the policy select is not mounted yet.
    const toggle = within(card).getByRole('button', { name: zh['runtimes.advanced'] })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(within(card).queryByLabelText(zh['runtimes.fieldEnvPolicy'])).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const policy = within(card).getByLabelText(zh['runtimes.fieldEnvPolicy'])
    expect(policy.tagName).toBe('SELECT')
    expect((policy as HTMLSelectElement).value).toBe('inherit')

    // The id is read-only while editing a saved entry.
    expect((within(card).getByLabelText(zh['runtimes.fieldId']) as HTMLInputElement).readOnly).toBe(true)

    // A persisted environment variable is write-only, with the saved-value hint.
    const field = within(card).getByLabelText('LOCAL_TOKEN') as HTMLInputElement
    expect(field.type).toBe('password')
    expect(field.value).toBe('')
    expect(within(card).getByText(zh['runtimes.useSavedValue'])).toBeTruthy()
    expect(within(card).getByText(zh['runtimes.envSavedNotice'])).toBeTruthy()
  })

  it('fills the launch fields from a detected harness preset', async () => {
    const { client } = mockClient({ runtimes: [] })
    render(<Section {...props(client)} />)
    await screen.findByText(zh['runtimes.empty'])
    fireEvent.click(screen.getByText(zh['runtimes.add']))
    expandAdvanced()

    const picker = screen.getByLabelText(zh['runtimes.selectHarness']) as HTMLSelectElement
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Gemini CLI/ })).toBeTruthy()
    })
    fireEvent.change(picker, { target: { value: 'gemini' } })

    expect((screen.getByLabelText(zh['runtimes.fieldId']) as HTMLInputElement).value).toBe('gemini')
    expect((screen.getByLabelText(zh['runtimes.fieldDisplayName']) as HTMLInputElement).value).toBe(
      'Gemini CLI',
    )
    expect((screen.getByLabelText(zh['runtimes.fieldCommand']) as HTMLInputElement).value).toBe('gemini')
    expect((screen.getByLabelText(zh['runtimes.fieldArgs']) as HTMLInputElement).value).toBe(
      '--experimental-acp',
    )
    expect((screen.getByLabelText(zh['runtimes.fieldFlavor']) as HTMLInputElement).value).toBe('gemini')
    // A draft's id stays editable, and a connection check needs a saved entry.
    expect((screen.getByLabelText(zh['runtimes.fieldId']) as HTMLInputElement).readOnly).toBe(false)
    expect(screen.queryByText(zh['runtimes.probe'])).toBeNull()
    // The preset's environment variable gets one write-only field.
    const env = screen.getByLabelText('GEMINI_API_KEY') as HTMLInputElement
    expect(env.type).toBe('password')
  })

  it('fetches models for an unsaved draft and submits them with the create', async () => {
    const { client, calls } = mockClient({ runtimes: [] })
    render(<Section {...props(client)} />)
    await screen.findByText(zh['runtimes.empty'])
    fireEvent.click(screen.getByText(zh['runtimes.add']))

    const picker = screen.getByLabelText(zh['runtimes.selectHarness']) as HTMLSelectElement
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Gemini CLI/ })).toBeTruthy()
    })
    fireEvent.change(picker, { target: { value: 'gemini' } })
    fireEvent.change(screen.getByLabelText('GEMINI_API_KEY'), { target: { value: 'secret' } })

    fireEvent.click(screen.getByText(zh['runtimes.discover']))
    await screen.findByText('draft-model')
    expect(calls.drafts[0]).toMatchObject({
      command: 'gemini',
      args: ['--experimental-acp'],
      flavor: 'gemini',
      env: { GEMINI_API_KEY: 'secret' },
      envPolicy: 'minimal',
      passEnv: [],
    })
    expect(screen.getByText(zh['runtimes.reasoningNone'])).toBeTruthy()

    fireEvent.click(screen.getByText(zh['runtimes.save']))
    await waitFor(() => {
      expect(calls.create).toHaveLength(1)
    })
    expect(calls.create[0]).toMatchObject({
      id: 'gemini',
      displayName: 'Gemini CLI',
      command: 'gemini',
      args: ['--experimental-acp'],
      flavor: 'gemini',
      env: { GEMINI_API_KEY: 'secret' },
      models: ['draft-model'],
    })
    expect((calls.create[0] as Record<string, unknown>).reasoning).toBeUndefined()
  })

  it('fetches models for a saved entry and submits them with the edit', async () => {
    const { client, calls } = mockClient()
    render(<Section {...props(client)} />)
    await screen.findByText('Local')
    fireEvent.click(screen.getByText(zh['runtimes.edit']))

    fireEvent.click(screen.getByText(zh['runtimes.discover']))
    await screen.findByText('fast')
    expect(calls.discoveries).toEqual(['local'])
    expect(screen.getByText(t('runtimes.reasoningLevels', { levels: 'Low/High' }))).toBeTruthy()

    expandAdvanced()
    fireEvent.change(screen.getByLabelText(zh['runtimes.fieldDisplayName']), {
      target: { value: 'Local 2' },
    })
    fireEvent.click(screen.getByText(zh['runtimes.save']))
    await waitFor(() => {
      expect(calls.update).toHaveLength(1)
    })
    expect(calls.update[0]).toMatchObject({
      id: 'local',
      displayName: 'Local 2',
      expectedRevision: 3,
      envPolicy: 'inherit',
      passEnv: ['HTTP_PROXY'],
      models: ['fast', 'smart'],
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
        ],
        defaultEffort: 'high',
      },
    })
    // The env field stayed empty, so no env payload erases Host-side values.
    expect((calls.update[0] as Record<string, unknown>).env).toBeUndefined()
  })

  it('probes a saved entry inside the advanced settings', async () => {
    const { client, calls } = mockClient()
    render(<Section {...props(client)} />)
    await screen.findByText('Local')
    fireEvent.click(screen.getByText(zh['runtimes.edit']))
    expandAdvanced()
    fireEvent.click(screen.getByText(zh['runtimes.probe']))
    await screen.findByText(/1.2.3/)
    expect(calls.probes).toEqual(['local'])
  })

  it('toggles and deletes a registry entry through the client', async () => {
    const { client, calls } = mockClient()
    render(<Section {...props(client)} />)
    await screen.findByText('Local')

    fireEvent.click(
      screen.getByRole('switch', { name: zh['runtimes.toggleEnabled'].replace('{name}', 'Local') }),
    )
    await waitFor(() => {
      expect(calls.enabled).toEqual([{ id: 'local', enabled: false }])
    })

    fireEvent.click(screen.getByText(zh['runtimes.delete']))
    await waitFor(() => {
      expect(calls.deleted).toEqual([{ id: 'local', revision: 3 }])
    })
  })

  it('cancels an edit without writing', async () => {
    const { client, calls } = mockClient()
    render(<Section {...props(client)} />)
    await screen.findByText('Local')
    fireEvent.click(screen.getByText(zh['runtimes.edit']))
    expandAdvanced()
    fireEvent.change(screen.getByLabelText(zh['runtimes.fieldDisplayName']), { target: { value: 'Changed' } })
    fireEvent.click(screen.getByText(zh['runtimes.cancel']))
    expect(document.querySelector('[data-runtime-editor]')).toBeNull()
    expect(calls.update).toHaveLength(0)
    expect(screen.getByText('Local')).toBeTruthy()
  })

  it('reports a failed model discovery inside the editor', async () => {
    const { client } = mockClient({ fail: 'discover' })
    render(<Section {...props(client)} />)
    await screen.findByText('Local')
    fireEvent.click(screen.getByText(zh['runtimes.edit']))
    fireEvent.click(screen.getByText(zh['runtimes.discover']))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('probe down')
    })
    // The editor stays open so the draft is not lost.
    expect(document.querySelector('[data-runtime-editor]')).not.toBeNull()
  })

  it('keeps the editor open and reports a failed save inside the card', async () => {
    const { client, calls } = mockClient({ fail: 'update' })
    render(<Section {...props(client)} />)
    await screen.findByText('Local')
    fireEvent.click(screen.getByText(zh['runtimes.edit']))
    expandAdvanced()
    fireEvent.change(screen.getByLabelText(zh['runtimes.fieldDisplayName']), {
      target: { value: 'Local 2' },
    })
    fireEvent.click(screen.getByText(zh['runtimes.save']))
    await waitFor(() => {
      expect(calls.update).toHaveLength(1)
    })
    await waitFor(() => {
      expect(within(editor()).getByRole('alert').textContent).toContain('update down')
    })
    expect(document.querySelector('[data-runtime-editor]')).not.toBeNull()
  })

  it('surfaces list failures and falls back to manual registration', async () => {
    const failing = mockClient({ fail: 'list' })
    render(<Section {...props(failing.client)} />)
    await screen.findByRole('alert')
    expect(screen.getByRole('alert').textContent).toContain('list down')
  })

  it('reports a failed automatic detection but keeps manual registration', async () => {
    const failing = mockClient({ fail: 'detect' })
    render(<Section {...props(failing.client)} />)
    await screen.findByText(zh['runtimes.detectFailed'])
    fireEvent.click(screen.getByText(zh['runtimes.add']))
    // The hint appears both under the header and inside the editor.
    expect(screen.getAllByText(zh['runtimes.detectFailed']).length).toBeGreaterThan(1)
  })
})

describe('native-subagent delegation field (ADR-0015)', () => {
  it('the advanced switch rides along with create and edit saves', async () => {
    const { client, calls } = mockClient({ runtimes: [] })
    render(<Section {...props(client)} />)
    await screen.findByText(zh['runtimes.empty'])
    fireEvent.click(screen.getByText(zh['runtimes.add']))
    expandAdvanced()

    // A create defaults to opted out.
    const checkbox = screen.getByRole('switch', { name: zh['runtimes.fieldNativeSubagents'] })
    expect(screen.getByText(zh['config.externalSubagents'])).toBeDefined()
    expect(checkbox.getAttribute('aria-checked')).toBe('true')
    fireEvent.change(screen.getByLabelText(zh['runtimes.fieldId']), { target: { value: 'delegator' } })
    fireEvent.change(screen.getByLabelText(zh['runtimes.fieldDisplayName']), {
      target: { value: 'Delegator' },
    })
    fireEvent.change(screen.getByLabelText(zh['runtimes.fieldCommand']), { target: { value: 'delegator' } })
    fireEvent.click(checkbox)
    fireEvent.click(screen.getByText(zh['runtimes.save']))
    await waitFor(() => {
      expect(calls.create).toHaveLength(1)
    })
    expect((calls.create[0] as Record<string, unknown>).nativeSubagents).toBe(true)
  })

  it('the editor reflects the saved flag and an edit patch carries the flip', async () => {
    const delegating = { ...registryRuntime, nativeSubagents: true }
    const { client, calls } = mockClient({ runtimes: [delegating] })
    render(<Section {...props(client)} />)
    await screen.findByText('Local')
    fireEvent.click(screen.getByText(zh['runtimes.edit']))
    expandAdvanced()
    const checkbox = screen.getByRole('switch', { name: zh['runtimes.fieldNativeSubagents'] })
    expect(checkbox.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(checkbox)
    fireEvent.click(screen.getByText(zh['runtimes.save']))
    await waitFor(() => {
      expect(calls.update).toHaveLength(1)
    })
    expect((calls.update[0] as Record<string, unknown>).nativeSubagents).toBe(false)
  })
})
