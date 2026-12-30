/**
 * Unit tests for the persisted runtime-config registry (Phase B): input
 * normalization (validation branches), the AgentDefinition mapping, and the
 * optimistic serialized store over the storage domain.
 */

import { describe, expect, it } from 'vitest'
import { isRuntimeError } from '@dsh-ear/contracts'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { RuntimeConfigStore, definitionOf, normalizeRuntimeInput } from '../../src/native/runtime-config.ts'
import type { RuntimeConfigEntry } from '../../src/native/runtime-config.ts'

function validInput(over: Record<string, unknown> = {}) {
  return {
    id: 'devin',
    displayName: 'Devin',
    command: 'devin',
    args: ['acp'],
    env: { TOKEN: 'secret' },
    envPolicy: 'inherit',
    passEnv: ['HTTP_PROXY', 'HTTP_PROXY'],
    flavor: 'devin',
    enabled: true,
    models: ['swe-2', 'swe-2', 'swe-1.6'],
    ...over,
  }
}

describe('normalizeRuntimeInput', () => {
  it('normalizes a valid entry and deduplicates models', () => {
    const normalized = normalizeRuntimeInput(validInput())
    expect(normalized).toEqual({
      id: 'devin',
      displayName: 'Devin',
      command: 'devin',
      args: ['acp'],
      env: { TOKEN: 'secret' },
      envPolicy: 'inherit',
      passEnv: ['HTTP_PROXY'],
      flavor: 'devin',
      enabled: true,
      models: ['swe-2', 'swe-1.6'],
      nativeSubagents: false,
    })
  })

  it('parses nativeSubagents when present and defaults it to false', () => {
    expect(normalizeRuntimeInput(validInput({ nativeSubagents: true })).nativeSubagents).toBe(true)
    expect(normalizeRuntimeInput(validInput()).nativeSubagents).toBe(false)
  })

  it('an existing persisted entry without the field reads as opted out', () => {
    // Migration contract: registry entries written before ADR-0015 carry no
    // nativeSubagents key; parsing them must not fail and must default false.
    const legacy = validInput()
    expect('nativeSubagents' in legacy).toBe(false)
    expect(normalizeRuntimeInput(legacy).nativeSubagents).toBe(false)
  })

  it('defaults enabled to true and optional collections to empty', () => {
    const normalized = normalizeRuntimeInput({ id: 'x', displayName: 'X', command: 'x' })
    expect(normalized.enabled).toBe(true)
    expect(normalized.args).toEqual([])
    expect(normalized.env).toEqual({})
    expect(normalized.envPolicy).toBe('minimal')
    expect(normalized.passEnv).toEqual([])
    expect(normalized.models).toEqual([])
    expect(normalized.flavor).toBeUndefined()
  })

  it('accepts a large discovered catalog and rejects only oversized ones', () => {
    const catalog = Array.from({ length: 185 }, (_, index) => `swe-${index}`)
    expect(normalizeRuntimeInput(validInput({ models: catalog }) as never).models).toHaveLength(185)
    const oversized = Array.from({ length: 1_001 }, (_, index) => `m${index}`)
    expect(() => normalizeRuntimeInput(validInput({ models: oversized }) as never)).toThrow(
      /exceeds 1000 ids/,
    )
  })

  it('normalizes discovered reasoning levels and their default', () => {
    const normalized = normalizeRuntimeInput(
      validInput({
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High', description: 'More thinking' },
          ],
          defaultEffort: 'high',
        },
      }) as never,
    )
    expect(normalized.reasoning).toEqual({
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High', description: 'More thinking' },
      ],
      defaultEffort: 'high',
    })
    expect(normalizeRuntimeInput(validInput()).reasoning).toBeUndefined()
  })

  it.each([
    ['empty', { reasoning: { efforts: [] } }, /1-64 efforts/],
    [
      'oversized',
      {
        reasoning: {
          efforts: Array.from({ length: 65 }, (_, index) => ({ id: `e${index}`, name: `E${index}` })),
        },
      },
      /1-64 efforts/,
    ],
    [
      'duplicated',
      {
        reasoning: {
          efforts: [
            { id: 'high', name: 'High' },
            { id: 'high', name: 'High again' },
          ],
        },
      },
      /duplicated/,
    ],
    ['invalidly named', { reasoning: { efforts: [{ id: 'bad id', name: 'Bad' }] } }, /invalid or duplicated/],
    ['nameless', { reasoning: { efforts: [{ id: 'high', name: '  ' }] } }, /effort names/],
    [
      'unknown-default',
      { reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'low' } },
      /not advertised/,
    ],
  ])('rejects %s reasoning metadata', (_name, patch, pattern) => {
    expect(() => normalizeRuntimeInput(validInput(patch) as never)).toThrow(pattern as RegExp)
  })

  it.each([
    ['bad id', { id: 'Bad Id' }, /runtime id/],
    ['empty display name', { displayName: '   ' }, /display name/],
    ['empty command', { command: ' ' }, /command/],
    ['too many args', { args: Array.from({ length: 65 }, () => 'x') }, /arguments/],
    ['long arg', { args: ['x'.repeat(4097)] }, /arguments/],
    ['bad env key', { env: { '1BAD': 'x' } }, /environment key/],
    ['long env value', { env: { TOKEN: 'x'.repeat(8193) } }, /too long/],
    ['bad pass env name', { passEnv: ['1BAD'] }, /variable names/],
    [
      'too many pass env names',
      { passEnv: Array.from({ length: 129 }, (_, index) => `X${index}`) },
      /variable names/,
    ],
    ['bad env policy', { envPolicy: 'sometimes' }, /environment policy/],
    ['long bracketed model id', { models: ['a'.repeat(117) + '[1m]'] }, /model ids/],
    ['bad model id', { models: ['has space'] }, /model ids/],
    ['long flavor', { flavor: 'x'.repeat(65) }, /flavor/],
  ])('rejects %s', (_name, patch, pattern) => {
    expect(() => normalizeRuntimeInput(validInput(patch) as never)).toThrow(pattern as RegExp)
  })

  it('raises INVALID_INPUT runtime errors the wire layer can map', () => {
    try {
      normalizeRuntimeInput(validInput({ id: 'Nope' }) as never)
      expect.unreachable('must throw')
    } catch (error) {
      expect(isRuntimeError(error, 'INVALID_INPUT')).toBe(true)
    }
  })
})

