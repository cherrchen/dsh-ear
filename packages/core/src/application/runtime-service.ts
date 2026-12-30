/**
 * RuntimeService: the composition root of the runtime core — wires the
 * registries, the session map, the tool authority and the driven ports into
 * the {@link ExternalAgentRuntimeApi} surface plus `dispose()`.
 *
 * @module @dsh-ear/core/application/runtime-service
 */

import { RuntimeError, brandId, unsupported } from '@dsh-ear/contracts'
import type {
  AgentDefinition,
  AgentDefinitionId,
  AgentProbe,
  CreateSessionRequest,
  ExternalAgentRuntimeApi,
  RuntimeBinding,
  RuntimeId,
  RuntimeSessionHandle,
  RuntimeSessionId,
  SessionInstructions,
  ToolAuditRecord,
  ToolContributionApi,
} from '@dsh-ear/contracts'
import type { AgentRuntimePort } from '../ports/agent-runtime.ts'
import type { HostServices } from '../ports/host-capability.ts'
import type { BindingStore, AgentDefinitionSource } from '../ports/persistence.ts'
import type { SchemaValidatorPort } from '../ports/schema-validator.ts'
import type { ToolExposurePort } from '../ports/tool-exposure.ts'
import { AgentRegistry } from './agent-registry.ts'
import { RuntimeRegistry } from './runtime-registry.ts'
import { RuntimeSession, type RuntimeSessionDeps } from './runtime-session.ts'
import { ToolAuthority } from './tool-authority.ts'

/** Options for {@link createRuntimeService}. */
export interface RuntimeServiceOptions {
  /** Every runtime adapter available to the service. */
  readonly runtimes: readonly AgentRuntimePort[]
  /** Where agent definitions come from. */
  readonly agents: AgentDefinitionSource
  /** Durable binding store. */
  readonly bindings: BindingStore
  /** Host services (clock, ids, logger, optional fileSystem/terminals). */
  readonly host: HostServices
  /** JSON Schema validator for contributed-tool inputs. */
  readonly schemaValidator: SchemaValidatorPort
  /** Tool endpoint publisher; absent means contributed tools stay `unavailable`. */
  readonly toolExposure?: ToolExposurePort
  /** How long `cancel()` waits for the harness before force-closing the connection. */
  readonly cancelGraceMs?: number
  /** Default per-call deadline for contributed tools. */
  readonly defaultToolTimeoutMs?: number
  /** Test/diagnostic hook invoked once per tool execution attempt. */
  readonly onAudit?: (record: ToolAuditRecord) => void
}

/** The runtime service: the application port plus lifecycle disposal. */
export interface RuntimeService extends ExternalAgentRuntimeApi {
  /** Detach every session (bindings stay `active`) and release all resources. */
  dispose(): Promise<void>
}

class RuntimeServiceImpl implements RuntimeService {
  private readonly agents: AgentRegistry
  private readonly runtimes: RuntimeRegistry
  private readonly bindings: BindingStore
  private readonly host: HostServices
  private readonly toolAuthority: ToolAuthority
  private readonly sessions = new Map<RuntimeSessionId, RuntimeSession>()
  private readonly pendingCreates = new Set<RuntimeSessionId>()
  private disposal?: Promise<void>
  private disposed = false
  private readonly sessionDeps: RuntimeSessionDeps

  constructor(options: RuntimeServiceOptions) {
    this.agents = new AgentRegistry(options.agents)
    this.runtimes = new RuntimeRegistry(options.runtimes)
    this.bindings = options.bindings
    this.host = options.host
    this.toolAuthority = new ToolAuthority({
      sessions: (id) => this.sessions.get(id),
      host: options.host,
      schemaValidator: options.schemaValidator,
      ...(options.toolExposure !== undefined ? { toolExposure: options.toolExposure } : {}),
      defaultToolTimeoutMs: options.defaultToolTimeoutMs ?? 60_000,
      ...(options.onAudit !== undefined ? { onAudit: options.onAudit } : {}),
    })
    this.sessionDeps = {
      host: options.host,
      bindings: options.bindings,
      agents: this.agents,
      runtimes: this.runtimes,
      toolAuthority: this.toolAuthority,
      ...(options.toolExposure !== undefined ? { toolExposure: options.toolExposure } : {}),
      cancelGraceMs: options.cancelGraceMs ?? 10_000,
      serviceStopping: () => this.disposal !== undefined,
      serviceDisposed: () => this.disposed,
    }
  }

  get tools(): ToolContributionApi {
    return this.toolAuthority
  }

  // ------------------------------------------------------------------
  // ExternalAgentRuntimeApi
  // ------------------------------------------------------------------

  listAgents(): readonly AgentDefinition[] {
    this.assertAlive()
    return this.agents.list()
  }

