/**
 * Persisted external-runtime configuration (Phase B native session integration).
 *
 * GUI-managed runtimes live in the plugin's own storage domain, not in the
 * cordis patch: the profile config is read-only at run time, while runtime
 * registration is a user action. The domain is separate from the binding
 * domain (`dsh_ear`) because `ctx.storageDomain` allows one open per name and
 * the binding store must keep its v1 layout untouched.
 *
 * Security contract: an entry's `env` values are Host-only secrets. The
 * Remote surface exposes `envKeys` (names) and never the values; reads for
 * the GUI are built from {@link RuntimeConfigView}.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { RuntimeError } from '@dsh-ear/contracts'
import type { AgentDefinition, AgentDefinitionId, HarnessEnvPolicy, JsonObject } from '@dsh-ear/contracts'
import type { ZodType } from 'zod'
import { z } from 'zod'

/** Agent definition ids double as virtual model provider ids; keep them tool-safe. */
export const RUNTIME_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** One GUI-managed runtime: launch spec + virtual model declaration. */
export interface RuntimeConfigEntry {
  /** Stable agent definition id / virtual provider id. */
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  /** Host-only environment additions; values never cross the Remote surface. */
  readonly env: Readonly<Record<string, string>>
  /** Environment inheritance policy (ADR-0010); defaults to `minimal`. */
  readonly envPolicy: HarnessEnvPolicy
  /** Host variable NAMES passed through under `minimal`. */
  readonly passEnv: readonly string[]
  /** Optional ACP compatibility flavor understood by the runtime adapter. */
  readonly flavor?: string
  /** Whether the route is offered in the native model catalog. */
  readonly enabled: boolean
  /**
   * Whether new sessions of this runtime are granted the native-subagent
   * delegation tools at creation (ADR-0015). Persisted entries without the
   * field predate ADR-0015 and decode to `false` — opt-in is always explicit.
   */
  readonly nativeSubagents: boolean
  /** Virtual model ids the last discovery returned (never user-authored). */
  readonly models: readonly string[]
  /** Reasoning levels the last discovery returned, when the harness reports any. */
  readonly reasoning?: RuntimeReasoning
  /** Runtime-specific options handed to the adapter verbatim. */
  readonly runtimeOptions?: JsonObject
  readonly createdAt: number
  readonly updatedAt: number
  readonly revision: number
}

/** User-authored fields of one runtime configuration. */
export interface RuntimeConfigInput {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly envPolicy?: HarnessEnvPolicy
  readonly passEnv?: readonly string[]
  readonly flavor?: string
  readonly enabled?: boolean
  /** Opt new sessions of this runtime into native-subagent delegation (ADR-0015); defaults to false. */
  readonly nativeSubagents?: boolean
  readonly models?: readonly string[]
  /** Reasoning levels captured by discovery; the GUI only echoes them back. */
  readonly reasoning?: RuntimeReasoning
  readonly runtimeOptions?: JsonObject
}

/** One reasoning effort an external harness reports through ACP `thought_level`. */
export interface RuntimeReasoningEffort {
  /** Harness-owned value, submitted verbatim when selected. */
  readonly id: string
  /** Human-readable effort name reported by the harness. */
  readonly name: string
  /** Optional description reported by the harness. */
  readonly description?: string
}

/** Selectable reasoning levels one external harness reports, when it reports any. */
export interface RuntimeReasoning {
  /** Supported levels, least to greatest effort. */
  readonly efforts: readonly RuntimeReasoningEffort[]
  /** Level the harness reports as current. */
  readonly defaultEffort?: string
}

const envKey = /^[A-Za-z_][A-Za-z0-9_]*$/
// Preserve context-window suffixes such as Claude Code's [1m] verbatim.
const modelId = /^[\w.:@/+~[\]-]{1,120}$/
const effortId = /^[\w.:@/+~-]{1,120}$/

/**
 * Safety bound on one runtime's discovered model catalog. Real harnesses can
 * advertise large catalogs (Devin reports 185 model values), so the bound only
 * guards durable-record size, never a product assumption about catalog size.
 */
export const MAX_RUNTIME_MODELS = 1_000

