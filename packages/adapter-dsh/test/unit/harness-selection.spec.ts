/**
 * Unit tests for applying a virtual model selection to a harness session:
 * option discovery, the model-then-effort write order, the asynchronously
 * listed options some harnesses report, and the detached/unavailable result.
 */

import { describe, expect, it } from 'vitest'
import type { ConfigOption } from '@dsh-ear/contracts'
import { applyHarnessSelection, effortOptionOf, modelOptionOf } from '../../src/agent/harness-selection.ts'

const MODEL: ConfigOption = {
  id: 'model',
  name: 'Model',
  category: 'model',
  currentValue: 'swe-2',
  values: [
    { value: 'swe-2', name: 'Swe 2' },
    { value: 'swe-3', name: 'Swe 3' },
  ],
} as ConfigOption

const EFFORT: ConfigOption = {
  id: 'thought_level',
  name: 'Thinking Level',
  category: 'thought_level',
  currentValue: 'low',
  values: [
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
  ],
} as ConfigOption

/** A runtime stand-in whose option list can change between polls. */
function runtime(
  initial: readonly ConfigOption[],
  options: {
    fail?: Error
    afterSet?: (optionId: string, value: string) => readonly ConfigOption[]
  } = {},
) {
  let current = [...initial]
  const sets: { optionId: string; value: string }[] = []
  const handle = {
    configOptions: () => current,
    async setConfigOption(optionId: string, value: string) {
      if (options.fail !== undefined) throw options.fail
      sets.push({ optionId, value })
      const next = options.afterSet?.(optionId, value)
      if (next !== undefined) {
        current = [...next]
      } else {
        current = current.map((option) =>
          option.id === optionId ? { ...option, currentValue: value } : option,
        )
      }
      return current
    },
  }
  return {
    handle,
    sets,
    /** Publish the harness's next option list (the async session/update). */
    publish(next: readonly ConfigOption[]) {
      current = [...next]
    },
  }
}

describe('harness option lookup', () => {
  it('finds the model and thought_level options by category or id', () => {
    expect(modelOptionOf([MODEL])).toBe(MODEL)
    expect(modelOptionOf([{ ...MODEL, category: undefined } as ConfigOption])?.id).toBe('model')
    expect(effortOptionOf([EFFORT])).toBe(EFFORT)
    expect(effortOptionOf([{ ...EFFORT, category: undefined } as ConfigOption])?.id).toBe('thought_level')
    expect(modelOptionOf([])).toBeUndefined()
    expect(effortOptionOf([])).toBeUndefined()
  })
})

describe('applyHarnessSelection', () => {
  it('reports unavailable without waiting when the harness advertises no options', async () => {
    const { handle, sets } = runtime([])
    await expect(applyHarnessSelection(handle, { provider: 'devin', model: 'swe-3' })).resolves.toBe(
      'unavailable',
    )
    expect(sets).toEqual([])
  })

  it('writes the model and then the reasoning level', async () => {
    const { handle, sets } = runtime([MODEL], {
      afterSet: (optionId) => [
        { ...MODEL, currentValue: 'swe-3' },
        optionId === 'model' ? EFFORT : { ...EFFORT, currentValue: 'high' },
      ],
    })
    await expect(
      applyHarnessSelection(handle, { provider: 'devin', model: 'swe-3', reasoningEffort: 'high' as never }),
    ).resolves.toBe('applied')
    expect(sets).toEqual([
      { optionId: 'model', value: 'swe-3' },
      { optionId: 'thought_level', value: 'high' },
    ])
  })

  it('does nothing when the harness already reports the selection', async () => {
    const { handle, sets } = runtime([MODEL, EFFORT])
    await expect(
      applyHarnessSelection(handle, { provider: 'devin', model: 'swe-2', reasoningEffort: 'low' as never }),
    ).resolves.toBe('already')
    expect(sets).toEqual([])
  })

  it('skips the effort when the selection carries none or the harness advertises none', async () => {
    const plain = runtime([MODEL])
    await expect(applyHarnessSelection(plain.handle, { provider: 'devin', model: 'swe-3' })).resolves.toBe(
      'applied',
    )
    expect(plain.sets).toEqual([{ optionId: 'model', value: 'swe-3' }])

    const noEffort = runtime([MODEL])
    await expect(
      applyHarnessSelection(noEffort.handle, {
        provider: 'devin',
        model: 'swe-3',
        reasoningEffort: 'high' as never,
      }),
    ).resolves.toBe('applied')
    expect(noEffort.sets).toEqual([{ optionId: 'model', value: 'swe-3' }])
  })

  it('waits for asynchronously listed option values', async () => {
    const unsigned = { ...MODEL, values: [] } as ConfigOption
    const { handle, publish, sets } = runtime([unsigned])
    setTimeout(() => {
      publish([MODEL])
    }, 20)
    await expect(
      applyHarnessSelection(handle, { provider: 'devin', model: 'swe-3' }, { waitMs: 500 }),
    ).resolves.toBe('applied')
    expect(sets).toEqual([{ optionId: 'model', value: 'swe-3' }])
  })

  it('gives up after the wait budget when only unrelated options are advertised', async () => {
    const unrelated = { id: 'mode', name: 'Mode', values: [{ value: 'plan', name: 'Plan' }] } as ConfigOption
    const { handle, sets } = runtime([unrelated])
    await expect(
      applyHarnessSelection(handle, { provider: 'devin', model: 'swe-3' }, { waitMs: 60 }),
    ).resolves.toBe('already')
    expect(sets).toEqual([])
  })

  it('propagates a harness rejection so the caller can revert', async () => {
    const { handle } = runtime([MODEL], { fail: new Error('harness refused') })
    await expect(applyHarnessSelection(handle, { provider: 'devin', model: 'swe-3' })).rejects.toThrow(
      'harness refused',
    )
  })
})