  async probeAgent(agentId: AgentDefinitionId, signal?: AbortSignal): Promise<AgentProbe> {
    this.assertAlive()
    const definition = this.agents.get(agentId)
    const runtime = this.requireRuntime(definition.runtimeId)
    return runtime.probe(definition, this.host, signal)
  }

  async createSession(request: CreateSessionRequest): Promise<RuntimeSessionHandle> {
    this.assertAlive()
    const definition = this.agents.get(request.agentId)
    const runtime = this.requireRuntime(definition.runtimeId)
    const instructions = this.validatedInstructions(request.instructions)
    const sessionId = request.sessionId ?? brandId<RuntimeSessionId>(this.host.ids.mint('session'))
    if (this.sessions.has(sessionId) || this.pendingCreates.has(sessionId)) {
      throw new RuntimeError('CONFLICT', `session ${sessionId} already exists`, {
        details: { sessionId },
      })
    }
    this.pendingCreates.add(sessionId)
    try {
      const existing = await this.bindings.get(sessionId)
      this.assertAlive()
      if (existing !== undefined) {
        throw new RuntimeError('CONFLICT', `a binding for ${sessionId} already exists`, {
          details: { sessionId },
        })
      }
      return await this.doCreate(sessionId, definition, runtime, request, instructions)
    } finally {
      this.pendingCreates.delete(sessionId)
    }
  }

  async resumeSession(
    sessionId: RuntimeSessionId,
    options?: {
      signal?: AbortSignal
      attach?: 'eager' | 'lazy'
      instructions?: SessionInstructions
    },
  ): Promise<RuntimeSessionHandle> {
    this.assertAlive()
    if (this.pendingCreates.has(sessionId)) {
      throw new RuntimeError('INVALID_STATE', `session ${sessionId} is still being created`, {
        details: { sessionId },
      })
    }
    const instructions = this.validatedInstructions(options?.instructions)
    const live = this.sessions.get(sessionId)
    if (live !== undefined) {
      const state = live.snapshot().state
      if (state !== 'closed' && state !== 'failed') {
        // Live re-attachment never changes instructions: an explicit set must
        // match the retained copy exactly (version and text).
        if (instructions !== undefined) {
          const held = live.instructionsSnapshot()
          if (
            held === undefined ||
            held.version !== instructions.version ||
            held.text !== instructions.text
          ) {
            throw new RuntimeError('CONFLICT', `instructions conflict for session ${sessionId}`, {
              details: { sessionId },
            })
          }
        }
        // Eager resume of a detached (or still starting) session attaches now;
        // attached states resolve immediately inside `attach`.
        if (options?.attach !== 'lazy') await live.attach(options?.signal)
        return live
      }
    }
    const binding = await this.bindings.get(sessionId)
    this.assertAlive()
    if (binding === undefined) {
      throw new RuntimeError('NOT_FOUND', `no binding for session ${sessionId}`, {
        details: { sessionId },
      })
    }
    if (binding.status === 'closed') {
      throw new RuntimeError('INVALID_STATE', `binding for ${sessionId} is closed`, {
        details: { sessionId },
      })
    }
    if (binding.status === 'unrecoverable') {
      throw new RuntimeError('RESUME_UNAVAILABLE', `binding for ${sessionId} is unrecoverable`, {
        details: { sessionId },
      })
    }
    if (binding.instructionsVersion === undefined) {
      if (instructions !== undefined) {
        throw new RuntimeError('CONFLICT', `binding for ${sessionId} has no instructions`, {
          details: { sessionId },
        })
      }
    } else {
      if (instructions === undefined || instructions.version !== binding.instructionsVersion) {
        throw new RuntimeError(
          'CONFLICT',
          `instructions required for session ${sessionId} (version ${binding.instructionsVersion})`,
          { details: { sessionId } },
        )
      }
    }
    // doResume installs the handle synchronously before awaiting attach.
    // Another reader may already have installed it during our store lookup.
    if (this.sessions.get(sessionId) !== live) return this.resumeSession(sessionId, options)
    return this.doResume(sessionId, binding, options?.attach, instructions, options?.signal)
  }

  getSession(sessionId: RuntimeSessionId): RuntimeSessionHandle | undefined {
    // A provisional (not yet committed) create is invisible to readers.
    if (this.pendingCreates.has(sessionId)) return undefined
    return this.sessions.get(sessionId)
  }

  getBinding(sessionId: RuntimeSessionId): Promise<RuntimeBinding | undefined> {
    this.assertAlive()
    return this.bindings.get(sessionId)
  }

  listBindings(): Promise<readonly RuntimeBinding[]> {
    this.assertAlive()
    return this.bindings.list()
  }

  async manageCache(_request: { readonly action: 'keep-alive' }): Promise<void> {
    this.assertAlive()
    // Reserved seam: no harness has negotiated `cacheManagement` yet, so every
    // request is refused rather than silently ignored.
    throw unsupported('runtime.manageCache', 'no connected harness negotiated cache management')
  }

