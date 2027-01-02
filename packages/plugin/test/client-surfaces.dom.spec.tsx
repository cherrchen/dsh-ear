/**
 * DOM interaction tests for the slot surfaces (`src/client/surfaces.tsx`)
 * under jsdom + @testing-library/react — the paths server-render cannot
 * reach: the config modal and composer mode apply flows, failure reporting,
 * and the promotion/handoff redirects (a native Session whose projection carries the external
 * session id navigates there and archives itself).
 */
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import {
  NativeSubagentsOption,
  NativeSubagentsPane,
  ExternalModeSelect,
  ExternalRuntimeDock,
  ExternalSessionBadge,
  HarnessChildBadge,
} from '../src/client/surfaces.tsx'
import type {
  NativeSubagentsOptionProps,
  NativeSubagentsPaneProps,
  ExternalModeSelectProps,
  ExternalRuntimeDockProps,
  ExternalSessionBadgeProps,
} from '../src/client/surfaces.tsx'
import type { ExternalAgentRuntimeClient } from '../src/client/rpc.ts'
import { zh } from '../src/client/locales.ts'
import type { ConfigOption, ExternalAgentRuntimeProjection } from '../src/client/wire.ts'

afterEach(() => {
  cleanup()
  composerState = { phase: 'plain', draft: 'unsent', attachmentIds: [], occurrences: [] }
  usingImpl = async (_id, _options, run) => run({ ready: Promise.resolve(binding) })
  initialize.mockClear().mockReturnValue('applied')
  notify.mockClear()
  vi.mocked(sessions.using).mockClear()
})

const sid = (value: string): SessionId => value as SessionId

const t = (key: string, vars?: Record<string, unknown>): string => {
  let text = zh[key as keyof typeof zh] ?? key
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

const modelOption: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  currentValue: 'm1',
  values: [
    { value: 'm1', name: 'Model One' },
    { value: 'm2', name: 'Model Two' },
  ],
}

const modeOption: ConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  currentValue: 'agent',
  values: [
    { value: 'agent', name: 'Agent' },
    { value: 'plan', name: 'Plan' },
  ],
}

const legacyModeOption: ConfigOption = {
  id: 'acp.mode',
  name: 'Mode',
  category: 'mode',
  currentValue: 'legacy',
  values: [{ value: 'legacy', name: 'Legacy mode' }],
}

const externalProjection = (
  over: Partial<ExternalAgentRuntimeProjection> = {},
): ExternalAgentRuntimeProjection =>
  ({
    isExternal: true,
    agentDefinitionId: 'def-1',
    runtimeState: 'running',
    configOptions: [modelOption],
    commands: [],
    pendingPermissions: [],
    pendingApprovals: [],
    ...over,
  }) as ExternalAgentRuntimeProjection

const initialize = vi.fn(() => 'applied')
const notify = vi.fn()
let composerState = {
  phase: 'plain',
  draft: 'unsent',
  attachmentIds: [] as string[],
  occurrences: [] as string[],
}
const sessionInput = {
  state: { getSnapshot: () => composerState },
  notify,
}
const conversation = {
  input: {
    for: () => sessionInput,
    requestDraftInitialization: initialize,
  },
}
const binding = {
  session: { getSnapshot: () => ({ openState: 'open' }) },
  ctx: {},
}
let usingImpl: (id: string, options: unknown, run: (ref: unknown) => unknown) => unknown = async (
  _id,
  _options,
  run,
) => run({ ready: Promise.resolve(binding) })
const sessions = {
  binding: () => binding,
  using: vi.fn((id: string, options: unknown, run: (ref: unknown) => unknown) => usingImpl(id, options, run)),
} as unknown as ISessions

const workspace = {
  openSession: vi.fn(),
  archiveSession: vi.fn(async () => {}),
} as unknown as UiWorkspace

interface ClientMock {
  readonly client: ExternalAgentRuntimeClient
  readonly calls: {
    setConfigOption: { sessionId: string; optionId: string; value: string }[]
    setNativeSubagents: { sessionId: string; enabled: boolean }[]
  }
  readonly fail: { setConfig?: Error; listRuntimes?: Error; setNativeSubagents?: Error }
}

