/**
 * `dsh-ear-service`: the plugin's composition root.
 *
 * This row wires the whole integration together:
 *
 * ```text
 * cordis config (agents[]) ─▶ AgentDefinitionSource
 * ctx.storageDomain ───────▶ openBindingStore ──▶ BindingStore (optimistic revision)
 * createAcpRuntime() ──────▶ AgentRuntimePort ('acp')
 * createRuntimeService ────▶ ctx.externalAgentRuntime (RuntimeService)
 * DshIntegrationService ───▶ external sessions as native DSH agents (ADR-0004)
 * ExternalAgentRuntimeRemoteService ─▶ the `externalAgentRuntime` Remote namespace
 * ```
 *
 * It injects `externalAgentRuntimeCompat` and `storageDomain`, so on a refused
 * installation — or a composition with no durable storage — the row simply does
 * not start and the bundle degrades to "plugin not installed".
 *
 * @module dsh-ear/service
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { brandId } from '@dsh-ear/contracts'
import type {
  AgentDefinition,
  AgentDefinitionId,
  HostCapabilityOptIn,
  JsonObject,
  RuntimeId,
} from '@dsh-ear/contracts'
import { createRuntimeService } from '@dsh-ear/core'
import type { AgentDefinitionSource, AgentRuntimePort, HostServices, Logger } from '@dsh-ear/core'
import { createAcpRuntime } from '@dsh-ear/adapter-acp'
import { createMcpToolExposure } from '@dsh-ear/tool-bridge-mcp'
import {
  DshIntegrationService,
  ExternalAgentNativeService,
  ExternalAgentRuntimeRemoteService,
  definitionOf,
  openBindingStore,
  openRuntimeConfigStore,
} from '@dsh-ear/adapter-dsh'
import type { ConfiguredRuntime } from '@dsh-ear/adapter-dsh'
import { createSchemaValidator } from './schema-validator.ts'
import { KNOWN_HARNESSES } from './known-harnesses.ts'

/** Host capabilities one agent definition may opt in to (AD-05, default off). */
const hostCapabilitiesSchema = z
  .object({
    fileSystem: z.boolean().optional(),
    terminal: z.boolean().optional(),
  })
  .strict()

/** One configured external agent (a launch spec plus protocol selection). */
const agentDefinitionSchema = z
  .object({
    /** Stable id other config and bindings refer to. */
    id: z.string().min(1),
    /** Display name; defaults to `id`. */
    displayName: z.string().min(1).optional(),
    /** Executable name or absolute path of the harness. */
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    /**
     * Environment variables ADDED to the inherited environment. Values are
     * user configuration and may be sensitive: they are never logged.
     */
    env: z.record(z.string(), z.string()).optional(),
    /**
     * Environment inheritance policy (ADR-0010). Defaults to `minimal`: the
     * harness gets only system base variables, `passEnv`, and `env`.
     * `inherit` must be requested explicitly.
     */
    envPolicy: z.enum(['inherit', 'minimal']).optional(),
    /** Host variable NAMES passed through under `minimal` (values stay on the Host). */
    passEnv: z
      .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/))
      .max(128)
      .optional(),
    /** Optional runtime compatibility flavor (e.g. `codex`, `claude-code`). */
    flavor: z.string().min(1).optional(),
    hostCapabilities: hostCapabilitiesSchema.optional(),
    /** Runtime-specific options interpreted only by the selected runtime. */
    runtimeOptions: z.record(z.string(), z.unknown()).optional(),
    /**
     * Declared virtual model ids (Phase B). When non-empty and the runtime is
     * enabled, `<id>/<model>` appears in the native model picker and a native
     * blank Session that selects it is promoted to an external session.
     */
    models: z.array(z.string().min(1)).optional(),
    /** Whether this runtime is offered in the native model picker (default true). */
    enabled: z.boolean().optional(),
  })
  .strict()

/** The service row's cordis config. */
export const Config = z
  .object({
    agents: z.array(agentDefinitionSchema).optional(),
  })
  .strict()
  .default({})

