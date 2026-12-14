/**
 * Unit tests for the external `Agent.model` facade (Phase B): the session's
 * virtual `<runtime>/<model>` selection is exposed through `current()`; a
 * same-runtime switch is mapped onto the harness model config option; every
 * cross-runtime, undeclared, or unconfigurable switch is refused UNSUPPORTED.
 */

import { describe, expect, it } from 'vitest'
import { isRuntimeError } from '@dsh-ear/contracts'
import { createExternalModel } from '../../src/agent/model.ts'
import type { ExternalModelHooks } from '../../src/agent/model.ts'

const OPTIONS = [
  {
    id: 'model',
    category: 'model',
    currentValue: 'swe-2',
    values: [{ value: 'swe-2' }, { value: 'swe-1.6' }],
  },
]

function hooks(patch: Partial<ExternalModelHooks> = {}): ExternalModelHooks {
  let current = { provider: 'devin', model: 'swe-2' }
  return {
    providerId: 'devin',
    current: () => current,
    declaredModels: () => ['swe-2', 'swe-1.6'],
    configOptions: () => OPTIONS,
    apply: (selection) => {
      current = selection
    },
    ...patch,
  }
}

describe('createExternalModel', () => {
  it('current() reports the routed virtual selection', () => {
    const model = createExternalModel(hooks())
    expect(model.current()).toEqual({ provider: 'devin', model: 'swe-2' })
  })

  it('accepts a declared same-runtime model offered by the harness config', () => {
    const seen: unknown[] = []
    const model = createExternalModel(
      hooks({
        apply: (selection) => {
          seen.push(selection)
        },
      }),
    )
    model.select({ provider: 'devin', model: 'swe-1.6' })
    expect(seen).toEqual([{ provider: 'devin', model: 'swe-1.6' }])
  })

  it('refuses a cross-runtime switch (no verified bridge between harnesses)', () => {
    const model = createExternalModel(hooks())
    try {
      model.select({ provider: 'other-runtime', model: 'swe-2' })
      expect.unreachable('select must throw')
    } catch (error) {
      expect(isRuntimeError(error, 'UNSUPPORTED')).toBe(true)
    }
  })

  it('hands off a cross-runtime selection when a handoff hook exists', () => {
    const handed: unknown[] = []
    const model = createExternalModel(
      hooks({
        handoff: (selection) => {
          handed.push(selection)
        },
      }),
    )
    model.select({ provider: 'deepseek-official', model: 'deepseek-flash' })
    expect(handed).toEqual([{ provider: 'deepseek-official', model: 'deepseek-flash' }])
  })

  it('refuses a model the runtime does not declare', () => {
    const model = createExternalModel(hooks())
    expect(() => model.select({ provider: 'devin', model: 'unknown' })).toThrow(/not declared/)
  })

  it('defers on a detached runtime and refuses a configured harness without a model option', () => {
    const deferred: unknown[] = []
    const detached = createExternalModel(
      hooks({
        configOptions: () => [],
        apply: (selection) => {
          deferred.push(selection)
        },
      }),
    )
    detached.select({ provider: 'devin', model: 'swe-1.6' })
    expect(deferred).toEqual([{ provider: 'devin', model: 'swe-1.6' }])

    const configured = createExternalModel(
      hooks({
        configOptions: () => [{ id: 'mode', currentValue: 'plan', values: [{ value: 'plan' }] }] as never,
      }),
    )
    expect(() => configured.select({ provider: 'devin', model: 'swe-2' })).toThrow(
      /no model configuration option/,
    )
  })

  it('refuses a model value the harness option does not offer', () => {
    const model = createExternalModel(hooks({ declaredModels: () => ['swe-2', 'mystery'] }))
    expect(() => model.select({ provider: 'devin', model: 'mystery' })).toThrow(/does not offer model/)
  })

  it('treats an absent declaration as "the harness decides"', () => {
    const seen: unknown[] = []
    const model = createExternalModel(
      hooks({
        declaredModels: () => undefined,
        apply: (selection) => {
          seen.push(selection)
        },
      }),
    )
    model.select({ provider: 'devin', model: 'swe-1.6' })
    expect(seen).toEqual([{ provider: 'devin', model: 'swe-1.6' }])
  })
})

it('finds the harness model option by id when it carries no category', () => {
  const seen: unknown[] = []
  const model = createExternalModel(
    hooks({
      configOptions: () => [{ id: 'model', currentValue: 'swe-2', values: [{ value: 'swe-2' }] }],
      apply: (selection) => {
        seen.push(selection)
      },
    }),
  )
  model.select({ provider: 'devin', model: 'swe-2' })
  expect(seen).toEqual([{ provider: 'devin', model: 'swe-2' }])
})
