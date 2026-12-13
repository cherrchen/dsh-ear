/**
 * Unit tests for the preset-selection guard: blank external sessions must be
 * declined by the native New Session probe as `agent-preset/locked` (which
 * the session controller treats as "not reusable"), never as a raw dsh-scope
 * error. The guard only intercepts the predicate's agents and restores the
 * original service method on dispose.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { installPresetSelectGuard } from '../../src/lifecycle/preset-guard.ts'
import type { PresetGuardHost } from '../../src/lifecycle/preset-guard.ts'

function hostOf(presets: unknown): PresetGuardHost {
  return { get: (name) => (name === 'agentPresets' ? presets : undefined) }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('installPresetSelectGuard', () => {
  it('rejects preset selection for external agents with agent-preset/locked', async () => {
    const select = vi.fn(async () => 'standard')
    const presets = { select }
    const dispose = installPresetSelectGuard(hostOf(presets), (agent) => agent === 'external')
    const error = await presets.select('external', 'standard').catch((reason: unknown) => reason)
    expect(select).not.toHaveBeenCalled()
    expect(remoteErrorOf(error)?.code).toBe('agent-preset/locked')
    expect((error as { details?: unknown }).details).toEqual({
      sessionId: undefined,
      agentPreset: 'standard',
    })
    dispose()
  })

  it('carries the agent id as the locked session id', async () => {
    const presets = { select: vi.fn(async () => 'standard') }
    const dispose = installPresetSelectGuard(hostOf(presets), () => true)
    const agent = { id: 'external-1' }
    const error = await presets.select(agent, 'ptc').catch((reason: unknown) => reason)
    expect((error as { details?: unknown }).details).toEqual({
      sessionId: 'external-1',
      agentPreset: 'ptc',
    })
    dispose()
  })

  it('delegates native agents to the original method', async () => {
    const select = vi.fn(async (_agent: unknown, agentPreset: string) => `selected:${agentPreset}`)
    const presets = { select }
    const dispose = installPresetSelectGuard(hostOf(presets), (agent) => agent === 'external')
    await expect(presets.select('native', 'standard')).resolves.toBe('selected:standard')
    expect(select).toHaveBeenCalledWith('native', 'standard')
    dispose()
  })

  it('restores the original method on dispose (idempotently)', () => {
    const original = async (): Promise<string> => 'standard'
    const presets = { select: original }
    const dispose = installPresetSelectGuard(hostOf(presets), () => true)
    expect(presets.select).not.toBe(original)
    dispose()
    expect(presets.select).toBe(original)
    dispose()
    expect(presets.select).toBe(original)
  })

  it('is a no-op without the preset service or a callable select', () => {
    expect(() => installPresetSelectGuard(hostOf(undefined), () => true)()).not.toThrow()
    expect(() => installPresetSelectGuard(hostOf({ select: 'nope' }), () => true)()).not.toThrow()
  })
})
