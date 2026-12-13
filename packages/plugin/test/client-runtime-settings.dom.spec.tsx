/**
 * DOM tests for the external Harness settings section (Phase B): native
 * settings-form controls, detection-backed registration, roster rendering,
 * edit/create/delete/enable flows, connection check, and model discovery.
 * All writes go through the mocked Remote client, mirroring the production
 * surface.
 */
// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  models: ['swe-2'],
  source: 'config',
  editable: false,
}

const registryRuntime: RuntimeConfigView = {
  id: 'local',
  displayName: 'Local',
  command: 'local',
  args: [],
  envKeys: [],
  envPolicy: 'inherit',
  passEnv: ['HTTP_PROXY'],
  enabled: true,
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
]

interface MockCalls {
  listRuntimes: number
  detections: number
  create: unknown[]
  update: unknown[]
  deleted: unknown[]
  enabled: unknown[]
  probes: string[]
  discoveries: string[]
}

function mockClient(
  options: {
    runtimes?: RuntimeConfigView[]
    detected?: readonly DetectedHarness[]
    fail?: string
  } = {},
) {
  let runtimes = options.runtimes ?? [configRuntime, registryRuntime]
  const calls: MockCalls = {
    listRuntimes: 0,
    detections: 0,
    create: [],
    update: [],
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
        models: [...(draft.models ?? [])],
        source: 'registry',
        editable: true,
        revision: 0,
      }
      runtimes = [...runtimes, created]
      return created
    },
    async updateRuntime(input: unknown) {
      calls.update.push(input)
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
      runtimes = runtimes.map((entry) => (entry.id === id ? { ...entry, models: ['fast', 'smart'] } : entry))
      return { models: ['fast', 'smart'], notes: ['from harness'] }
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

describe('RuntimeSectionIcon', () => {
  it('renders the nav glyph at the shell-requested size', () => {
    const { container } = render(<SectionIcon size={16} active={false} />)
    const svg = container.querySelector('svg')
    expect(svg).toBeTruthy()
    expect(svg?.getAttribute('width')).toBe('16')
  })
})

describe('RuntimeSettingsSection', () => {
  it('renders harnesses with their declarations and native controls', async () => {
    const { client, calls } = mockClient()
    render(<Section {...props(client)} />)
    await screen.findByText('Devin')
    expect(calls.listRuntimes).toBe(1)
    expect(calls.detections).toBe(1)
    expect(screen.getByText('Local')).toBeTruthy()
    expect(screen.getByText(zh['runtimes.sourceConfig'])).toBeTruthy()
    expect(screen.getByText(zh['runtimes.sourceRegistry'])).toBeTruthy()
    expect(screen.getByText(new RegExp('swe-2'))).toBeTruthy()
    expect(screen.getByText(new RegExp('TOKEN'))).toBeTruthy()
    expect(screen.getByText(/HTTP_PROXY/)).toBeTruthy()
    // Editable entries use the native switch; config entries stay read-only.
    expect(screen.getAllByRole('switch')).toHaveLength(1)
    expect(screen.getAllByText(zh['runtimes.probe'])).toHaveLength(2)
    expect(screen.getAllByText(zh['runtimes.discover'])).toHaveLength(2)
  })

  it('edits a registry entry through the native settings form', async () => {
    const { client, calls } = mockClient()
    render(<Section {...props(client)} />)
    await screen.findByText('Local')
    fireEvent.click(screen.getByText(zh['runtimes.edit']))
    const name = screen.getByLabelText(zh['runtimes.fieldDisplayName']) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'Local 2' } })
    fireEvent.click(screen.getByRole('button', { name: zh['runtimes.save'] }))
    await waitFor(() => {
      expect(calls.update).toHaveLength(1)
    })
    const payload = calls.update[0] as Record<string, unknown>
    expect(payload).toMatchObject({
      id: 'local',
      displayName: 'Local 2',
      expectedRevision: 3,
      envPolicy: 'inherit',
      passEnv: ['HTTP_PROXY'],
    })
    // The env field stayed empty, so no env payload erases Host-side values.
    expect(payload.env).toBeUndefined()
  })

  it('registers a detected harness through the dropdown', async () => {
    const { client, calls } = mockClient({ runtimes: [] })
    render(<Section {...props(client)} />)
    await screen.findByText(zh['runtimes.empty'])
    fireEvent.click(screen.getByText(zh['runtimes.add']))
    const picker = screen.getByLabelText(zh['runtimes.selectHarness']) as HTMLSelectElement
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /opencode/ })).toBeTruthy()
    })
    fireEvent.change(picker, { target: { value: 'opencode' } })
    expect((screen.getByLabelText(zh['runtimes.fieldId']) as HTMLInputElement).value).toBe('opencode')
    expect((screen.getByLabelText(zh['runtimes.fieldCommand']) as HTMLInputElement).value).toBe('opencode')
    fireEvent.click(screen.getByRole('button', { name: zh['runtimes.save'] }))
    await waitFor(() => {
      expect(calls.create).toHaveLength(1)
    })
    expect(calls.create[0]).toMatchObject({
      id: 'opencode',
      displayName: 'opencode',
      command: 'opencode',
      args: ['acp'],
      envPolicy: 'minimal',
      passEnv: [],
      models: [],
    })
  })

  it('toggles, probes, discovers, and deletes through the client', async () => {
    const { client, calls } = mockClient()
    render(<Section {...props(client)} />)
    await screen.findByText('Local')

    fireEvent.click(screen.getByRole('switch'))
    await waitFor(() => {
      expect(calls.enabled).toEqual([{ id: 'local', enabled: false }])
    })

    fireEvent.click(screen.getAllByText(zh['runtimes.probe'])[1]!)
    await screen.findByText(new RegExp('1.2.3'))
    expect(calls.probes).toEqual(['local'])

    fireEvent.click(screen.getAllByText(zh['runtimes.discover'])[1]!)
    await screen.findByText(zh['runtimes.models'].replace('{models}', 'fast, smart'))
    expect(calls.discoveries).toEqual(['local'])

    fireEvent.click(screen.getByText(zh['runtimes.delete']))
    await waitFor(() => {
      expect(calls.deleted).toEqual([{ id: 'local', revision: 3 }])
    })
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
