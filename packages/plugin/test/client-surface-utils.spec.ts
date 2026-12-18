/**
 * Unit coverage for the pure helpers in `src/client/surface-utils.ts`:
 * error text, runtime-state dot/keys, mode-option selection, config-option grouping, and the
 * default-cwd heuristic behind the create dialog. The `ISessions` face is
 * faked at the snapshot boundary — nothing here touches React or cordis.
 */

import { describe, expect, it } from 'vitest'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConfigOption, SessionState } from '../src/client/wire.ts'
import {
  configCategoryKey,
  defaultCwdOf,
  describeError,
  groupConfigOptions,
  modeConfigOptions,
  stateDot,
} from '../src/client/surface-utils.ts'
import { ExternalAgentRpcError } from '../src/client/rpc.ts'
import { runtimeStateKey } from '../src/client/projection.ts'
import type { ExternalAgentRuntimeProjection } from '../src/client/wire.ts'
import { externalProjectionOf } from '../src/client/projection.ts'

const option = (id: string, category?: string): ConfigOption => ({
  id,
  name: id,
  ...(category === undefined ? {} : { category }),
  currentValue: 'v',
  values: [{ value: 'v', name: 'v' }],
})

describe('describeError', () => {
  it('appends the host code to RPC failures', () => {
    const error = new ExternalAgentRpcError('external-agent/not-found', 'no such session', { sessionId: 's' })
    expect(describeError(error)).toBe('no such session [external-agent/not-found]')
  })

  it('uses Error.message and falls back to String()', () => {
    expect(describeError(new Error('boom'))).toBe('boom')
    expect(describeError('plain')).toBe('plain')
    expect(describeError(42)).toBe('42')
  })
})

describe('stateDot / runtimeStateKey', () => {
  const cases: readonly [SessionState, string, string][] = [
    ['running', 'done', 'status.running'],
    ['idle', 'done', 'status.idle'],
    ['starting', 'warning', 'status.starting'],
    ['closing', 'warning', 'status.closing'],
    ['detached', 'idle', 'status.detached'],
    ['closed', 'idle', 'status.closed'],
    ['failed', 'error', 'status.failed'],
  ]

  it.each(cases)('%s maps to %s dot and %s key', (state, dot, key) => {
    expect(stateDot(state)).toBe(dot)
    expect(runtimeStateKey(state)).toBe(key)
  })
})

describe('modeConfigOptions', () => {
  const mode = (id: string): ConfigOption => ({
    id,
    name: id,
    category: 'mode',
    currentValue: 'v',
    values: [{ value: 'v', name: 'v' }],
  })

  it('keeps only mode-category options', () => {
    expect(modeConfigOptions([option('model', 'model'), mode('mode')]).map((entry) => entry.id)).toEqual([
      'mode',
    ])
  })

  it('drops the synthetic acp.mode fallback when a real mode option exists', () => {
    expect(modeConfigOptions([mode('acp.mode'), mode('mode')]).map((entry) => entry.id)).toEqual(['mode'])
  })

  it('keeps acp.mode when it is the only harness mode surface', () => {
    expect(modeConfigOptions([mode('acp.mode')]).map((entry) => entry.id)).toEqual(['acp.mode'])
  })
})

describe('configCategoryKey', () => {
  it('maps harness categories to locale keys case-insensitively', () => {
    expect(configCategoryKey('model')).toBe('config.category.model')
    expect(configCategoryKey('MODE')).toBe('config.category.mode')
    expect(configCategoryKey('thought_level')).toBe('config.category.effort')
    expect(configCategoryKey('Effort')).toBe('config.category.effort')
    expect(configCategoryKey('reasoning')).toBe('config.category.effort')
    expect(configCategoryKey('theme')).toBe('config.category.other')
    expect(configCategoryKey(undefined)).toBe('config.category.other')
  })
})

describe('groupConfigOptions', () => {
  it('orders groups model → mode → effort → other and preserves input order', () => {
    const groups = groupConfigOptions([
      option('theme', 'appearance'),
      option('model', 'model'),
      option('mode', 'mode'),
      option('effort', 'effort'),
      option('model-b', 'model'),
      option('extra', 'misc'),
    ])
    expect(groups.map((group) => group.key)).toEqual([
      'config.category.model',
      'config.category.mode',
      'config.category.effort',
      'config.category.other',
    ])
    expect(groups[0]!.options.map((entry) => entry.id)).toEqual(['model', 'model-b'])
    expect(groups[3]!.options.map((entry) => entry.id)).toEqual(['theme', 'extra'])
  })

  it('returns an empty list for no options', () => {
    expect(groupConfigOptions([])).toEqual([])
  })
})

const sid = (value: string): SessionId => value as SessionId

function fakeSessions(rows: Record<string, { cwd?: string; updatedAt: number }>): ISessions {
  const byId = Object.fromEntries(
    Object.entries(rows).map(([id, row]) => [
      id,
      {
        id: sid(id),
        displayTitle: id,
        running: false,
        blank: false,
        retainedBy: {},
        updatedAt: row.updatedAt,
        ...(row.cwd === undefined ? {} : { cwd: row.cwd }),
      },
    ]),
  )
  return {
    list: {
      getSnapshot: () => ({
        ids: Object.keys(rows) as SessionId[],
        byId,
        phase: 'ready',
        projectionsBySession: {},
      }),
    },
  } as unknown as ISessions
}

describe('defaultCwdOf', () => {
  it('prefers the current session cwd', () => {
    const sessions = fakeSessions({
      's-current': { cwd: '/work/current', updatedAt: 1 },
      's-newer': { cwd: '/work/newer', updatedAt: 99 },
    })
    expect(defaultCwdOf(sessions, sid('s-current'))).toBe('/work/current')
  })

  it('falls back to the most recently updated session with a cwd', () => {
    const sessions = fakeSessions({
      's-old': { cwd: '/work/old', updatedAt: 5 },
      's-new': { cwd: '/work/new', updatedAt: 50 },
      's-blank': { updatedAt: 100 },
      's-empty': { cwd: '', updatedAt: 200 },
    })
    expect(defaultCwdOf(sessions, undefined)).toBe('/work/new')
  })

  it('returns empty string when nothing has a usable cwd', () => {
    const sessions = fakeSessions({ 's-1': { updatedAt: 1 }, 's-2': { cwd: '', updatedAt: 2 } })
    expect(defaultCwdOf(sessions, sid('s-missing'))).toBe('')
  })
})

describe('externalProjectionOf', () => {
  const projection = (isExternal: boolean): ExternalAgentRuntimeProjection =>
    ({ isExternal }) as ExternalAgentRuntimeProjection

  it('keeps only projections explicitly marked external', () => {
    expect(externalProjectionOf(projection(true))).toBeDefined()
    expect(externalProjectionOf(projection(false))).toBeUndefined()
    expect(externalProjectionOf(undefined)).toBeUndefined()
  })
})