/** Parsed service config. */
export type ServiceConfig = z.infer<typeof Config>

/** This row needs the compat verdict and durable storage to exist at all. */
export const inject = ['externalAgentRuntimeCompat', 'storageDomain']

/**
 * Mount the composition: runtime service, DSH integration, Remote namespace.
 * @param ctx - the row's context.
 * @param config - the row's validated config.
 */
export function apply(ctx: Context, config: ServiceConfig): void {
  const configured: ConfiguredRuntime[] = (config.agents ?? []).map(toConfiguredRuntime)
  const host = createHostServices(ctx)

  ctx.effect(async () => {
    const bindings = await openBindingStore(ctx)
    // Native session integration: the GUI-managed runtime registry lives in
    // its own storage domain; the core definition source reads the merged
    // (config + registry) cache and is refreshed after every registry change.
    const runtimeConfig = await openRuntimeConfigStore(ctx)
    let definitions = new Map<string, AgentDefinition>(
      configured.map((entry) => [String(entry.definition.id), entry.definition]),
    )
    for (const entry of await runtimeConfig.store.list()) {
      definitions.set(entry.id, definitionOf(entry))
    }
    const agentSource: AgentDefinitionSource = {
      list: () => [...definitions.values()],
      get: (id) => definitions.get(String(id)),
    }
    const runtime = createRuntimeService({
      runtimes: [createAcpRuntime()],
      agents: agentSource,
      bindings: bindings.store,
      host,
      schemaValidator: createSchemaValidator(),
      // The MCP bridge publishes session-scoped tool endpoints; with zero
      // attached tools the core never calls open(), so nothing is injected.
      toolExposure: createMcpToolExposure(),
    })
    ctx.provide('externalAgentRuntime', runtime)
    const integration = ctx.plugin(DshIntegrationService, {
      runtime,
      bindings,
      // Resolved lazily: the native service starts after this row and owns
      // the declared virtual model ids the ExternalAgent accepts.
      declaredModels: (providerId) => ctx.get('externalAgentNative')?.declaredModels(providerId),
    })
    const remote = ctx.plugin(ExternalAgentRuntimeRemoteService)
    const native = ctx.plugin(ExternalAgentNativeService, {
      store: runtimeConfig.store,
      configured,
      discoverModels: createAcpModelDiscovery(host),
      knownHarnesses: KNOWN_HARNESSES,
      onDefinitionsChanged: (next) => {
        definitions = new Map(next.map((definition) => [String(definition.id), definition]))
      },
    })
    try {
      // Settling here means the eager lazy re-registration pass has at
      // least been scheduled; per-binding failures are isolated inside it.
      await integration
      await remote
      await native
    } catch (error: unknown) {
      await native.dispose().catch(() => {})
      await integration.dispose().catch(() => {})
      await remote.dispose().catch(() => {})
      await runtime.dispose().catch(() => {})
      await bindings.close().catch(() => {})
      await runtimeConfig.close().catch(() => {})
      throw error
    }
    return async () => {
      // Ordered teardown: stop native promotion/listening first, then the
      // integration detaches every live external agent, the runtime releases
      // what remains, and only then do the durable stores close.
      await native.dispose()
      await integration.dispose()
      await remote.dispose()
      await runtime.dispose()
      await bindings.close()
      await runtimeConfig.close()
    }
  }, 'externalAgentRuntime composition')
}

/** Map one config entry plus its virtual-model declaration onto a runtime. */
function toConfiguredRuntime(entry: z.infer<typeof agentDefinitionSchema>): ConfiguredRuntime {
  return {
    definition: toAgentDefinition(entry),
    models: entry.models ?? [],
    enabled: entry.enabled ?? true,
  }
}

/** Discovery result shape. Kept local (not imported from a workspace package)
 * so `lib/types/service.d.ts` stays free of `@dsh-ear/*` imports — the packed
 * tarball must be self-contained (pack:check). */
export interface AcpModelDiscoveryResult {
  readonly models: readonly string[]
  readonly notes: readonly string[]
}

