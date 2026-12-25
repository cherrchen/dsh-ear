/**
 * Unit tests for the composition root (`src/service.ts`): cordis config
 * schema, the `inject` declaration, and `apply()` wiring — runtime service
 * provided as `externalAgentRuntime`, the DSH integration and Remote
 * services mounted as plugin rows, and ordered teardown.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { brandId } from '@dsh-ear/contracts'
import type { AgentDefinition, AgentDefinitionId } from '@dsh-ear/contracts'
import { Config, apply, createAcpModelDiscovery, inject } from '../src/service.ts'
import * as distribution from '../src/distribution.ts'
import {
  DshIntegrationService,
  ExternalAgentNativeService,
  ExternalAgentRuntimeRemoteService,
} from '@dsh-ear/adapter-dsh'

// ---------------------------------------------------------------------------
// Minimal cordis context: enough for apply() — effect tracking, provide,
// plugin recording, logger, and a storageDomain stub for openBindingStore.
// ---------------------------------------------------------------------------

interface FakeFiber {
  readonly ctx: Context
  dispose(): Promise<void>
  readonly disposed: { count: number }
  then?(onFulfilled: (value: unknown) => unknown, onRejected: (reason: unknown) => unknown): Promise<unknown>
}

interface FakePluginContextOptions {
  /** Make the n-th `ctx.plugin` fiber reject when awaited (1-based mount order). */
  readonly failPluginAt?: number
  /** Make every fiber `dispose()` and the domain `close()` reject. */
  readonly rejectTeardown?: boolean
}

