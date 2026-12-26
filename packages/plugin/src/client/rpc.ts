/**
 * Typed client for the `externalAgentRuntime` Remote namespace.
 *
 * The browser half has no generated Remote stub for this namespace (the
 * upstream codegen is not part of the workspace), so calls go through the
 * generic Connection RPC channel exactly the way the API Gateway's own Remote
 * client does: `connection.rpc.call('/api', '<namespace>/<method>', { args })`
 * where `args` maps each declared method parameter name to its value. The
 * host derives the wire contract from the method signature, so every method
 * here sends `{ request: <payload> }` and passes the caller's AbortSignal as
 * the cancellation channel.
 *
 * Failures surface as {@link ExternalAgentRpcError} carrying the host's
 * `RemoteError` code (`external-agent/not-found`, `external-agent/unsupported`,
 * `gateway/bad-request`, `gateway/internal`, `gateway/cancelled`) plus its
 * structured `details`.
 *
 * @module dsh-ear/client/rpc
 */

import type { ClientConnectionRpc, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection/client'
import type {
  AgentDefinition,
  AgentProbe,
  ConfigOption,
  CreateExternalSessionValue,
  DetectedHarness,
  DraftRuntimeLaunch,
  ModelDiscoveryResult,
  PermissionOutcome,
  RuntimeBinding,
  RuntimeConfigInput,
  RuntimeConfigPatch,
  RuntimeConfigView,
} from './wire.ts'

/** The `/api` endpoint namespace this client addresses. */
const NAMESPACE = 'externalAgentRuntime'
/** The Connection channel every API Gateway call travels on. */
const CHANNEL = '/api'

/** Failure thrown for every non-ok Remote result. */
export class ExternalAgentRpcError extends Error {
  /** Stable host-side code (`external-agent/*`, `gateway/*`). */
  readonly code: string
  /** Structured failure details the host attached, when any. */
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(code: string, message: string, details: Readonly<Record<string, unknown>> | undefined) {
    super(message)
    this.name = 'ExternalAgentRpcError'
    this.code = code
    this.details = details
  }
}

/** Typed surface of the `externalAgentRuntime` Remote namespace. */
export interface ExternalAgentRuntimeClient {
  /** Every configured agent definition. */
  listAgents(signal?: AbortSignal): Promise<readonly AgentDefinition[]>
  /** Probe one definition without creating a session. */
  probeAgent(agentId: string, signal?: AbortSignal): Promise<AgentProbe>
  /** Create the DSH session bound to one external agent; returns its sessionId. */
  createExternalSession(agentId: string, cwd: string, signal?: AbortSignal): Promise<string>
  /** The durable binding of one session, or a not-found failure. */
  getBinding(sessionId: string, signal?: AbortSignal): Promise<RuntimeBinding>
  /** Every durable binding the host knows. */
  listBindings(signal?: AbortSignal): Promise<readonly RuntimeBinding[]>
  /** Runtime-owned config options of one external session. */
  configOptions(sessionId: string, signal?: AbortSignal): Promise<readonly ConfigOption[]>
  /** Set one runtime-owned config option; resolves to the refreshed option list. */
  setConfigOption(
    sessionId: string,
    optionId: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<readonly ConfigOption[]>
  /** Answer one pending harness permission request. */
  respondToPermission(
    sessionId: string,
    requestId: string,
    outcome: PermissionOutcome,
    signal?: AbortSignal,
  ): Promise<void>
  /** Close one external session's runtime binding. */
  closeSession(sessionId: string, signal?: AbortSignal): Promise<void>
  /** Every visible runtime: cordis config entries (read-only) plus GUI registry entries. */
  listRuntimes(signal?: AbortSignal): Promise<readonly RuntimeConfigView[]>
  /** Known harnesses present on the Host PATH (presence only; nothing executed). */
  detectKnownHarnesses(signal?: AbortSignal): Promise<readonly DetectedHarness[]>
  /** Register one new external runtime. */
  createRuntime(input: RuntimeConfigInput, signal?: AbortSignal): Promise<RuntimeConfigView>
  /** Edit one registered runtime (optimistic revision); omitted env values are preserved. */
  updateRuntime(
    input: RuntimeConfigPatch & { readonly expectedRevision: number },
    signal?: AbortSignal,
  ): Promise<RuntimeConfigView>
  /** Delete one registered runtime (sessions bound to it must be closed first). */
  deleteRuntime(id: string, expectedRevision?: number, signal?: AbortSignal): Promise<void>
  /** Enable or disable one registered runtime. */
  setRuntimeEnabled(id: string, enabled: boolean, signal?: AbortSignal): Promise<RuntimeConfigView>
  /** Connection check without creating a session. */
  probeRuntime(id: string, signal?: AbortSignal): Promise<AgentProbe>
  /** Discover the harness's own model ids through a short-lived probe session. */
  discoverRuntimeModels(id: string, signal?: AbortSignal): Promise<ModelDiscoveryResult>
  /** Discover models and reasoning levels for an unsaved launch spec. */
  discoverDraftModels(launch: DraftRuntimeLaunch, signal?: AbortSignal): Promise<ModelDiscoveryResult>
  acknowledgePromotion(sessionId: string, target: string): Promise<void>
  /** Explicitly promote a native session that recorded a virtual model selection. */
  promoteSession(sessionId: string, signal?: AbortSignal): Promise<string>
  /**
   * Enable or revoke native-subagent delegation for one live external
   * session. Enabling detaches the live connection so the harness picks the
   * tools up at the next prompt; it is refused while the session is busy,
   * cannot resume, or has no completed turn yet.
   */
  /** Cancel one harness-owned child session's foreground work (ADR-0016). */
  cancelChildSession(sessionId: string, signal?: AbortSignal): Promise<void>
  setNativeSubagents(
    sessionId: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<{ readonly enabled: boolean; readonly exposure: string }>
}

/**
 * Build the typed client over one Connection RPC handle.
 * @param rpc - `ctx.connection.rpc` (the generic logical-channel caller).
 * @returns the namespace client.
 */
export function createExternalAgentClient(rpc: ClientConnectionRpc): ExternalAgentRuntimeClient {
  /** Invoke one Remote method; `request` becomes the sole `args.request` field. */
  const call = async <T>(
    method: string,
    request: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<T> => {
    const endpoint = `${NAMESPACE}/${method}`
    const result: ConnectionRpcResult<unknown> = await rpc.call(
      CHANNEL,
      endpoint,
      { args: { request } },
      signal,
    )
    if (!result.ok) {
      const error = result.error
      throw new ExternalAgentRpcError(
        error.code,
        error.message,
        error.details as Readonly<Record<string, unknown>> | undefined,
      )
    }
    return result.value as T
  }

  return {
    listAgents: (signal) => call<readonly AgentDefinition[]>('listAgents', {}, signal),
    probeAgent: (agentId, signal) => call<AgentProbe>('probeAgent', { agentId }, signal),
    createExternalSession: async (agentId, cwd, signal) => {
      const value = await call<CreateExternalSessionValue>('createExternalSession', { agentId, cwd }, signal)
      return value.sessionId
    },
    getBinding: (sessionId, signal) => call<RuntimeBinding>('getBinding', { sessionId }, signal),
    listBindings: (signal) => call<readonly RuntimeBinding[]>('listBindings', {}, signal),
    configOptions: (sessionId, signal) =>
      call<readonly ConfigOption[]>('configOptions', { sessionId }, signal),
    setConfigOption: (sessionId, optionId, value, signal) =>
      call<readonly ConfigOption[]>('setConfigOption', { sessionId, optionId, value }, signal),
    respondToPermission: async (sessionId, requestId, outcome, signal) => {
      await call<void>('respondToPermission', { sessionId, requestId, outcome }, signal)
    },
    closeSession: async (sessionId, signal) => {
      await call<void>('closeSession', { sessionId }, signal)
    },
    listRuntimes: (signal) => call<readonly RuntimeConfigView[]>('listRuntimes', {}, signal),
    detectKnownHarnesses: (signal) => call<readonly DetectedHarness[]>('detectKnownHarnesses', {}, signal),
    createRuntime: (input, signal) => call<RuntimeConfigView>('createRuntime', { ...input }, signal),
    updateRuntime: (input, signal) => call<RuntimeConfigView>('updateRuntime', { ...input }, signal),
    deleteRuntime: async (id, expectedRevision, signal) => {
      await call<void>('deleteRuntime', { id, expectedRevision }, signal)
    },
    setRuntimeEnabled: (id, enabled, signal) =>
      call<RuntimeConfigView>('setRuntimeEnabled', { id, enabled }, signal),
    probeRuntime: (id, signal) => call<AgentProbe>('probeRuntime', { id }, signal),
    discoverRuntimeModels: (id, signal) =>
      call<ModelDiscoveryResult>('discoverRuntimeModels', { id }, signal),
    discoverDraftModels: (launch, signal) =>
      call<ModelDiscoveryResult>('discoverDraftModels', { ...launch }, signal),
    acknowledgePromotion: (sessionId, target) => call<void>('acknowledgePromotion', { sessionId, target }),
    promoteSession: async (sessionId, signal) => {
      const value = await call<{ sessionId: string }>('promoteSession', { sessionId }, signal)
      return value.sessionId
    },
    cancelChildSession: (sessionId, signal) => call<void>('cancelChildSession', { sessionId }, signal),
    setNativeSubagents: (sessionId, enabled, signal) =>
      call<{ enabled: boolean; exposure: string }>('setNativeSubagents', { sessionId, enabled }, signal),
  }
}
