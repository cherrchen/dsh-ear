/**
 * Pure helpers shared by the slot surfaces — no React, no cordis, no DOM.
 * Everything here is unit-testable without a browser; `surfaces.tsx` owns
 * the components that consume them.
 *
 * @module dsh-ear/client/surface-utils
 */

import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConfigOption, SessionState } from './wire.ts'
import type { ExternalAgentKey } from './locales.ts'
import { ExternalAgentRpcError } from './rpc.ts'

/** Human-readable failure text for RPC and transport errors. */
export function describeError(error: unknown): string {
  if (error instanceof ExternalAgentRpcError) return `${error.message} [${error.code}]`
  if (error instanceof Error) return error.message
  return String(error)
}

/** Runtime-state → StateDot semantic for the header badge. */
export function stateDot(state: SessionState): StateDotState {
  switch (state) {
    case 'running':
    case 'idle':
      return 'done'
    case 'starting':
    case 'closing':
      return 'warning'
    case 'failed':
      return 'error'
    case 'detached':
    case 'closed':
      return 'idle'
  }
}

/**
 * Mode-category options for the composer picker. A harness that reports both
 * a real mode option and legacy ACP modes must not show two Mode rows: the
 * synthetic `acp.mode` is only the fallback when nothing real exists.
 */
export function modeConfigOptions(options: readonly ConfigOption[]): readonly ConfigOption[] {
  const modes = options.filter((option) => configCategoryKey(option.category) === 'config.category.mode')
  return modes.some((option) => option.id !== 'acp.mode')
    ? modes.filter((option) => option.id !== 'acp.mode')
    : modes
}

/** Locale key of one harness-reported config category. */
export function configCategoryKey(category: string | undefined): ExternalAgentKey {
  switch (category?.toLowerCase()) {
    case 'model':
      return 'config.category.model'
    case 'mode':
      return 'config.category.mode'
    case 'thought_level':
    case 'effort':
    case 'reasoning':
      return 'config.category.effort'
    default:
      return 'config.category.other'
  }
}

/** One localized group of config options. */
export interface ConfigGroup {
  readonly key: ExternalAgentKey
  readonly options: readonly ConfigOption[]
}

/** Group config options by localized category, model → mode → effort → other. */
export function groupConfigOptions(options: readonly ConfigOption[]): readonly ConfigGroup[] {
  const order: readonly ExternalAgentKey[] = [
    'config.category.model',
    'config.category.mode',
    'config.category.effort',
    'config.category.other',
  ]
  const buckets = new Map<ExternalAgentKey, ConfigOption[]>()
  for (const option of options) {
    const key = configCategoryKey(option.category)
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [option])
    else bucket.push(option)
  }
  return order.flatMap((key) => {
    const bucket = buckets.get(key)
    return bucket === undefined ? [] : [{ key, options: bucket }]
  })
}

/**
 * Best-guess working directory for a new external session: the current
 * Session's cwd when it has one, else the most recently updated Session's.
 * An empty result leaves the field for the user to fill.
 */
export function defaultCwdOf(sessions: ISessions, currentSessionId: SessionId | undefined): string {
  const list = sessions.list.getSnapshot()
  if (currentSessionId !== undefined) {
    const current = list.byId[currentSessionId]?.cwd
    if (current !== undefined && current !== '') return current
  }
  let best: string | undefined
  let bestAt = -1
  for (const id of list.ids) {
    const summary = list.byId[id]
    if (summary?.cwd === undefined || summary.cwd === '') continue
    if (summary.updatedAt > bestAt) {
      best = summary.cwd
      bestAt = summary.updatedAt
    }
  }
  return best ?? ''
}
