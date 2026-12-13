/**
 * Server-render smoke tests for the slot surfaces (`src/client/surfaces.tsx`).
 *
 * `react-dom/server` executes every component body — including the config
 * modal's group mapping — without a DOM; the primitives stub renders
 * inspectable HTML. These specs assert the emitted markup for external vs
 * native sessions. Effect-driven paths (config apply, promotion navigation)
 * belong to the DOM spec.
 */

import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { ExternalRuntimeDock, ExternalSessionBadge } from '../src/client/surfaces.tsx'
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
  it('renders the runtime notice and settings entry for external sessions', () => {
    const html = render(ExternalRuntimeDock, surfaceProps(externalProjection()))
    expect(html).toContain('data-external-runtime-notice')
    expect(html).toContain(zh['dock.notice'].replace('{agent}', 'def-1').slice(0, 12))
    expect(html).toContain(zh['dock.settings'])
    expect(html).toContain(zh['header.openConfig'])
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
  it('renders agent id, runtime state, and the config entry for external sessions', () => {
    const html = render(ExternalSessionBadge, surfaceProps(externalProjection()))
    expect(html).toContain('data-external-session-badge')
    expect(html).toContain('def-1')
    expect(html).toContain(zh['status.running'])
    expect(html).toContain(zh['header.openConfig'])
  })

  it('renders nothing for native sessions', () => {
    expect(render(ExternalSessionBadge, surfaceProps(undefined))).toBe('')
  })
})