const runtimeConfigSchema = z.object({
  id: z.string().regex(RUNTIME_ID_PATTERN),
  displayName: z.string().min(1).max(120),
  command: z.string().min(1).max(1024),
  args: z.array(z.string().max(4096)).max(64),
  env: z.record(z.string().regex(envKey).max(128), z.string().max(8192)).default({}),
  // Old records decode to `minimal` (ADR-0010): inheritance is always explicit.
  envPolicy: z.enum(['inherit', 'minimal']).default('minimal'),
  passEnv: z.array(z.string().regex(envKey).max(128)).max(128).default([]),
  flavor: z.string().min(1).max(64).optional(),
  enabled: z.boolean(),
  // Entries written before ADR-0015 carry no flag; absence decodes to off.
  nativeSubagents: z.boolean().default(false),
  models: z.array(z.string().regex(modelId)).max(MAX_RUNTIME_MODELS),
  reasoning: z
    .object({
      efforts: z
        .array(
          z.object({
            id: z.string().regex(effortId),
            name: z.string().min(1).max(120),
            description: z.string().min(1).max(1024).optional(),
          }),
        )
        .min(1)
        .max(64),
      defaultEffort: z.string().regex(effortId).optional(),
    })
    .optional(),
  runtimeOptions: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.number().nonnegative(),
  updatedAt: z.number().nonnegative(),
  revision: z.number().int().nonnegative(),
})

/** The domain every native-integration durable record lives under. */
export const externalAgentNativeDomain = defineDomain({
  name: 'dsh_ear_native',
  version: 1,
  tables: {
    runtimes: domainTable<string, RuntimeConfigEntry>(
      runtimeConfigSchema as unknown as ZodType<RuntimeConfigEntry>,
    ),
  },
})

const RUNTIME_TABLE = 'runtimes' as const

/** Opened domain handle plus the store façade the native service consumes. */
export interface OpenedRuntimeConfigStore {
  readonly store: RuntimeConfigStore
  /** Close the underlying domain; releases the single-open reservation. */
  close(): Promise<void>
}

/**
 * Open the runtime-config domain on `ctx.storageDomain` and return the store.
 * The caller owns the returned handle's `close()` (wire it into an effect).
 * @param ctx - context carrying the storage domain facility.
 * @returns the opened store handle.
 */
export async function openRuntimeConfigStore(ctx: Context): Promise<OpenedRuntimeConfigStore> {
  const domain = await ctx.storageDomain.open(externalAgentNativeDomain)
  const store = new RuntimeConfigStore(domain)
  return { store, close: () => store.close() }
}

/** Validate user-authored input and turn it into normalized fields (no timestamps). */
export function normalizeRuntimeInput(
  input: RuntimeConfigInput,
): Omit<RuntimeConfigEntry, 'createdAt' | 'updatedAt' | 'revision'> {
  if (!RUNTIME_ID_PATTERN.test(input.id)) {
    throw new RuntimeError('INVALID_INPUT', `runtime id "${input.id}" must match ${RUNTIME_ID_PATTERN}`, {
      details: { runtimeId: input.id },
    })
  }
  const args = [...(input.args ?? [])]
  if (args.length > 64 || args.some((arg) => arg.length > 4096)) {
    throw new RuntimeError('INVALID_INPUT', 'runtime arguments exceed the supported size', {
      details: { runtimeId: input.id },
    })
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (!envKey.test(key) || key.length > 128) {
      throw new RuntimeError(
        'INVALID_INPUT',
        `runtime environment key "${key}" is not a valid variable name`,
        {
          details: { runtimeId: input.id },
        },
      )
    }
    if (value.length > 8192) {
      throw new RuntimeError('INVALID_INPUT', `runtime environment value for "${key}" is too long`, {
        details: { runtimeId: input.id },
      })
    }
    env[key] = value
  }
  const passEnv = [...new Set(input.passEnv ?? [])]
  if (passEnv.length > 128 || passEnv.some((name) => !envKey.test(name) || name.length > 128)) {
    throw new RuntimeError(
      'INVALID_INPUT',
      'runtime pass-through environment names must be valid variable names',
      {
        details: { runtimeId: input.id },
      },
    )
  }
  if (input.envPolicy !== undefined && input.envPolicy !== 'inherit' && input.envPolicy !== 'minimal') {
    throw new RuntimeError('INVALID_INPUT', 'runtime environment policy must be inherit or minimal', {
      details: { runtimeId: input.id },
    })
  }
  const models = [...new Set(input.models ?? [])]
  if (models.length > MAX_RUNTIME_MODELS) {
    throw new RuntimeError('INVALID_INPUT', `runtime model catalog exceeds ${MAX_RUNTIME_MODELS} ids`, {
      details: { runtimeId: input.id, models: models.length },
    })
  }
  if (models.some((model) => !modelId.test(model))) {
    throw new RuntimeError('INVALID_INPUT', 'runtime model ids must be 1-120 safe characters', {
      details: { runtimeId: input.id },
    })
  }
  if (input.displayName.trim().length === 0 || input.displayName.length > 120) {
    throw new RuntimeError('INVALID_INPUT', 'runtime display name must be 1-120 characters', {
      details: { runtimeId: input.id },
    })
  }
  if (input.command.trim().length === 0 || input.command.length > 1024) {
    throw new RuntimeError('INVALID_INPUT', 'runtime command must be 1-1024 characters', {
      details: { runtimeId: input.id },
    })
  }
  if (input.flavor !== undefined && (input.flavor.length === 0 || input.flavor.length > 64)) {
    throw new RuntimeError('INVALID_INPUT', 'runtime flavor must be 1-64 characters', {
      details: { runtimeId: input.id },
    })
  }
  const reasoning = normalizeReasoning(input.reasoning, input.id)
  return {
    id: input.id,
    displayName: input.displayName,
    command: input.command,
    args,
    env,
    envPolicy: input.envPolicy ?? 'minimal',
    passEnv,
    ...(input.flavor === undefined ? {} : { flavor: input.flavor }),
    enabled: input.enabled ?? true,
    nativeSubagents: input.nativeSubagents ?? false,
    models,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(input.runtimeOptions === undefined ? {} : { runtimeOptions: input.runtimeOptions }),
  }
}