/**
 * Discover a harness's own model values through a short-lived ACP probe
 * session: connect, `session/new`, read the `model` config option values,
 * close everything. No DSH session, binding, or persisted record is created.
 *
 * Types are structural on purpose: the exported signature must not leak
 * workspace-package types into the packed declarations.
 * @param host - host services the ACP runtime expects (no filesystem/terminal
 *   capabilities are advertised during discovery).
 */
export function createAcpModelDiscovery(
  host: object,
  createRuntime: () => object = createAcpRuntime,
): (definition: object, signal: AbortSignal) => Promise<AcpModelDiscoveryResult> {
  return async (definition, signal) => {
    const runtime = createRuntime() as unknown as AgentRuntimePort
    const hostServices = host as HostServices
    const target = definition as AgentDefinition
    let connection: Awaited<ReturnType<typeof runtime.connect>> | undefined
    try {
      connection = await runtime.connect(target, hostServices, signal)
      const session = await connection.createSession({
        cwd: process.cwd(),
        toolEndpoints: [],
        sink: {
          emit() {
            // Discovery ignores harness output by design.
          },
          async requestPermission() {
            return { kind: 'cancelled' }
          },
        },
        signal,
      })
      try {
        const option = session.configOptions.find(
          (candidate) => candidate.category === 'model' || candidate.id === 'model',
        )
        const models = option === undefined ? [] : option.values.map((value) => value.value)
        return {
          models,
          notes:
            option === undefined
              ? ['the harness advertises no model config option; declare model ids manually']
              : [],
        }
      } finally {
        await session.close().catch(() => {})
      }
    } finally {
      await connection?.close().catch(() => {})
    }
  }
}

/** Map one config entry onto the contract's {@link AgentDefinition}. */
function toAgentDefinition(entry: z.infer<typeof agentDefinitionSchema>): AgentDefinition {
  const hostCapabilities = toHostCapabilities(entry.hostCapabilities)
  return {
    id: brandId<AgentDefinitionId>(entry.id),
    displayName: entry.displayName ?? entry.id,
    runtimeId: brandId<RuntimeId>('acp'),
    launch: {
      command: entry.command,
      args: entry.args ?? [],
      envPolicy: entry.envPolicy ?? 'minimal',
      ...(entry.passEnv === undefined ? {} : { passEnv: entry.passEnv }),
      ...(entry.env !== undefined ? { env: entry.env } : {}),
    },
    ...(entry.flavor !== undefined ? { flavor: entry.flavor } : {}),
    ...(hostCapabilities !== undefined ? { hostCapabilities } : {}),
    ...(entry.runtimeOptions !== undefined
      ? { runtimeOptions: entry.runtimeOptions as unknown as JsonObject }
      : {}),
  }
}

/** Copy only the capability flags actually set (exactOptionalPropertyTypes). */
function toHostCapabilities(
  value: z.infer<typeof hostCapabilitiesSchema> | undefined,
): HostCapabilityOptIn | undefined {
  if (value === undefined) return undefined
  return {
    ...(value.fileSystem !== undefined ? { fileSystem: value.fileSystem } : {}),
    ...(value.terminal !== undefined ? { terminal: value.terminal } : {}),
  }
}

/** Adapt the cordis logger onto the core's structured {@link Logger} port. */
function createHostServices(ctx: Context): HostServices {
  const log = ctx.logger('external-agent-runtime')
  const logger: Logger = {
    debug: (message, fields) => log.debug(formatMessage(message, fields)),
    info: (message, fields) => log.info(formatMessage(message, fields)),
    warn: (message, fields) => log.warn(formatMessage(message, fields)),
    error: (message, fields) => log.error(formatMessage(message, fields)),
  }
  return {
    clock: { now: () => Date.now() },
    ids: { mint: (prefix) => `${prefix}-${randomUUID()}` },
    logger,
  }
}

/** Render one structured log line; fields are JSON so secrets stay out of prose. */
function formatMessage(message: string, fields?: Readonly<Record<string, unknown>>): string {
  return fields === undefined ? message : `${message} ${JSON.stringify(fields)}`
}