function clientMock(fail: ClientMock['fail'] = {}): ClientMock {
  const calls: ClientMock['calls'] = { setConfigOption: [], setNativeSubagents: [] }
  const client = {
    acknowledgePromotion: vi.fn(async () => {}),
    setConfigOption: vi.fn(async (sessionId: string, optionId: string, value: string) => {
      calls.setConfigOption.push({ sessionId, optionId, value })
      if (fail.setConfig !== undefined) throw fail.setConfig
      return [modelOption]
    }),
    setNativeSubagents: vi.fn(async (sessionId: string, enabled: boolean) => {
      calls.setNativeSubagents.push({ sessionId, enabled })
      if (fail.setNativeSubagents !== undefined) throw fail.setNativeSubagents
      return { enabled, exposure: enabled ? 'pending' : 'detached' }
    }),
    listRuntimes: vi.fn(async () => {
      if (fail.listRuntimes !== undefined) throw fail.listRuntimes
      return [
        {
          id: 'def-1',
          displayName: 'Devin',
          command: 'devin',
          args: ['acp'],
          envKeys: [],
          envPolicy: 'minimal',
          passEnv: [],
          enabled: true,
          models: ['m1'],
          source: 'config',
          editable: false,
        },
      ]
    }),
  } as unknown as ExternalAgentRuntimeClient
  return { client, calls, fail }
}

function projectionProp(projection: unknown) {
  return (_key: string, selector?: (value: unknown) => unknown) =>
    selector === undefined ? projection : selector(projection)
}

describe('ExternalSessionBadge config modal', () => {
  function badgeProps(over: Record<string, unknown> = {}) {
    const mock = clientMock()
    return {
      props: {
        sessionId: sid('s-1'),
        client: mock.client,
        workspace: undefined,
        sessions,
        useProjection: projectionProp(externalProjection()),
        t,
        ...over,
      } as unknown as ExternalSessionBadgeProps,
      calls: mock.calls,
    }
  }

  it('opens the modal and applies a config change through the client', async () => {
    const { props, calls } = badgeProps()
    render(<ExternalSessionBadge {...props} />)

    fireEvent.click(screen.getByRole('button', { name: zh['header.openConfig'] }))
    const trigger = await screen.findByRole('button', { name: 'Model Model One' })
    expect(trigger.getAttribute('data-stub')).toBe('Button')
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Model Two' }))
    await waitFor(() => {
      expect(calls.setConfigOption).toEqual([{ sessionId: 's-1', optionId: 'model', value: 'm2' }])
    })
  })

  it('labels the badge with the harness display name and falls back to the id', async () => {
    const { props } = badgeProps()
    const { container } = render(<ExternalSessionBadge {...props} />)
    await waitFor(() => {
      expect(container.querySelector('[data-external-agent-name]')?.textContent).toBe('Devin')
    })

    const failing = clientMock({ listRuntimes: new Error('registry down') })
    const fallback = badgeProps({ client: failing.client })
    const second = render(<ExternalSessionBadge {...fallback.props} />)
    await waitFor(() => {
      expect(second.container.querySelector('[data-external-agent-name]')?.textContent).toBe('def-1')
    })
  })

  it('surfaces apply failures inside the modal', async () => {
    const mock = clientMock({ setConfig: new Error('harness refused') })
    const { props } = badgeProps({ client: mock.client })
    render(<ExternalSessionBadge {...props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['header.openConfig'] }))
    fireEvent.click(await screen.findByRole('button', { name: 'Model Model One' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Model Two' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('alert').textContent).toContain('harness refused')
  })

  it('the delegation switch row is reachable even when the harness reports no options', async () => {
    const { props } = badgeProps({
      useProjection: projectionProp(externalProjection({ configOptions: [] })),
    })
    render(<ExternalSessionBadge {...props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['header.openConfig'] }))
    expect(await screen.findByText(zh['config.empty'])).toBeDefined()
    expect(screen.getByText(zh['config.nativeSubagents'])).toBeDefined()
  })

  it('toggling the switch enables delegation through the client', async () => {
    const mock = clientMock()
    const { props } = badgeProps({
      client: mock.client,
      useProjection: projectionProp(externalProjection({ nativeSubagents: { enabled: false } })),
    })
    render(<ExternalSessionBadge {...props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['header.openConfig'] }))
    const toggle = await screen.findByLabelText(zh['config.nativeSubagents'])
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(mock.calls.setNativeSubagents).toEqual([{ sessionId: 's-1', enabled: true }])
    })
  })

  it('an enabled projection toggles delegation off', async () => {
    const mock = clientMock()
    const { props } = badgeProps({
      client: mock.client,
      useProjection: projectionProp(externalProjection({ nativeSubagents: { enabled: true } })),
    })
    render(<ExternalSessionBadge {...props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['header.openConfig'] }))
    fireEvent.click(await screen.findByLabelText(zh['config.nativeSubagents']))
    await waitFor(() => {
      expect(mock.calls.setNativeSubagents).toEqual([{ sessionId: 's-1', enabled: false }])
    })
  })

  it('a refusal surfaces as the modal error and does not flip the switch', async () => {
    const mock = clientMock({ setNativeSubagents: new Error('session is busy; wait for it to idle') })
    const { props } = badgeProps({
      client: mock.client,
      useProjection: projectionProp(externalProjection({ nativeSubagents: { enabled: false } })),
    })
    render(<ExternalSessionBadge {...props} />)
    fireEvent.click(screen.getByRole('button', { name: zh['header.openConfig'] }))
    const toggle = await screen.findByLabelText(zh['config.nativeSubagents'])
    fireEvent.click(toggle)
    await screen.findByRole('alert')
    expect(screen.getByRole('alert').textContent).toContain('session is busy')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
  })
})

