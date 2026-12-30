/**
 * Unit tests for the virtual model LlmAdapter: routes, model listing, and the
 * fail-closed stream that makes the virtual provider a routing label only.
 */

import { describe, expect, it } from 'vitest'
import { isRuntimeError } from '@dsh-ear/contracts'
import { createVirtualModelAdapter } from '../../src/native/virtual-models.ts'

const ROUTES = [
  { providerId: 'devin', displayName: 'Devin', models: ['swe-2', 'swe-1.6'] },
  { providerId: 'agy', displayName: 'Agy', models: ['m1'] },
]

describe('VirtualModelAdapter', () => {
  it('reports provider metadata, models, and exact model resolution', async () => {
    const adapter = await createVirtualModelAdapter(ROUTES)
    expect(adapter.providerInfo('devin')).toEqual({ id: 'devin', name: 'Devin' })
    expect(await adapter.listModels('devin')).toEqual([
      { provider: 'devin', id: 'swe-2', name: 'swe-2' },
      { provider: 'devin', id: 'swe-1.6', name: 'swe-1.6' },
    ])
    expect(await adapter.resolveModel('devin', 'swe-2')).toEqual({
      provider: 'devin',
      id: 'swe-2',
      name: 'swe-2',
    })
  })

  it('exposes discovered reasoning levels on exact model resolution', async () => {
    const adapter = await createVirtualModelAdapter([
      {
        providerId: 'agy',
        displayName: 'Antigravity',
        models: ['gemini-4'],
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High', description: 'More thinking' },
          ],
          defaultEffort: 'high',
        },
      },
    ])
    const resolved = await adapter.resolveModel('agy', 'gemini-4')
    expect(resolved.reasoning?.efforts.map((effort) => effort.id)).toEqual(['low', 'high'])
    expect(resolved.reasoning?.efforts[1]).toMatchObject({ name: 'High', description: 'More thinking' })
    expect(resolved.reasoning?.defaultEffort).toBe('high')
    // A route without discovery keeps the Effort row hidden.
    const plain = await createVirtualModelAdapter(ROUTES)
    expect((await plain.resolveModel('devin', 'swe-2')).reasoning).toBeUndefined()
  })

  it('returns empty listings for unknown providers and refuses unknown routes/models', async () => {
    const adapter = await createVirtualModelAdapter(ROUTES)
    expect(await adapter.listModels('nope')).toEqual([])
    expect(() => adapter.providerInfo('nope')).toThrow(/unknown virtual provider/)
    await expect(adapter.resolveModel('devin', 'nope')).rejects.toThrow(/not declared/)
    await expect(adapter.resolveModel('nope', 'm1')).rejects.toThrow(/not declared/)
  })

  it('streams nothing and fails closed — never proxies the harness', async () => {
    const adapter = await createVirtualModelAdapter(ROUTES)
    const stream = adapter.stream({} as never)
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toSatisfy((error: unknown) =>
      isRuntimeError(error, 'UNSUPPORTED'),
    )
  })

  it('replaces routes atomically through setRoutes', async () => {
    const adapter = await createVirtualModelAdapter(ROUTES)
    adapter.setRoutes([{ providerId: 'devin', displayName: 'Devin 2', models: ['swe-3'] }])
    expect(adapter.getRoutes()).toEqual([{ providerId: 'devin', displayName: 'Devin 2', models: ['swe-3'] }])
    expect(adapter.routeOf('devin')?.models).toEqual(['swe-3'])
    expect(adapter.routeOf('agy')).toBeUndefined()
  })
})
