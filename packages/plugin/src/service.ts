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
import type { ConfiguredRuntime, RuntimeReasoning } from '@dsh-ear/adapter-dsh'
import { bindHostSessionRecords } from './compat/session-records.ts'
import { createSchemaValidator } from './schema-validator.ts'
import { distributionCatalog, resolveHarnessLaunch } from './distribution.ts'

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
     * Environment variables added to the launch environment and applied last
     * over the envPolicy/passEnv result. Values are user configuration and may
     * be sensitive: they are never logged.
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
    /**
     * Reasoning levels the harness reports through ACP `thought_level`, for a
     * config-managed runtime. GUI-registered runtimes discover them instead;
     * declaring them here makes the native Effort row available to this route.
     */
    reasoning: z
      .object({
        efforts: z
          .array(
            z
              .object({
                id: z.string().min(1).max(120),
                name: z.string().min(1).max(120),
                description: z.string().min(1).max(1024).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(64),
        defaultEffort: z.string().min(1).max(120).optional(),
      })
      .strict()
      .optional(),
    /** Whether this runtime is offered in the native model picker (default true). */
    enabled: z.boolean().optional(),
    /**
     * Whether new sessions of this runtime start with native-subagent
     * delegation granted (ADR-0015; default false). Subagents run under the
     * host's own DSH model and permissions.
     */
    nativeSubagents: z.boolean().optional(),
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
    await bindHostSessionRecords(ctx)
    const bindings = await openBindingStore(ctx)
    // Native session integration: the GUI-managed runtime registry lives in
    // its own storage domain; the core definition source reads the merged
    // (config + registry) cache and is refreshed after every registry change.
    const runtimeConfig = await openRuntimeConfigStore(ctx)
    let definitions = new Map<string, AgentDefinition>(
      configured.map((entry) => [String(entry.definition.id), entry.definition]),
    )
    for (const entry of await runtimeConfig.store.list()) {
      definitions.set(entry.id, effectiveDefinition(definitionOf(entry)))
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
      get knownHarnesses() {
        return distributionCatalog()
      },
      onDefinitionsChanged: (next) => {
        definitions = new Map(
          next.map((definition) => [String(definition.id), effectiveDefinition(definition)]),
        )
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

/** How long discovery waits for the harness to list models and efforts. */
const DISCOVERY_LIST_WAIT_MS = 5_000

/** Poll interval while waiting for a harness's asynchronously reported options. */
const DISCOVERY_POLL_MS = 100

/** Apply the same resolution to config, saved and draft definitions. */
function effectiveDefinition(definition: AgentDefinition): AgentDefinition {
  const launch = resolveHarnessLaunch(definition.launch)
  return launch === definition.launch ? definition : { ...definition, launch }
}

/** Map one config entry plus its virtual-model declaration onto a runtime. */
function toConfiguredRuntime(entry: z.infer<typeof agentDefinitionSchema>): ConfiguredRuntime {
  return {
    definition: effectiveDefinition(toAgentDefinition(entry)),
    models: entry.models ?? [],
    ...(entry.reasoning === undefined ? {} : { reasoning: toRuntimeReasoning(entry.reasoning) }),
    enabled: entry.enabled ?? true,
    ...(entry.nativeSubagents === undefined ? {} : { nativeSubagents: entry.nativeSubagents }),
  }
}

/**
 * Copy declared reasoning metadata without `undefined`-valued optional
 * properties, which the contract type excludes.
 * @param reasoning - validated config reasoning metadata.
 * @returns the same metadata in the adapter's exact-optional shape.
 */
function toRuntimeReasoning(reasoning: {
  readonly efforts: readonly {
    readonly id: string
    readonly name: string
    readonly description?: string | undefined
  }[]
  readonly defaultEffort?: string | undefined
}): RuntimeReasoning {
  return {
    efforts: reasoning.efforts.map((effort) => ({
      id: effort.id,
      name: effort.name,
      ...(effort.description === undefined ? {} : { description: effort.description }),
    })),
    ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
  }
}

/** One reasoning level an ACP harness reports through `thought_level`. */
export interface AcpDiscoveryReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Reasoning levels an ACP harness reports, when it advertises `thought_level`. */
export interface AcpDiscoveryReasoning {
  readonly efforts: readonly AcpDiscoveryReasoningEffort[]
  readonly defaultEffort?: string
}

/** Discovery result shape. Kept local (not imported from a workspace package)
 * so `lib/types/service.d.ts` stays free of `@dsh-ear/*` imports — the packed
 * tarball must be self-contained (pack:check). */
export interface AcpModelDiscoveryResult {
  readonly models: readonly string[]
  /** Reasoning levels the harness reports beside its model option, when any. */
  readonly reasoning?: AcpDiscoveryReasoning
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
    const target = effectiveDefinition(definition as AgentDefinition)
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
        // Models and reasoning levels are reported through `session/new` but
        // some harnesses fill them asynchronously, so poll briefly instead of
        // recording an empty catalog the user would have to fix by hand.
        const deadline = Date.now() + DISCOVERY_LIST_WAIT_MS
        for (;;) {
          const option = session.configOptions.find(
            (candidate) => candidate.category === 'model' || candidate.id === 'model',
          )
          // A harness without the option at all will not grow one; only an
          // advertised-but-still-empty list is worth waiting for.
          if (option === undefined || option.values.length > 0) break
          if (Date.now() >= deadline) break
          await new Promise<void>((resolve) => {
            setTimeout(resolve, DISCOVERY_POLL_MS)
          })
        }
        const options = session.configOptions
        const modelOption = options.find(
          (candidate) => candidate.category === 'model' || candidate.id === 'model',
        )
        const effortOption = options.find(
          (candidate) => candidate.category === 'thought_level' || candidate.id === 'thought_level',
        )
        const models = modelOption === undefined ? [] : modelOption.values.map((value) => value.value)
        const reasoning =
          effortOption === undefined || effortOption.values.length === 0
            ? undefined
            : {
                efforts: effortOption.values.map((value) => ({
                  id: value.value,
                  name: value.name,
                  ...(value.description === undefined ? {} : { description: value.description }),
                })),
                ...(effortOption.currentValue === undefined || effortOption.currentValue === ''
                  ? {}
                  : { defaultEffort: effortOption.currentValue }),
              }
        const notes: string[] = []
        if (modelOption === undefined) {
          notes.push('the harness advertises no model config option; no model is offered')
        } else if (models.length === 0) {
          notes.push('the harness listed no models; start it once and retry the fetch')
        }
        if (reasoning === undefined) {
          notes.push('the harness reports no reasoning levels; the native Effort row stays hidden')
        }
        return { models, ...(reasoning === undefined ? {} : { reasoning }), notes }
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