it('shows the model menu switch only on external sessions and follows persisted access', async () => {
  const mock = clientMock()
  const openPane = vi.fn()
  const props = {
    openPane,
    sessionId: sid('s-1'),
    client: mock.client,
    t,
    locked: false,
    useProjection: projectionProp({ isExternal: false }),
    reportFailure: vi.fn(),
  } as unknown as NativeSubagentsOptionProps
  const { rerender } = render(<NativeSubagentsOption {...props} />)
  expect(screen.queryByRole('switch')).toBeNull()
  const external = (enabled: boolean) => projectionProp(externalProjection({ nativeSubagents: { enabled } }))
  rerender(<NativeSubagentsOption {...props} useProjection={external(false)} />)
  expect(screen.queryByRole('switch')).toBeNull()
  fireEvent.click(screen.getByText(zh['config.externalSubagents']))
  expect(openPane).toHaveBeenCalledWith({ key: 'external-native-subagents', title: zh['config.subagents'] })
  rerender(<NativeSubagentsOption {...props} useProjection={external(true)} />)
  expect(screen.getByText(zh['config.nativeSubagents'])).toBeDefined()
  const pane = props as unknown as NativeSubagentsPaneProps
  rerender(<NativeSubagentsPane {...pane} useProjection={external(false)} />)
  fireEvent.click(screen.getByRole('switch', { name: zh['config.nativeSubagents'] }))
  await waitFor(() => expect(mock.calls.setNativeSubagents).toEqual([{ sessionId: 's-1', enabled: true }]))
  rerender(<NativeSubagentsPane {...pane} useProjection={external(true)} locked />)
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true')
  expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(true)
})