function createFakePluginContext(options: FakePluginContextOptions = {}) {
  const plugins: { plugin: unknown; config: unknown; fiber: FakeFiber }[] = []
  const provided = new Map<string, unknown>()
  const effects: (() => unknown)[] = []
  const pending: Promise<unknown>[] = []
  const order: string[] = []
  const domainClosed = { count: 0 }
  const table = new Map<unknown, unknown>()
  const fakeDomain = {
    table: () => ({
      get: (key: unknown) => table.get(key),
      put: async (key: unknown, value: unknown) => {
        table.set(key, value)
      },
      entries: () => table.entries(),
    }),
    async close() {
      domainClosed.count += 1
      order.push('domain')
      if (options.rejectTeardown) throw new Error('domain close failed')
    },
  }
  const ctx = {
    get: (name: string) => provided.get(name),
    logger: (scope = '') => ({
      scope,
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    }),
    on: () => () => {},
    provide(name: string, value: unknown) {
      provided.set(name, value)
      ;(ctx as unknown as Record<string, unknown>)[name] = value
      return () => provided.delete(name)
    },
    reflect: {
      provide(name: string, value: unknown) {
        provided.set(name, value)
        ;(ctx as unknown as Record<string, unknown>)[name] = value
        return () => provided.delete(name)
      },
    },
    plugin(plugin: unknown, config?: unknown) {
      const index = plugins.length + 1
      const disposed = { count: 0 }
      const mountError = options.failPluginAt === index ? new Error('plugin mount failed') : undefined
      const fiber: FakeFiber = {
        ctx: ctx as unknown as Context,
        disposed,
        ...(mountError === undefined
          ? {}
          : {
              then(onFulfilled: (value: unknown) => unknown, onRejected: (reason: unknown) => unknown) {
                return Promise.reject(mountError).then(onFulfilled, onRejected)
              },
            }),
        async dispose() {
          disposed.count += 1
          order.push(`plugin:${index}`)
          if (options.rejectTeardown) throw new Error('fiber dispose failed')
        },
      }
      plugins.push({ plugin, config, fiber })
      return fiber
    },
    effect(execute: () => unknown) {
      const result = execute()
      const track = async () => {
        const disposer = await result
        if (typeof disposer === 'function') effects.push(disposer as () => unknown)
        return disposer
      }
      pending.push(track())
      return { dispose: track }
    },
    storageDomain: {
      async open() {
        return fakeDomain
      },
    },
  }
  return {
    ctx: ctx as unknown as Context,
    plugins,
    provided,
    effects,
    pending,
    order,
    domainClosed,
    table,
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe('service Config schema', () => {
  it('defaults only an omitted row config to an empty object', () => {
    expect(Config.parse(undefined)).toEqual({})
    expect(() => Config.parse(null)).toThrow()
    expect(() => Config.parse([])).toThrow()
  })

  it('accepts an empty config and a full agent entry', () => {
    expect(Config.parse({})).toEqual({})
    const parsed = Config.parse({
      agents: [
        {
          id: 'devin',
          displayName: 'Devin',
          command: 'devin',
          args: ['acp'],
          env: { FOO: 'bar' },
          envPolicy: 'inherit',
          passEnv: ['HTTP_PROXY'],
          flavor: 'codex',
          hostCapabilities: { fileSystem: true },
          runtimeOptions: { nested: { a: 1 } },
          models: ['swe-2', 'swe-1.6'],
          enabled: false,
        },
      ],
    })
    expect(parsed.agents).toHaveLength(1)
    expect(parsed.agents?.[0]?.id).toBe('devin')
    expect(parsed.agents?.[0]?.models).toEqual(['swe-2', 'swe-1.6'])
    expect(parsed.agents?.[0]?.envPolicy).toBe('inherit')
    expect(parsed.agents?.[0]?.passEnv).toEqual(['HTTP_PROXY'])
    expect(parsed.agents?.[0]?.enabled).toBe(false)
  })

  it('rejects unknown keys and missing required fields', () => {
    expect(() => Config.parse({ agents: [{ id: 'x' }] })).toThrow()
    expect(() => Config.parse({ bogus: true })).toThrow()
    expect(() => Config.parse({ agents: [{ id: 'x', command: 'c', extra: 1 }] })).toThrow()
    expect(() =>
      Config.parse({ agents: [{ id: 'x', command: 'c', hostCapabilities: { bogus: true } }] }),
    ).toThrow()
  })

  it('declares the compat gate and storage as required injections', () => {
    expect(inject).toEqual(['externalAgentRuntimeCompat', 'storageDomain'])
  })
})

describe('apply()', () => {
  it('resolves config previews, registry refreshes and draft discovery like runtime launches', async () => {
    const fake = createFakePluginContext()
    const script = '/adapter path/index.js'
    const resolver = vi
      .spyOn(distribution, 'resolveHarnessLaunch')
      .mockImplementation((launch) =>
        launch.command === 'codex-acp'
          ? { ...launch, command: process.execPath, args: [script, ...launch.args] }
          : launch,
      )
    try {
      apply(fake.ctx, { agents: [{ id: 'alias', command: 'codex-acp' }] })
      await settle()
      const runtime = fake.provided.get('externalAgentRuntime') as { listAgents(): AgentDefinition[] }
      const native = fake.plugins[2]?.config as {
        configured: { definition: AgentDefinition }[]
        onDefinitionsChanged(next: AgentDefinition[]): void
      }
      const expected = { command: process.execPath, args: [script] }
      const preview = native.configured[0]!.definition
      expect(preview.launch).toMatchObject(expected)
      expect(runtime.listAgents()[0]?.launch).toMatchObject(expected)
      const saved = { ...preview, launch: { command: 'codex-acp', args: ['--flag'] } }
      native.onDefinitionsChanged([saved])
      expect(runtime.listAgents()[0]?.launch).toEqual({ ...expected, args: [script, '--flag'] })
      const connect = vi.fn().mockRejectedValue(new Error('stop before handshake'))
      const discover = createAcpModelDiscovery({}, () => ({ connect }))
      await expect(discover(saved, new AbortController().signal)).rejects.toThrow('stop before handshake')
      expect(connect.mock.calls[0]?.[0]).toEqual(runtime.listAgents()[0])
      expect(saved.launch.command).toBe('codex-acp')
    } finally {
      resolver.mockRestore()
      await fake.effects.at(-1)?.()
    }
  })

  it('provides the runtime service and mounts the integration and remote rows', async () => {
    const fake = createFakePluginContext()
    apply(fake.ctx, {
      agents: [
        {
          id: 'devin',
          command: 'devin',
          args: ['acp'],
          env: { TOKEN: 'x' },
          envPolicy: 'inherit',
          passEnv: ['HTTP_PROXY'],
          flavor: 'codex',
          runtimeOptions: { nested: { a: 1 } },
          models: ['fast', 'smart'],
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High', description: 'More thinking' },
            ],
            defaultEffort: 'high',
          },
        },
        {
          id: 'agy',
          command: '/opt/agy',
          hostCapabilities: { fileSystem: true },
        },
        { id: 'kimi', command: 'kimi', hostCapabilities: { terminal: true } },
      ],
    })
    await settle()

    const runtime = fake.provided.get('externalAgentRuntime') as {
      listAgents(): readonly AgentDefinition[]
      dispose(): Promise<void>
    }
    expect(runtime).toBeDefined()
    expect(fake.ctx).toHaveProperty('externalAgentRuntime')

    const definitions = runtime.listAgents()
    expect(definitions.map((definition) => definition.id)).toEqual(['devin', 'agy', 'kimi'])
    // displayName defaults to id; launch/env/hostCapabilities map through.
    expect(definitions[1]?.displayName).toBe('agy')
    expect(definitions[0]?.launch).toEqual({
      command: 'devin',
      args: ['acp'],
      envPolicy: 'inherit',
      passEnv: ['HTTP_PROXY'],
      env: { TOKEN: 'x' },
    })
    // Absent policy fields resolve to the minimal default (ADR-0010).
    expect(definitions[2]?.launch).toEqual({ command: 'kimi', args: [], envPolicy: 'minimal' })
    expect(definitions[0]?.runtimeId).toBe('acp')
    expect(definitions[0]?.flavor).toBe('codex')
    expect(definitions[0]?.runtimeOptions).toEqual({ nested: { a: 1 } })
    expect(definitions[1]?.hostCapabilities).toEqual({ fileSystem: true })
    expect(definitions[2]?.hostCapabilities).toEqual({ terminal: true })

    expect(fake.plugins).toHaveLength(3)
    expect(fake.plugins[0]?.plugin).toBe(DshIntegrationService)
    expect(fake.plugins[1]?.plugin).toBe(ExternalAgentRuntimeRemoteService)
    expect(fake.plugins[2]?.plugin).toBe(ExternalAgentNativeService)
    const integrationConfig = fake.plugins[0]?.config as { runtime: unknown; bindings: { store: unknown } }
    expect(integrationConfig.runtime).toBe(runtime)
    expect(integrationConfig.bindings.store).toBeDefined()
    const nativeConfig = fake.plugins[2]?.config as {
      store: unknown
      configured: readonly { definition: AgentDefinition; models: readonly string[] }[]
      discoverModels: unknown
      knownHarnesses: readonly { id: string; command: string; args: readonly string[] }[]
    }
    expect(nativeConfig.store).toBeDefined()
    expect(nativeConfig.configured.map((entry) => String(entry.definition.id))).toEqual([
      'devin',
      'agy',
      'kimi',
    ])
    // Declared reasoning levels reach the runtime route in contract shape
    // (no `undefined` optional properties); absent declarations stay absent.
    expect(nativeConfig.configured[0]).toMatchObject({
      models: ['fast', 'smart'],
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High', description: 'More thinking' },
        ],
        defaultEffort: 'high',
      },
    })
    expect(
      (nativeConfig.configured[0] as { reasoning?: { efforts: readonly object[] } }).reasoning?.efforts[0],
    ).not.toHaveProperty('description')
    expect(nativeConfig.configured[1]).not.toHaveProperty('reasoning')
    expect(nativeConfig.discoverModels).toBeTypeOf('function')
    // The product catalog is what the Settings dropdown offers after detection.
    expect(nativeConfig.knownHarnesses.map((entry) => entry.id)).toEqual([
      'devin',
      'opencode',
      'agy',
      'gemini',
      'claude-code',
      'codex',
      'kimi',
      'minimax',
      'omp',
      'pi',
      'zcode',
    ])
  })

  it('rejects probeAgent for an agent id absent from the config', async () => {
    const fake = createFakePluginContext()
    apply(fake.ctx, { agents: [] })
    await settle()
    const runtime = fake.provided.get('externalAgentRuntime') as {
      probeAgent(id: unknown): Promise<unknown>
    }
    await expect(runtime.probeAgent(brandId<AgentDefinitionId>('missing'))).rejects.toThrow(
      'unknown agent definition',
    )
    await fake.effects.at(-1)?.()
  })

  it('mounts with no agents configured (agents absent, not just empty)', async () => {
    const fake = createFakePluginContext()
    apply(fake.ctx, {})
    await settle()
    const runtime = fake.provided.get('externalAgentRuntime') as {
      listAgents(): readonly AgentDefinition[]
    }
    expect(runtime.listAgents()).toEqual([])
    await fake.effects.at(-1)?.()
  })

  it('tears down in order: integration, remote, runtime, then the binding domain', async () => {
    const fake = createFakePluginContext()
    apply(fake.ctx, { agents: [] })
    await settle()
    const cleanup = fake.effects.at(-1)
    expect(cleanup).toBeDefined()
    await cleanup?.()

    for (const { fiber } of fake.plugins) {
      expect(fiber.disposed.count).toBe(1)
    }
    // Two storage domains: the binding domain and the runtime-config domain.
    expect(fake.domainClosed.count).toBe(2)
    expect(fake.order).toEqual(['plugin:3', 'plugin:1', 'plugin:2', 'domain', 'domain'])
  })

  it('disposes every mounted row and rethrows when a plugin fails to mount', async () => {
    const fake = createFakePluginContext({
      failPluginAt: 2,
      rejectTeardown: true,
    })
    apply(fake.ctx, { agents: [] })

    // The remote row's fiber rejects on await; the catch path must still run
    // every disposer (each individually allowed to fail) before rethrowing.
    await expect(fake.pending[0]).rejects.toThrow('plugin mount failed')

    for (const { fiber } of fake.plugins) {
      expect(fiber.disposed.count).toBe(1)
    }
    expect(fake.domainClosed.count).toBe(2)
    expect(fake.order).toEqual(['plugin:3', 'plugin:1', 'plugin:2', 'domain', 'domain'])
  })
})

