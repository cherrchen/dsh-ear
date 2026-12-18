/**
 * Server-render smoke tests for the slot surfaces (`src/client/surfaces.tsx`).
 *
 * `react-dom/server` executes every component body without a DOM; the
 * primitives stub renders inspectable HTML. Effect-driven paths (config
 * apply, mode selection, promotion navigation) belong to the DOM spec.
 */

import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { ExternalModeSelect, ExternalRuntimeDock, ExternalSessionBadge } from '../src/client/surfaces.tsx'
import type { ExternalAgentRuntimeClient } from '../src/client/rpc.ts'
import { zh } from '../src/client/locales.ts'
import type { ConfigOption, ExternalAgentRuntimeProjection } from '../src/client/wire.ts'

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

const client = {} as ExternalAgentRuntimeClient

const workspace = {} as unknown as UiWorkspace

const sessions = {} as unknown as ISessions

interface SurfaceProps {
  readonly sessionId?: SessionId
  readonly wide?: boolean
  readonly client: ExternalAgentRuntimeClient
  readonly workspace: UiWorkspace | undefined
  readonly sessions: ISessions
  readonly useProjection: (key: string, selector?: (value: unknown) => unknown) => unknown
  readonly t: typeof t
}

function surfaceProps(projection: unknown, over: Partial<SurfaceProps> = {}): SurfaceProps {
  return {
    sessionId: sid('s-1'),
    wide: false,
    client,
    workspace,
    sessions,
    useProjection: (_key, selector) => (selector === undefined ? projection : selector(projection)),
    t,
    ...over,
  }
}

const render = (component: unknown, props: SurfaceProps): string =>
  renderToStaticMarkup(createElement(component as never, props as never))

describe('ExternalRuntimeDock', () => {
  it('renders nothing for a healthy external session', () => {
    expect(render(ExternalRuntimeDock, surfaceProps(externalProjection()))).toBe('')
  })

  it('renders only the compact handoff error when one exists', () => {
    const html = render(
      ExternalRuntimeDock,
      surfaceProps(externalProjection({ handoffError: 'spawn failed' })),
    )
    expect(html).toContain('role="alert"')
    expect(html).toContain('spawn failed')
    expect(html).not.toContain('data-external-runtime-notice')
  })

  it('renders nothing for native sessions or absent projections', () => {
    expect(render(ExternalRuntimeDock, surfaceProps(undefined))).toBe('')
    expect(render(ExternalRuntimeDock, surfaceProps({ isExternal: false }))).toBe('')
    // A promoted native session navigates from an effect; markup stays empty.
    expect(render(ExternalRuntimeDock, surfaceProps({ isExternal: false, promotedSessionId: 'e-1' }))).toBe(
      '',
    )
  })
})

describe('ExternalSessionBadge', () => {
  it('renders the agent name fallback, accessible state dot, and config entry', () => {
    const html = render(ExternalSessionBadge, surfaceProps(externalProjection()))
    expect(html).toContain('data-external-session-badge')
    expect(html).toContain('def-1')
    expect(html).toContain('data-runtime-state="running"')
    expect(html).toContain('data-state="done"')
    expect(html).toContain(`aria-label="${zh['status.running']}"`)
    expect(html).toContain(zh['header.openConfig'])
    expect(html).not.toContain('>外部</span>')
    expect(html).not.toContain('data-tone')
  })

  it('maps warning, idle, and error runtime states to their dot states', () => {
    for (const [state, dot] of [
      ['starting', 'warning'],
      ['detached', 'idle'],
      ['failed', 'error'],
    ] as const) {
      const html = render(ExternalSessionBadge, surfaceProps(externalProjection({ runtimeState: state })))
      expect(html).toContain(`data-state="${dot}"`)
    }
  })

  it('renders nothing for native sessions', () => {
    expect(render(ExternalSessionBadge, surfaceProps(undefined))).toBe('')
  })
})

describe('ExternalModeSelect', () => {
  it('renders the harness mode chip and drops the synthetic acp.mode duplicate', () => {
    const html = render(
      ExternalModeSelect,
      surfaceProps(externalProjection({ configOptions: [modeOption, legacyModeOption] })),
    )
    expect(html).toContain('data-stub="Menu"')
    expect(html).toContain('modeSelect')
    expect(html).toContain('Agent')
    expect(html).toContain(`aria-label="${zh['mode.aria'].replace('{name}', 'Agent')}"`)
    expect(html).not.toContain('Legacy mode')
  })

  it('renders nothing for native sessions or when no mode option exists', () => {
    expect(render(ExternalModeSelect, surfaceProps({ isExternal: false, configOptions: [modeOption] }))).toBe(
      '',
    )
    expect(render(ExternalModeSelect, surfaceProps(externalProjection()))).toBe('')
  })
})
