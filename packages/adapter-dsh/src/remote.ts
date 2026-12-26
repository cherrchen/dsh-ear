/**
 * `externalAgentRuntime` Remote namespace: the wire face other plugins and
 * remote clients use to drive external sessions without reaching into the
 * composition root. Every method delegates to `ctx.externalAgentDsh`
 * (which owns both the composed {@link ExternalAgentRuntimeApi} and the
 * live-agent/binding registry); nothing here re-implements runtime logic.
 *
 * Errors cross the wire as `RemoteError`s: runtime `NOT_FOUND`/`UNSUPPORTED`/
 * `INVALID_INPUT` keep their meaning through dedicated codes, everything else
 * collapses to `gateway/internal`.
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { brandId, isRuntimeError } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  AgentProbe,
  ConfigOption,
  PermissionOutcome,
  PermissionRequestId,
  RuntimeBinding,
  RuntimeSessionId,
} from '@dsh-ear/contracts'
import type {
  ExternalAgentNativeService,
  ModelDiscoveryResult,
  RuntimeConfigPatch,
  RuntimeConfigView,
} from './native/service.ts'
import type { RuntimeConfigInput } from './native/runtime-config.ts'
import type { DetectedHarness } from './native/harness-detection.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The named session/binding/agent does not exist or is not live. */
    'external-agent/not-found': {
      readonly sessionId: string
      readonly kind: 'session' | 'binding' | 'agent' | 'runtime-session'
    }
    /** The operation is contractually unsupported for external sessions. */
    'external-agent/unsupported': { readonly reason: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The external-agent Remote namespace owner. */
    externalAgentRuntimeRemote: ExternalAgentRuntimeRemoteService
  }
}

/** Reserved-empty request for parameterless Remote methods. */
export interface EmptyRequest {
  readonly reserved?: never
}

/** `probeAgent` request. */
export interface ProbeAgentRequest {
  readonly agentId: string
}

/** `createExternalSession` request. */
export interface CreateExternalSessionRequest {
  readonly agentId: string
  readonly cwd: string
}

/** `createExternalSession` result. */
export interface CreateExternalSessionValue {
  readonly sessionId: string
}

/** `getBinding` request. */
export interface SessionRefRequest {
  readonly sessionId: string
}

/** `configOptions` request. */
export interface ConfigOptionRequest {
  readonly sessionId: string
}

export interface SetConfigOptionRequest {
  readonly sessionId: string
  readonly optionId: string
  readonly value: string
}

export interface RespondToPermissionRequest {
  readonly sessionId: string
  readonly requestId: string
  readonly outcome: PermissionOutcome
}

/** Host service backing the `externalAgentRuntime` Remote namespace. */
export class ExternalAgentRuntimeRemoteService extends TypertRemoteService {
  static inject = ['externalAgentRuntimeCompat', 'externalAgentDsh']

  /** Construction-time context; `this.ctx` inside a remotely called method can be the caller's shadow. */
  private readonly hostCtx: Context

  constructor(ctx: Context) {
    super(ctx, 'externalAgentRuntimeRemote', { namespace: 'externalAgentRuntime' })
    this.hostCtx = ctx
  }

  /** Expose only picker metadata. Launch arguments and environment stay on the host. */
  @Remote('listAgents')
  listAgents(request: EmptyRequest, signal: AbortSignal) {
    signal.throwIfAborted()
    return this.hostCtx.externalAgentDsh.runtime
      .listAgents()
      .map(({ id, displayName, runtimeId, flavor }) => ({
        id,
        displayName,
        runtimeId,
        ...(flavor !== undefined ? { flavor } : {}),
      }))
  }