describe('definitionOf', () => {
  const entry: RuntimeConfigEntry = {
    id: 'devin',
    displayName: 'Devin',
    command: '/usr/bin/devin',
    args: ['acp'],
    env: { TOKEN: 'secret' },
    envPolicy: 'inherit',
    passEnv: ['HTTP_PROXY'],
    flavor: 'devin',
    enabled: true,
    models: ['swe-2'],
    runtimeOptions: { feature: true },
    createdAt: 1,
    updatedAt: 2,
    revision: 3,
  }

  it('maps the persisted entry onto the contract AgentDefinition', () => {
    expect(definitionOf(entry)).toEqual({
      id: 'devin',
      displayName: 'Devin',
      runtimeId: 'acp',
      launch: {
        command: '/usr/bin/devin',
        args: ['acp'],
        envPolicy: 'inherit',
        passEnv: ['HTTP_PROXY'],
        env: { TOKEN: 'secret' },
      },
      flavor: 'devin',
      runtimeOptions: { feature: true },
    })
  })

  it('omits empty env and absent optional fields', () => {
    const definition = definitionOf({
      ...entry,
      env: {},
      envPolicy: 'minimal',
      passEnv: [],
      flavor: undefined,
      runtimeOptions: undefined,
    })
    expect(definition.launch.env).toBeUndefined()
    expect(definition.launch.passEnv).toBeUndefined()
    expect(definition.launch.envPolicy).toBe('minimal')
    expect(definition.flavor).toBeUndefined()
    expect(definition.runtimeOptions).toBeUndefined()
  })
})

/** In-memory stand-in for one opened storage domain. */
function fakeDomain() {
  const records = new Map<string, RuntimeConfigEntry>()
  let closed = 0
  const table = {
    get: (key: string) => records.get(key),
    entries: () => records.entries(),
    put: async (key: string, value: RuntimeConfigEntry) => {
      records.set(key, value)
    },
    delete: async (key: string) => {
      records.delete(key)
    },
  }
  const domain = {
    name: 'fake-native',
    table: () => table,
    close: async () => {
      closed += 1
    },
  }
  return { domain: domain as unknown as Domain<never>, records, closed: () => closed }
}

describe('RuntimeConfigStore', () => {
  it('preserves bracketed Claude model IDs across save and reload', async () => {
    const { domain } = fakeDomain()
    const models = ['default', 'deepseek-flash', 'deepseek-flash[1m]', 'opus[1M]', 'a'.repeat(116) + '[1m]']
    await new RuntimeConfigStore(domain).upsert(validInput({ id: 'claude-code', models }))
    expect((await new RuntimeConfigStore(domain).get('claude-code'))?.models).toEqual(models)
  })

  it('creates, lists in id order, updates with revision checks, and deletes', async () => {
    const { domain } = fakeDomain()
    const store = new RuntimeConfigStore(domain)
    const devin = await store.upsert(validInput())
    await store.upsert(validInput({ id: 'agy', displayName: 'Agy', models: [] }))
    expect((await store.list()).map((entry) => entry.id)).toEqual(['agy', 'devin'])
    expect(devin.revision).toBe(0)
    expect(await store.get('devin')).toMatchObject({ displayName: 'Devin', enabled: true })

    const updated = await store.upsert(validInput({ displayName: 'Devin 2', enabled: false }) as never, 0)
    expect(updated).toMatchObject({ displayName: 'Devin 2', enabled: false, revision: 1 })
    expect(updated.createdAt).toBe(devin.createdAt)

    const toggled = await store.setEnabled('devin', true)
    expect(toggled).toMatchObject({ enabled: true, revision: 2 })

    await store.delete('devin', 2)
    expect(await store.get('devin')).toBeUndefined()
    expect((await store.list()).map((entry) => entry.id)).toEqual(['agy'])
  })

  it('persists reasoning metadata and preserves it across enable toggles', async () => {
    const { domain } = fakeDomain()
    const store = new RuntimeConfigStore(domain)
    const reasoning = { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }
    await store.upsert(validInput({ reasoning }) as never)
    expect((await store.get('devin'))?.reasoning).toEqual(reasoning)
    const toggled = await store.setEnabled('devin', false)
    expect(toggled.reasoning).toEqual(reasoning)
  })

  it('rejects duplicate creates and stale updates with CONFLICT', async () => {
    const { domain } = fakeDomain()
    const store = new RuntimeConfigStore(domain)
    await store.upsert(validInput())
    await expect(store.upsert(validInput())).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(store.upsert(validInput({ displayName: 'Other' }) as never, 99)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
  })

  it('reports NOT_FOUND for unknown ids and CONFLICT for stale deletes', async () => {
    const { domain } = fakeDomain()
    const store = new RuntimeConfigStore(domain)
    await expect(store.setEnabled('missing', true)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await store.upsert(validInput())
    await expect(store.delete('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(store.delete('devin', 9)).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('closes the underlying domain exactly once', async () => {
    const { domain, closed } = fakeDomain()
    const store = new RuntimeConfigStore(domain)
    await store.close()
    expect(closed()).toBe(1)
  })
})