/**
 * Validate and normalize reasoning metadata a discovery probe reported. The
 * GUI echoes this value back on save, so it is a durable/file-adjacent input
 * and validated like every other user-authored field.
 * @param reasoning - candidate reasoning metadata, or undefined when none.
 * @param runtimeId - runtime id for failure details.
 * @returns the normalized metadata, or undefined when absent.
 */
function normalizeReasoning(
  reasoning: RuntimeReasoning | undefined,
  runtimeId: string,
): RuntimeReasoning | undefined {
  if (reasoning === undefined) return undefined
  if (reasoning.efforts.length === 0 || reasoning.efforts.length > 64) {
    throw new RuntimeError('INVALID_INPUT', 'runtime reasoning metadata needs 1-64 efforts', {
      details: { runtimeId },
    })
  }
  const seen = new Set<string>()
  const efforts = reasoning.efforts.map((effort) => {
    if (!effortId.test(effort.id) || seen.has(effort.id)) {
      throw new RuntimeError(
        'INVALID_INPUT',
        `runtime reasoning effort "${effort.id}" is invalid or duplicated`,
        {
          details: { runtimeId },
        },
      )
    }
    seen.add(effort.id)
    if (effort.name.trim().length === 0 || effort.name.length > 120) {
      throw new RuntimeError('INVALID_INPUT', 'runtime reasoning effort names must be 1-120 characters', {
        details: { runtimeId },
      })
    }
    return {
      id: effort.id,
      name: effort.name,
      ...(effort.description === undefined ? {} : { description: effort.description }),
    }
  })
  if (reasoning.defaultEffort !== undefined && !seen.has(reasoning.defaultEffort)) {
    throw new RuntimeError('INVALID_INPUT', 'runtime default reasoning effort is not advertised', {
      details: { runtimeId },
    })
  }
  return {
    efforts,
    ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
  }
}

/**
 * Build the contract {@link AgentDefinition} for one persisted entry. The
 * registry speaks the generic ACP runtime id by construction (the composition
 * root registers exactly one ACP runtime port).
 * @param entry - persisted runtime configuration.
 * @returns the launch definition handed to the runtime service.
 */
export function definitionOf(entry: RuntimeConfigEntry): AgentDefinition {
  return {
    id: entry.id as AgentDefinitionId,
    displayName: entry.displayName,
    runtimeId: 'acp' as AgentDefinition['runtimeId'],
    launch: {
      command: entry.command,
      args: [...entry.args],
      envPolicy: entry.envPolicy,
      ...(entry.passEnv.length === 0 ? {} : { passEnv: [...entry.passEnv] }),
      ...(Object.keys(entry.env).length === 0 ? {} : { env: { ...entry.env } }),
    },
    ...(entry.flavor === undefined ? {} : { flavor: entry.flavor }),
    ...(entry.runtimeOptions === undefined ? {} : { runtimeOptions: entry.runtimeOptions }),
  }
}