describe('createAcpModelDiscovery', () => {
  const host = {
    clock: { now: () => 0 },
    ids: { mint: (prefix: string) => `${prefix}-1` },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  }

  function runtimePort(options: {
    configOptions?: {
      id: string
      category?: string
      currentValue?: string
      values: { value: string; name?: string; description?: string }[]
    }[]
    failConnect?: boolean
    failCreate?: boolean
  }) {
    const calls = { connect: 0, create: 0, sessionClose: 0, connectionClose: 0 }
    const port = {
      id: 'acp',
      async connect() {
        calls.connect += 1
        if (options.failConnect === true) throw new Error('handshake refused')
        return {
          capabilities: {},
          resumeStrategy: 'resume',
          async createSession() {
            calls.create += 1
            if (options.failCreate === true) throw new Error('session/new refused')
            return {
              externalSessionId: 'ext-1',
              capabilities: {},
              configOptions: options.configOptions ?? [],
              prompt: async () => ({ kind: 'completed' }),
              setConfigOption: async () => [],
              async close() {
                calls.sessionClose += 1
              },
            }
          },
          async resumeSession() {
            throw new Error('not used')
          },
          onClosed: () => () => {},
          async close() {
            calls.connectionClose += 1
          },
        }
      },
    }
    return { port: port as never, calls }
  }

  it('reads the harness model config option values through a probe session', async () => {
    const { port, calls } = runtimePort({
      configOptions: [
        {
          id: 'model',
          category: 'model',
          values: [{ value: 'fast' }, { value: 'smart' }],
        },
        { id: 'verbose', values: [{ value: 'true' }] },
      ],
    })
    const discover = createAcpModelDiscovery(host, () => port)
    const result = await discover(
      {
        id: 'devin' as never,
        displayName: 'Devin',
        runtimeId: 'acp' as never,
        launch: { command: 'devin', args: [] },
      },
      new AbortController().signal,
    )
    expect(result.models).toEqual(['fast', 'smart'])
    expect(result.reasoning).toBeUndefined()
    expect(result.notes.join(' ')).toContain('no reasoning levels')
    expect(calls).toEqual({ connect: 1, create: 1, sessionClose: 1, connectionClose: 1 })
  })

  it('reports reasoning levels from the harness thought_level option', async () => {
    const { port } = runtimePort({
      configOptions: [
        { id: 'model', category: 'model', values: [{ value: 'swe-2', name: 'SWE 2' }] },
        {
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'high',
          values: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High', description: 'More thinking' },
          ],
        },
      ],
    })
    const discover = createAcpModelDiscovery(host, () => port)
    const result = await discover(
      {
        id: 'devin' as never,
        displayName: 'Devin',
        runtimeId: 'acp' as never,
        launch: { command: 'devin', args: [] },
      },
      new AbortController().signal,
    )
    expect(result.models).toEqual(['swe-2'])
    expect(result.reasoning).toEqual({
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'high', name: 'High', description: 'More thinking' },
      ],
      defaultEffort: 'high',
    })
    expect(result.notes).toEqual([])
  })

  it('waits for asynchronously listed models before reporting the catalog', async () => {
    const options: {
      id: string
      category?: string
      currentValue?: string
      values: { value: string; name?: string }[]
    }[] = [{ id: 'model', category: 'model', currentValue: '', values: [] }]
    const { port } = runtimePort({ configOptions: options })
    const discover = createAcpModelDiscovery(host, () => port)
    const pending = discover(
      {
        id: 'devin' as never,
        displayName: 'Devin',
        runtimeId: 'acp' as never,
        launch: { command: 'devin', args: [] },
      },
      new AbortController().signal,
    )
    setTimeout(() => {
      options[0]!.values = [{ value: 'fast', name: 'Fast' }]
    }, 20)
    await expect(pending).resolves.toMatchObject({ models: ['fast'] })
  })

  it('stops waiting and reports an empty catalog when no model ever appears', async () => {
    const { port } = runtimePort({
      configOptions: [{ id: 'model', category: 'model', currentValue: '', values: [] }],
    })
    const discover = createAcpModelDiscovery(host, () => port)
    vi.useFakeTimers()
    try {
      const pending = discover(
        {
          id: 'devin' as never,
          displayName: 'Devin',
          runtimeId: 'acp' as never,
          launch: { command: 'devin', args: [] },
        },
        new AbortController().signal,
      )
      await vi.advanceTimersByTimeAsync(6_000)
      const result = await pending
      expect(result.models).toEqual([])
      expect(result.notes.join(' ')).toContain('listed no models')
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports manual declaration when the harness advertises no model option', async () => {
    const { port } = runtimePort({ configOptions: [{ id: 'verbose', values: [{ value: 'true' }] }] })
    const discover = createAcpModelDiscovery(host, () => port)
    const result = await discover(
      {
        id: 'devin' as never,
        displayName: 'Devin',
        runtimeId: 'acp' as never,
        launch: { command: 'devin', args: [] },
      },
      new AbortController().signal,
    )
    expect(result.models).toEqual([])
    expect(result.notes.join(' ')).toContain('advertises no model config option')
  })

  it('closes the connection when the probe session cannot be created', async () => {
    const { port, calls } = runtimePort({ failCreate: true })
    const discover = createAcpModelDiscovery(host, () => port)
    await expect(
      discover(
        {
          id: 'devin' as never,
          displayName: 'Devin',
          runtimeId: 'acp' as never,
          launch: { command: 'devin', args: [] },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('session/new refused')
    expect(calls.connectionClose).toBe(1)
  })

  it('propagates a failed handshake', async () => {
    const { port } = runtimePort({ failConnect: true })
    const discover = createAcpModelDiscovery(host, () => port)
    await expect(
      discover(
        {
          id: 'devin' as never,
          displayName: 'Devin',
          runtimeId: 'acp' as never,
          launch: { command: 'devin', args: [] },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('handshake refused')
  })
})