  dispose(): Promise<void> {
    this.disposal ??= this.teardown()
    return this.disposal
  }

  private async teardown(): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      try {
        await session.detach()
      } catch (error) {
        this.host.logger.warn('session detach during service dispose failed', {
          sessionId: session.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    this.disposed = true
    try {
      await this.toolAuthority.dispose()
    } catch (error) {
      this.host.logger.warn('tool authority dispose failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private async doCreate(
    sessionId: RuntimeSessionId,
    definition: AgentDefinition,
    runtime: AgentRuntimePort,
    request: CreateSessionRequest,
    instructions: SessionInstructions | undefined,
  ): Promise<RuntimeSession> {
    const now = this.host.clock.now()
    const session = new RuntimeSession({
      id: sessionId,
      binding: {
        sessionId,
        runtimeId: definition.runtimeId,
        agentDefinitionId: definition.id,
        cwd: request.cwd,
        resumeStrategy: 'resume',
        ...(request.host !== undefined ? { host: request.host } : {}),
        ...(instructions !== undefined ? { instructionsVersion: instructions.version } : {}),
        status: 'active',
        createdAt: now,
        updatedAt: now,
        revision: 0,
      },
      definition,
      runtime,
      mode: 'create',
      ...(instructions !== undefined ? { instructions } : {}),
      deps: this.sessionDeps,
    })
    // Provisional: visible to the tool authority (attach/grant inside
    // prepareTools) but hidden from resumeSession/getSession until committed.
    this.sessions.set(sessionId, session)
    try {
      request.prepareEvents?.((listener) => session.subscribe(listener))
      await request.prepareTools?.(sessionId)
      // Disposal may already have detached this provisional session. No await
      // may separate this check from queueing createAndAttach below.
      this.assertAlive()
      request.signal?.throwIfAborted()
      if (
        this.sessionDeps.toolExposure === undefined &&
        this.toolAuthority.attachedTools(sessionId).length > 0
      ) {
        throw unsupported(
          'session.create',
          `session ${sessionId} has contributed tools attached but no tool exposure port is configured`,
        )
      }
      await session.createAndAttach(request)
      return session
    } catch (error) {
      this.sessions.delete(sessionId)
      this.toolAuthority.sessionEnded(sessionId)
      throw error
    }
  }

  private async doResume(
    sessionId: RuntimeSessionId,
    binding: RuntimeBinding,
    attach: 'eager' | 'lazy' | undefined,
    instructions: SessionInstructions | undefined,
    signal?: AbortSignal,
  ): Promise<RuntimeSession> {
    const definition = this.agents.find(binding.agentDefinitionId)
    if (definition === undefined) {
      throw new RuntimeError('NOT_FOUND', `agent definition ${binding.agentDefinitionId} no longer exists`, {
        details: { agentDefinitionId: binding.agentDefinitionId },
      })
    }
    const runtime = this.requireRuntime(binding.runtimeId)
    const session = new RuntimeSession({
      id: sessionId,
      binding,
      definition,
      runtime,
      mode: 'resume',
      ...(instructions !== undefined ? { instructions } : {}),
      deps: this.sessionDeps,
    })
    this.sessions.set(sessionId, session)
    if (attach === 'lazy') return session
    await session.attach(signal)
    return session
  }

  /** Validate and copy caller-supplied instructions; both fields must be non-empty. */
  private validatedInstructions(
    instructions: SessionInstructions | undefined,
  ): SessionInstructions | undefined {
    if (instructions === undefined) return undefined
    if (instructions.version.trim().length === 0 || instructions.text.trim().length === 0) {
      throw new RuntimeError('INVALID_INPUT', 'session instructions require a non-empty version and text')
    }
    return { version: instructions.version, text: instructions.text }
  }

  private requireRuntime(runtimeId: RuntimeId): AgentRuntimePort {
    const runtime = this.runtimes.get(runtimeId)
    if (runtime === undefined) {
      throw new RuntimeError('NOT_FOUND', `no runtime registered as ${runtimeId}`, {
        details: { runtimeId },
      })
    }
    return runtime
  }

  private assertAlive(): void {
    if (this.disposal !== undefined) {
      throw new RuntimeError('INVALID_STATE', 'runtime service is disposed')
    }
  }
}

/**
 * Compose the runtime core: registries over the given runtimes and agent
 * definitions, the session map, tool authority and the driven ports.
 * @param options - the composition inputs.
 * @returns the runtime service.
 * @throws RuntimeError `CONFLICT` on duplicate runtime ids.
 */
export function createRuntimeService(options: RuntimeServiceOptions): RuntimeService {
  return new RuntimeServiceImpl(options)
}