describe('ExternalModeSelect interactions', () => {
  function modeProps(fail?: Error) {
    const mock = clientMock(fail === undefined ? {} : { setConfig: fail })
    return {
      props: {
        sessionId: sid('s-1'),
        client: mock.client,
        workspace: undefined,
        sessions,
        useProjection: projectionProp(externalProjection({ configOptions: [modeOption, legacyModeOption] })),
        t,
      } as unknown as ExternalModeSelectProps,
      calls: mock.calls,
    }
  }

  it('applies a harness mode through setConfigOption without touching model options', async () => {
    const { props, calls } = modeProps()
    render(<ExternalModeSelect {...props} />)

    fireEvent.click(screen.getByRole('button', { name: zh['mode.aria'].replace('{name}', 'Agent') }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Plan' }))
    await waitFor(() => {
      expect(calls.setConfigOption).toEqual([{ sessionId: 's-1', optionId: 'mode', value: 'plan' }])
    })
    expect(screen.queryByText('Legacy mode')).toBeNull()
  })

  it('does not re-apply the already selected value', async () => {
    const { props, calls } = modeProps()
    render(<ExternalModeSelect {...props} />)

    fireEvent.click(screen.getByRole('button', { name: zh['mode.aria'].replace('{name}', 'Agent') }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Agent' }))
    await waitFor(() => {
      expect(calls.setConfigOption).toEqual([])
    })
  })

  it('reports an apply failure on the trigger without opening the config modal', async () => {
    const { props } = modeProps(new Error('mode refused'))
    render(<ExternalModeSelect {...props} />)

    fireEvent.click(screen.getByRole('button', { name: zh['mode.aria'].replace('{name}', 'Agent') }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Plan' }))
    await waitFor(() => {
      const trigger = screen.getByRole('button', { name: zh['mode.aria'].replace('{name}', 'Agent') })
      expect(trigger.hasAttribute('data-error')).toBe(true)
      expect(trigger.getAttribute('title')).toContain('mode refused')
    })
  })
})

describe('ExternalRuntimeDock promotion redirect', () => {
  function dockProps(projection: unknown) {
    const mock = clientMock()
    return {
      props: {
        sessionId: sid('native-1'),
        client: mock.client,
        workspace,
        sessions,
        conversation,
        useProjection: projectionProp(projection),
        t,
      },
    }
  }

  it('opens the promoted external session and archives the blank native one', async () => {
    vi.mocked(workspace.openSession).mockClear()
    vi.mocked(workspace.archiveSession).mockClear()
    const { props } = dockProps({ isExternal: false, promotedSessionId: 'external-1' })
    const view = render(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false }).props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    view.rerender(<ExternalRuntimeDock {...(props as unknown as ExternalRuntimeDockProps)} />)
    await waitFor(() => {
      expect(workspace.openSession).toHaveBeenCalledWith('external-1')
    })
    expect(initialize).toHaveBeenCalledWith(binding, { prompt: 'unsent', whenDraftExists: 'keep' })
    // The acknowledgement is due only once the source view has actually left:
    // navigation alone settles nothing, and archiving follows the ack.
    expect(props.client.acknowledgePromotion).not.toHaveBeenCalled()
    expect(workspace.archiveSession).not.toHaveBeenCalled()
    view.unmount()
    await waitFor(() => {
      expect(props.client.acknowledgePromotion).toHaveBeenCalledWith('native-1', 'external-1')
    })
    await waitFor(() => {
      expect(workspace.archiveSession).toHaveBeenCalledWith('native-1')
    })
  })

  it('acknowledges without navigating when primed on an already-promoted source', async () => {
    vi.mocked(workspace.openSession).mockClear()
    const { props } = dockProps({ isExternal: false, promotedSessionId: 'external-1' })
    render(<ExternalRuntimeDock {...(props as unknown as ExternalRuntimeDockProps)} />)
    await waitFor(() => {
      expect(props.client.acknowledgePromotion).toHaveBeenCalledWith('native-1', 'external-1')
    })
    expect(workspace.openSession).not.toHaveBeenCalled()
  })

  it('neither drops nor sends the ack when a dependency re-runs the effect', async () => {
    vi.mocked(workspace.openSession).mockClear()
    const { props } = dockProps({ isExternal: false, promotedSessionId: 'external-1' })
    const view = render(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false }).props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    view.rerender(<ExternalRuntimeDock {...(props as unknown as ExternalRuntimeDockProps)} />)
    await waitFor(() => {
      expect(workspace.openSession).toHaveBeenCalledWith('external-1')
    })
    // A locale swap re-runs the redirect effect without the view leaving.
    const otherT = ((key: string) => `other:${key}`) as unknown as typeof t
    view.rerender(
      <ExternalRuntimeDock {...({ ...props, t: otherT } as unknown as ExternalRuntimeDockProps)} />,
    )
    expect(props.client.acknowledgePromotion).not.toHaveBeenCalled()
    view.unmount()
    await waitFor(() => {
      expect(props.client.acknowledgePromotion).toHaveBeenCalledWith('native-1', 'external-1')
    })
  })

  it('keeps the source session when its draft carries scoped data', async () => {
    vi.mocked(workspace.openSession).mockClear()
    vi.mocked(workspace.archiveSession).mockClear()
    composerState = { phase: 'plain', draft: 'unsent', attachmentIds: ['att-1'], occurrences: [] }
    const first = render(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false }).props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    first.rerender(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false, promotedSessionId: 'external-1' })
          .props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    await waitFor(() => {
      expect(workspace.openSession).toHaveBeenCalledWith('external-1')
    })
    // Scoped data stays in the source session; nothing is archived or transferred.
    expect(notify).toHaveBeenCalledWith('info', zh['redirect.draftKept'])
    expect(initialize).not.toHaveBeenCalled()
    expect(workspace.archiveSession).not.toHaveBeenCalled()
  })

  it('does not navigate or archive when the target binding fails to open', async () => {
    vi.mocked(workspace.openSession).mockClear()
    vi.mocked(workspace.archiveSession).mockClear()
    usingImpl = async (_id, _options, run) => run({ ready: Promise.reject(new Error('target gone')) })
    const first = render(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false }).props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    first.rerender(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false, promotedSessionId: 'external-1' })
          .props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith('error', zh['redirect.transferFailed'])
    })
    expect(workspace.openSession).not.toHaveBeenCalled()
    expect(workspace.archiveSession).not.toHaveBeenCalled()
  })

  it('aborts a pending redirect when the dock unmounts before the target opens', async () => {
    vi.mocked(workspace.openSession).mockClear()
    let resolveReady: ((value: unknown) => void) | undefined
    usingImpl = async (_id, options, run) =>
      run({ ready: new Promise((resolve) => (resolveReady = resolve)) })
    const first = render(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false }).props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    first.rerender(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false, promotedSessionId: 'external-1' })
          .props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    first.unmount()
    resolveReady?.(binding)
    await Promise.resolve()
    await Promise.resolve()
    expect(workspace.openSession).not.toHaveBeenCalled()
  })

  it('navigates but does not archive when the target keeps its own draft', async () => {
    vi.mocked(workspace.openSession).mockClear()
    vi.mocked(workspace.archiveSession).mockClear()
    initialize.mockReturnValue('preserved')
    const first = render(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false }).props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    first.rerender(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false, promotedSessionId: 'external-1' })
          .props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    await waitFor(() => {
      expect(workspace.openSession).toHaveBeenCalledWith('external-1')
    })
    expect(initialize).toHaveBeenCalledWith(binding, { prompt: 'unsent', whenDraftExists: 'keep' })
    expect(workspace.archiveSession).not.toHaveBeenCalled()
  })

  it('keeps one in-flight transfer when the projection object changes for the same target', async () => {
    let resolveReady: ((value: unknown) => void) | undefined
    usingImpl = async (_id, _options, run) =>
      run({ ready: new Promise((resolve) => (resolveReady = resolve)) })
    const first = render(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false }).props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    first.rerender(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false, promotedSessionId: 'external-1' })
          .props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    // A fresh projection object with the same target must not abort and retry.
    first.rerender(
      <ExternalRuntimeDock
        {...(dockProps({ isExternal: false, promotedSessionId: 'external-1', runtimeId: 'other' })
          .props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    expect(vi.mocked(sessions.using)).toHaveBeenCalledTimes(1)
    resolveReady?.(binding)
    await waitFor(() => {
      expect(workspace.openSession).toHaveBeenCalledWith('external-1')
    })
    expect(vi.mocked(sessions.using)).toHaveBeenCalledTimes(1)
  })

  it('does not navigate for native sessions without a promotion', async () => {
    vi.mocked(workspace.openSession).mockClear()
    const { props } = dockProps({ isExternal: false })
    render(<ExternalRuntimeDock {...(props as unknown as ExternalRuntimeDockProps)} />)
    expect(workspace.openSession).not.toHaveBeenCalled()
  })

  it('renders no composer dock chrome for a healthy external session', () => {
    const { props } = dockProps(externalProjection())
    const { container } = render(<ExternalRuntimeDock {...(props as unknown as ExternalRuntimeDockProps)} />)
    expect(container.innerHTML).toBe('')
  })
})