/**
 * `RuntimeConfigStore`: optimistic, serialized CRUD over the runtimes table.
 *
 * Reads are synchronous table reads wrapped in promises; writes run on one
 * promise chain so a get-check-put sequence is atomic with respect to every
 * writer in this process.
 */
export class RuntimeConfigStore {
  private readonly runtimes
  private chain: Promise<void> = Promise.resolve()

  /**
   * @param domain - the opened native-integration domain.
   */
  constructor(private readonly domain: Domain<typeof externalAgentNativeDomain>) {
    this.runtimes = domain.table(RUNTIME_TABLE)
  }

  /** Every persisted runtime, in stable id order. */
  async list(): Promise<readonly RuntimeConfigEntry[]> {
    return [...this.runtimes.entries()]
      .map(([, entry]) => entry)
      .sort((left, right) => left.id.localeCompare(right.id))
  }

  /**
   * One persisted runtime.
   * @param id - runtime id.
   */
  async get(id: string): Promise<RuntimeConfigEntry | undefined> {
    return this.runtimes.get(id)
  }

  /**
   * Create (`expectedRevision` absent) or replace (`expectedRevision` given)
   * one runtime configuration.
   * @param input - user-authored fields.
   * @param expectedRevision - current revision for updates; absent for creates.
   * @returns the persisted entry.
   */
  upsert(input: RuntimeConfigInput, expectedRevision?: number): Promise<RuntimeConfigEntry> {
    const normalized = normalizeRuntimeInput(input)
    const run = this.chain.then(async () => {
      const current = this.runtimes.get(normalized.id)
      if (expectedRevision === undefined) {
        if (current !== undefined) {
          throw new RuntimeError('CONFLICT', `runtime "${normalized.id}" already exists`, {
            details: { runtimeId: normalized.id },
          })
        }
      } else if (current === undefined || current.revision !== expectedRevision) {
        throw new RuntimeError(
          'CONFLICT',
          `runtime "${normalized.id}" changed concurrently ` +
            `(expected revision ${expectedRevision}, found ${current?.revision ?? 'none'})`,
          { details: { runtimeId: normalized.id } },
        )
      }
      const now = Date.now()
      const entry: RuntimeConfigEntry = {
        ...normalized,
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
        revision: expectedRevision === undefined ? 0 : expectedRevision + 1,
      }
      await this.runtimes.put(normalized.id, entry)
      return entry
    })
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Flip the enabled flag without touching the launch configuration.
   * @param id - runtime id.
   * @param enabled - next state.
   * @returns the persisted entry.
   */
  async setEnabled(id: string, enabled: boolean): Promise<RuntimeConfigEntry> {
    const current = await this.get(id)
    if (current === undefined) {
      throw new RuntimeError('NOT_FOUND', `no runtime "${id}"`, { details: { runtimeId: id } })
    }
    return this.upsert(
      {
        id: current.id,
        displayName: current.displayName,
        command: current.command,
        args: current.args,
        env: current.env,
        envPolicy: current.envPolicy,
        passEnv: current.passEnv,
        ...(current.flavor === undefined ? {} : { flavor: current.flavor }),
        enabled,
        nativeSubagents: current.nativeSubagents,
        models: current.models,
        ...(current.reasoning === undefined ? {} : { reasoning: current.reasoning }),
        ...(current.runtimeOptions === undefined ? {} : { runtimeOptions: current.runtimeOptions }),
      },
      current.revision,
    )
  }

  /**
   * Delete one runtime configuration.
   * @param id - runtime id.
   * @param expectedRevision - current revision (optional consistency check).
   */
  async delete(id: string, expectedRevision?: number): Promise<void> {
    const run = this.chain.then(async () => {
      const current = this.runtimes.get(id)
      if (current === undefined) {
        throw new RuntimeError('NOT_FOUND', `no runtime "${id}"`, { details: { runtimeId: id } })
      }
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new RuntimeError('CONFLICT', `runtime "${id}" changed concurrently`, {
          details: { runtimeId: id },
        })
      }
      await this.runtimes.delete(id)
    })
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** Close the underlying domain. */
  async close(): Promise<void> {
    await this.domain.close()
  }
}