  /** Probe one definition without creating a session. */
  @Remote('probeAgent')
  async probeAgent(request: ProbeAgentRequest, signal: AbortSignal) {
    signal.throwIfAborted()
    try {
      return await this.hostCtx.externalAgentDsh.runtime.probeAgent(
        brandId<AgentDefinitionId>(request.agentId),
        signal,
      )
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /**
   * Create one external session end-to-end: runtime session, DSH session
   * publication, agent registration. The returned id is the shared
   * DSH/runtime session identity.
   */
  @Remote('createExternalSession')
  async createExternalSession(
    request: CreateExternalSessionRequest,
    signal: AbortSignal,
  ): Promise<CreateExternalSessionValue> {
    signal.throwIfAborted()
    try {
      const live = await this.hostCtx.externalAgentDsh.createSession({
        agentId: brandId<AgentDefinitionId>(request.agentId),
        cwd: request.cwd,
      })
      return { sessionId: live.session.id }
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** The persisted binding for one session id. */
  @Remote('getBinding')
  async getBinding(request: SessionRefRequest, signal: AbortSignal): Promise<RuntimeBinding> {
    signal.throwIfAborted()
    const binding = await this.hostCtx.externalAgentDsh.getBinding(SessionId(request.sessionId))
    if (binding === undefined) {
      throw new RemoteError('external-agent/not-found', `no binding for session "${request.sessionId}"`, {
        sessionId: request.sessionId,
        kind: 'binding',
      })
    }
    return binding
  }

  /** Every persisted binding, live or cold. */
  @Remote('listBindings')
  async listBindings(request: EmptyRequest, signal: AbortSignal) {
    signal.throwIfAborted()
    return this.hostCtx.externalAgentDsh.listBindings()
  }

  /** Runtime-owned configuration options currently advertised. */
  @Remote('configOptions')
  configOptions(request: ConfigOptionRequest, signal: AbortSignal): readonly ConfigOption[] {
    signal.throwIfAborted()
    try {
      return this.runtimeHandle(request.sessionId).configOptions()
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Set one runtime-owned configuration option. */
  @Remote('setConfigOption')
  async setConfigOption(
    request: SetConfigOptionRequest,
    signal: AbortSignal,
  ): Promise<readonly ConfigOption[]> {
    signal.throwIfAborted()
    try {
      return await this.runtimeHandle(request.sessionId).setConfigOption(request.optionId, request.value)
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Answer one pending harness permission request. */
  @Remote('respondToPermission')
  respondToPermission(request: RespondToPermissionRequest, signal: AbortSignal): void {
    signal.throwIfAborted()
    try {
      this.runtimeHandle(request.sessionId).respondToPermission(
        brandId<PermissionRequestId>(request.requestId),
        request.outcome,
      )
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /**
   * Close one external session: a live agent is cancelled and detached; a
   * cold binding resumes lazily then closes without spawning the harness.
   */
  @Remote('closeSession')
  async closeSession(request: SessionRefRequest, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    try {
      await this.hostCtx.externalAgentDsh.closeSession(SessionId(request.sessionId))
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /**
   * Enable or revoke native-subagent delegation for one live external
   * session (ADR-0015 decision 3). Enable detaches the live connection so
   * the next prompt re-attaches with the tools; it is refused while the
   * session is busy, cannot resume, or has no completed turn yet.
   */
  @Remote('setNativeSubagents')
  async setNativeSubagents(
    request: { readonly sessionId: string; readonly enabled: boolean },
    signal: AbortSignal,
  ): Promise<{ readonly enabled: boolean; readonly exposure: string }> {
    signal.throwIfAborted()
    try {
      return await this.hostCtx.externalAgentDsh.setNativeSubagents(
        SessionId(request.sessionId),
        request.enabled,
      )
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /**
   * Cancel one harness-owned child session's foreground work (ADR-0016);
   * the request carries the child's DSH session id.
   */
  @Remote('cancelChildSession')
  async cancelChildSession(request: SessionRefRequest, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    try {
      await this.hostCtx.externalAgentDsh.cancelChildSession(SessionId(request.sessionId))
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /* ------------------------------------------------------------------ */
  /* Native runtime configuration (Phase B)                              */
  /* ------------------------------------------------------------------ */

  /** Every configured runtime: cordis config entries (read-only) + GUI registry entries. */
  @Remote('listRuntimes')
  async listRuntimes(request: EmptyRequest, signal: AbortSignal): Promise<readonly RuntimeConfigView[]> {
    signal.throwIfAborted()
    try {
      return await this.nativeService().listRuntimes()
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Known harnesses found on this Host's PATH (presence only; nothing executed). */
  @Remote('detectKnownHarnesses')
  async detectKnownHarnesses(
    request: EmptyRequest,
    signal: AbortSignal,
  ): Promise<readonly DetectedHarness[]> {
    signal.throwIfAborted()
    try {
      return await this.nativeService().detectKnownHarnesses()
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Register one new runtime; launch environment values stay on the Host. */
  @Remote('createRuntime')
  async createRuntime(request: RuntimeConfigInput, signal: AbortSignal): Promise<RuntimeConfigView> {
    signal.throwIfAborted()
    try {
      return await this.nativeService().createRuntime(request)
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Edit one registered runtime (optimistic revision); omitted env values are preserved. */
  @Remote('updateRuntime')
  async updateRuntime(
    request: RuntimeConfigPatch & { readonly expectedRevision: number },
    signal: AbortSignal,
  ): Promise<RuntimeConfigView> {
    signal.throwIfAborted()
    const { expectedRevision, ...input } = request
    try {
      return await this.nativeService().updateRuntime(input, expectedRevision)
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Delete one registered runtime; existing sessions keep their current-run bindings and history. */
  @Remote('deleteRuntime')
  async deleteRuntime(
    request: { readonly id: string; readonly expectedRevision?: number },
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted()
    try {
      await this.nativeService().deleteRuntime(request.id, request.expectedRevision)
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Enable or disable one registered runtime (disabled = hidden from the model picker). */
  @Remote('setRuntimeEnabled')
  async setRuntimeEnabled(
    request: { readonly id: string; readonly enabled: boolean },
    signal: AbortSignal,
  ): Promise<RuntimeConfigView> {
    signal.throwIfAborted()
    try {
      return await this.nativeService().setRuntimeEnabled(request.id, request.enabled)
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Connection check: probe the harness without creating a session. */
  @Remote('probeRuntime')
  async probeRuntime(request: { readonly id: string }, signal: AbortSignal): Promise<AgentProbe> {
    signal.throwIfAborted()
    try {
      return await this.nativeService().probeRuntime(request.id, signal)
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Model discovery through a short-lived harness probe session. */
  @Remote('discoverRuntimeModels')
  async discoverRuntimeModels(
    request: { readonly id: string },
    signal: AbortSignal,
  ): Promise<ModelDiscoveryResult> {
    signal.throwIfAborted()
    try {
      return await this.nativeService().discoverRuntimeModels(request.id, signal)
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Model discovery for an unsaved launch spec (the registration form draft). */
  @Remote('discoverDraftModels')
  async discoverDraftModels(
    request: {
      readonly command: string
      readonly args?: readonly string[]
      readonly env?: Readonly<Record<string, string>>
      readonly envPolicy?: 'inherit' | 'minimal'
      readonly passEnv?: readonly string[]
      readonly flavor?: string
    },
    signal: AbortSignal,
  ): Promise<ModelDiscoveryResult> {
    signal.throwIfAborted()
    try {
      return await this.nativeService().discoverDraftModels(request, signal)
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /**
   * Promote one native blank Session explicitly. The host does this
   * automatically when the native picker records a virtual model selection;
   * this endpoint exists for API clients and deterministic tests.
   */
  @Remote('promoteSession')
  async promoteSession(
    request: SessionRefRequest,
    signal: AbortSignal,
  ): Promise<{ readonly sessionId: string }> {
    signal.throwIfAborted()
    try {
      return { sessionId: await this.nativeService().promoteSession(request.sessionId, signal) }
    } catch (error: unknown) {
      throw toRemoteError(error)
    }
  }

  /** Release the native send guard after navigation to this exact target. */
  @Remote('acknowledgePromotion')
  async acknowledgePromotion(
    request: SessionRefRequest & { readonly target: string },
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted()
    this.nativeService().acknowledgePromotion(request.sessionId, request.target)
  }

  /** The native integration service, or a wire-visible refusal when it is not mounted. */
  private nativeService(): ExternalAgentNativeService {
    const service = this.hostCtx.get('externalAgentNative')
    if (service === undefined) {
      throw new RemoteError(
        'gateway/internal',
        'native session integration is unavailable in this composition',
        {},
      )
    }
    return service
  }

  /**
   * The live runtime handle for one session. Only sessions whose runtime
   * side is held in memory resolve; cold bindings report
   * `external-agent/not-found` — resume the session through the native
   * surface first.
   */
  private runtimeHandle(sessionId: string) {
    const handle = this.hostCtx.externalAgentDsh.runtime.getSession(brandId<RuntimeSessionId>(sessionId))
    if (handle === undefined) {
      throw new RemoteError('external-agent/not-found', `no live runtime session "${sessionId}"`, {
        sessionId,
        kind: 'runtime-session',
      })
    }
    return handle
  }
}

/** Map a runtime/core failure onto the Remote failure vocabulary. */
function toRemoteError(error: unknown): Error {
  if (error instanceof RemoteError) return error
  if (isRuntimeError(error)) {
    switch (error.code) {
      case 'NOT_FOUND':
        return new RemoteError('external-agent/not-found', error.message, {
          sessionId: '',
          kind: 'session',
        })
      case 'UNSUPPORTED':
        return new RemoteError('external-agent/unsupported', error.message, {
          reason: error.message,
        })
      case 'INVALID_INPUT':
        return new RemoteError('gateway/bad-request', error.message, {})
      default:
        return new RemoteError('gateway/internal', error.message, {})
    }
  }
  return new RemoteError('gateway/internal', error instanceof Error ? error.message : String(error), {})
}