describe('ExternalRuntimeDock handoff redirect', () => {
  function dockProps(projection: unknown, noWorkspace = false) {
    const mock = clientMock()
    return {
      props: {
        sessionId: sid('external-1'),
        client: mock.client,
        workspace: noWorkspace ? undefined : workspace,
        sessions,
        conversation,
        useProjection: projectionProp(projection),
        t,
      },
    }
  }

  it('opens the session the external session handed off to without archiving it', async () => {
    vi.mocked(workspace.openSession).mockClear()
    vi.mocked(workspace.archiveSession).mockClear()
    const { props } = dockProps(externalProjection({ handoffSessionId: 'session-2' }))
    const view = render(<ExternalRuntimeDock {...(props as unknown as ExternalRuntimeDockProps)} />)
    expect(workspace.openSession).not.toHaveBeenCalled()
    const next = dockProps(externalProjection({ handoffSessionId: 'session-3' }))
    view.rerender(<ExternalRuntimeDock {...(next.props as unknown as ExternalRuntimeDockProps)} />)
    await waitFor(() => {
      expect(workspace.openSession).toHaveBeenCalledWith('session-3')
    })
    // The external session stays in history; nothing is archived.
    expect(workspace.archiveSession).not.toHaveBeenCalled()
  })

  it('carries the draft onto the handed-off session before navigating', async () => {
    vi.mocked(workspace.openSession).mockClear()
    const first = render(
      <ExternalRuntimeDock
        {...(dockProps(externalProjection()).props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    first.rerender(
      <ExternalRuntimeDock
        {...(dockProps(externalProjection({ handoffSessionId: 'session-2' }))
          .props as unknown as ExternalRuntimeDockProps)}
      />,
    )
    await waitFor(() => {
      expect(workspace.openSession).toHaveBeenCalledWith('session-2')
    })
    expect(initialize).toHaveBeenCalledWith(binding, { prompt: 'unsent', whenDraftExists: 'keep' })
    expect(workspace.archiveSession).not.toHaveBeenCalled()
  })

  it('shows a handoff failure in the external notice and does not navigate', () => {
    vi.mocked(workspace.openSession).mockClear()
    const { props } = dockProps(externalProjection({ handoffError: 'harness spawn failed' }))
    render(<ExternalRuntimeDock {...(props as unknown as ExternalRuntimeDockProps)} />)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('harness spawn failed')
    expect(alert.className).toContain('turnErrorRow')
    expect(alert.querySelector('[data-stub="StateDot"]')?.getAttribute('data-state')).toBe('error')
    expect(alert.hasAttribute('data-external-runtime-error')).toBe(true)
    // The failure is the secondary message, not an all-bold red title.
    expect(alert.querySelector('[class*="turnErrorTitle"]')).toBeNull()
    expect(alert.querySelector('[class*="turnErrorMessage"]')?.textContent).toContain('harness spawn failed')
    expect(workspace.openSession).not.toHaveBeenCalled()
  })

  it('ignores empty handoff ids and compositions without the workspace UI', () => {
    vi.mocked(workspace.openSession).mockClear()
    const empty = dockProps(externalProjection({ handoffSessionId: '' }))
    render(<ExternalRuntimeDock {...(empty.props as unknown as ExternalRuntimeDockProps)} />)
    expect(workspace.openSession).not.toHaveBeenCalled()

    const noWorkspace = dockProps(externalProjection({ handoffSessionId: 'session-2' }), true)
    render(<ExternalRuntimeDock {...(noWorkspace.props as unknown as ExternalRuntimeDockProps)} />)
    expect(workspace.openSession).not.toHaveBeenCalled()
  })
})

describe('HarnessChildBadge (ADR-0016)', () => {
  const childProjection = (
    over: Partial<NonNullable<ExternalAgentRuntimeProjection['harnessChild']>> = {},
  ): ExternalAgentRuntimeProjection =>
    ({
      isExternal: false,
      agentDefinitionId: 'def-1',
      runtimeState: 'running',
      configOptions: [],
      commands: [],
      pendingPermissions: [],
      pendingApprovals: [],
      harnessChild: {
        externalSessionId: 'ext-c1',
        agentDefinitionId: 'def-1',
        activity: 'running',
        cancellable: true,
        ...over,
      },
    }) as ExternalAgentRuntimeProjection

  function badgeProps(projection: unknown, client: ExternalAgentRuntimeClient): ExternalSessionBadgeProps {
    return {
      sessionId: sid('harness-child-abc'),
      useProjection: projectionProp(projection),
      client,
      t,
    } as ExternalSessionBadgeProps
  }

  it('renders harness name, read-only source label, and activity for a harness child', async () => {
    const { client } = clientMock()
    render(<HarnessChildBadge {...badgeProps(childProjection({ title: 'searcher' }), client)} />)
    await waitFor(() => expect(screen.queryByText('Devin')).not.toBeNull())
    expect(document.querySelector('[data-harness-child-source]')?.textContent).toContain(t('child.source'))
    expect(document.querySelector('[data-harness-child-source]')?.textContent).toContain(t('child.readonly'))
    expect(document.querySelector('[data-harness-child-source]')?.textContent).toContain('searcher')
    expect(document.querySelector('[data-harness-child-activity]')?.textContent).toBe(
      t('child.activity.running'),
    )
    expect(
      document
        .querySelector('[data-harness-child-activity] [data-stub="StateDot"]')
        ?.getAttribute('data-state'),
    ).toBe('ongoing')
  })

  it('maps activity to the native StateDot states', async () => {
    const { client } = clientMock()
    const cases: [string, string][] = [
      ['requires-action', 'warning'],
      ['idle', 'done'],
      ['disconnected', 'idle'],
      ['unknown', 'idle'],
      ['unconfirmed', 'idle'],
    ]
    for (const [activity, dot] of cases) {
      cleanup()
      render(<HarnessChildBadge {...badgeProps(childProjection({ activity: activity as never }), client)} />)
      expect(
        document
          .querySelector('[data-harness-child-activity] [data-stub="StateDot"]')
          ?.getAttribute('data-state'),
      ).toBe(dot)
    }
  })

  it('renders the stop button with the native composer stop glyph and its label', async () => {
    const { client } = clientMock()
    render(<HarnessChildBadge {...badgeProps(childProjection(), client)} />)
    const button = document.querySelector('[data-harness-child-stop]')
    expect(button?.textContent).toContain(t('child.stop'))
    expect(button?.querySelector('svg rect')).not.toBeNull()
    expect(button?.getAttribute('data-variant')).toBe('ghost')
    expect(button?.getAttribute('data-size')).toBe('sm')
  })

  it('returns null for sessions without the harnessChild marker', () => {
    const { client } = clientMock()
    const { container } = render(<HarnessChildBadge {...badgeProps(externalProjection(), client)} />)
    expect(container.innerHTML).toBe('')
  })

  it('shows the Stop button only while cancellable and not disconnected', async () => {
    const { client } = clientMock()
    const { unmount } = render(<HarnessChildBadge {...badgeProps(childProjection(), client)} />)
    expect(document.querySelector('[data-harness-child-stop]')).not.toBeNull()
    unmount()
    render(<HarnessChildBadge {...badgeProps(childProjection({ cancellable: false }), client)} />)
    expect(document.querySelector('[data-harness-child-stop]')).toBeNull()
    cleanup()
    render(<HarnessChildBadge {...badgeProps(childProjection({ activity: 'disconnected' }), client)} />)
    expect(document.querySelector('[data-harness-child-stop]')).toBeNull()
  })

  it('Stop calls cancelChildSession with the DSH child session id', async () => {
    const cancelChildSession = vi.fn(async () => {})
    const { client } = clientMock()
    Object.assign(client, { cancelChildSession })
    render(<HarnessChildBadge {...badgeProps(childProjection(), client)} />)
    fireEvent.click(document.querySelector('[data-harness-child-stop]') as Element)
    await waitFor(() => expect(cancelChildSession).toHaveBeenCalledWith(sid('harness-child-abc')))
  })

  it('a cancel refusal surfaces inline', async () => {
    const cancelChildSession = vi.fn(async () => {
      throw new Error('the child session did not advertise cancel')
    })
    const { client } = clientMock()
    Object.assign(client, { cancelChildSession })
    render(<HarnessChildBadge {...badgeProps(childProjection(), client)} />)
    fireEvent.click(document.querySelector('[data-harness-child-stop]') as Element)
    await waitFor(() => expect(document.querySelector('[data-harness-child-stop-error]')).not.toBeNull())
    expect(document.querySelector('[data-harness-child-stop-error]')?.textContent).toContain(
      'did not advertise cancel',
    )
  })

  it('renders the child error inline when reported', () => {
    const { client } = clientMock()
    render(
      <HarnessChildBadge
        {...badgeProps(childProjection({ error: { message: 'child exploded', code: 'E' } }), client)}
      />,
    )
    expect(document.querySelector('[data-harness-child-error]')?.textContent).toContain('child exploded')
  })

  it('labels disconnected activity', () => {
    const { client } = clientMock()
    render(<HarnessChildBadge {...badgeProps(childProjection({ activity: 'disconnected' }), client)} />)
    expect(document.querySelector('[data-harness-child-activity]')?.textContent).toBe(
      t('child.activity.disconnected'),
    )
  })
})
