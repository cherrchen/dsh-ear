import { describe, expect, it, vi } from 'vitest'
import { installBlankReuseGuard } from '../../src/lifecycle/blank-reuse.ts'

class Controller {
  readonly workspace = 'work'

  async create(request: { sessionId?: string }) {
    return { ...request, workspace: this.workspace }
  }
}

describe('workspace blank reuse guard teardown', () => {
  it('restores inheritance when Cordis returns a different proxy on each method read', async () => {
    const controller = new Proxy(new Controller(), {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        return key === 'create' ? new Proxy(value, {}) : value
      },
    })
    const get = vi.fn(async () => undefined)
    const request = { sessionId: 'native' }
    for (let i = 0; i < 2; i++) {
      const dispose = installBlankReuseGuard({ get: () => controller }, { get })
      await controller.create(request)
      dispose()
      expect(Object.hasOwn(controller, 'create')).toBe(false)
      await expect(controller.create(request)).resolves.toEqual({ ...request, workspace: 'work' })
    }
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('retires a captured guard without overwriting another plugin or masking live errors', async () => {
    const controller = new Controller()
    const get = vi.fn(async () => {
      throw new Error('unavailable binding store')
    })
    const dispose = installBlankReuseGuard({ get: () => controller }, { get })
    const captured = controller.create
    const later = vi.fn((request: { sessionId?: string }) => captured.call(controller, request))
    controller.create = later
    const request = { sessionId: 'native' }
    await expect(controller.create(request)).rejects.toThrow('unavailable binding store')
    dispose()
    expect(controller.create).toBe(later)
    await expect(controller.create(request)).resolves.toEqual({ ...request, workspace: 'work' })
    expect(get).toHaveBeenCalledTimes(1)
  })
})
