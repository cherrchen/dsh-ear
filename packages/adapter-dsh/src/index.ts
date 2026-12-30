/**
 * `@dsh-ear/adapter-dsh` — the DSH-side integration adapter (ADR-0004).
 *
 * Public surface: the cordis services the composition root mounts
 * ({@link DshIntegrationService}, {@link ExternalAgentRuntimeRemoteService}),
 * the shared binding store opener, and the inbox projection definition.
 * Everything else is module-private by design — the `appendPluginRecord`
 * call lives in exactly one file (ADR-0007).
 *
 * @module @dsh-ear/adapter-dsh
 */

export { DshIntegrationService } from './service.ts'
export type { DshIntegrationConfig } from './service.ts'
export { ExternalAgentRuntimeRemoteService } from './remote.ts'
export { openBindingStore } from './persistence/binding-store.ts'
export type { OpenedBindingStore } from './persistence/binding-store.ts'
export { inboxProjectionDefinition, inboxProjectionSchema, ExternalInbox } from './agent/inbox.ts'
export {
  createExternalSession,
  resumeExternalSession,
  mintExternalSessionId,
  EXTERNAL_SESSION_AGENT_PRESET,
} from './lifecycle/transactions.ts'
export type { LifecycleDeps, LiveExternalAgent } from './lifecycle/transactions.ts'
export { installCreationVeto } from './lifecycle/veto.ts'
export { installPresetSelectGuard } from './lifecycle/preset-guard.ts'
export type { PresetFreePredicate, PresetGuardHost } from './lifecycle/preset-guard.ts'
export { SessionRecordWriter, DELTA_FLUSH_MS } from './persistence/plugin-records.ts'
export type {
  ExternalAgentRecord,
  ExternalCapabilitiesRecord,
  ExternalBindingRecord,
} from './persistence/plugin-records.ts'
export {
  externalAgentRuntimeProjectionDefinition,
  externalAgentRuntimeProjectionSchema,
} from './projection/external-runtime.ts'
export { ExternalAgent } from './agent/external-agent.ts'
export type { ExternalAgentDeps } from './agent/external-agent.ts'
export { createExternalModel, EXTERNAL_MODEL_PROVIDER } from './agent/model.ts'
export type { ExternalModelHooks } from './agent/model.ts'
export {
  openRuntimeConfigStore,
  externalAgentNativeDomain,
  normalizeRuntimeInput,
  definitionOf,
  RUNTIME_ID_PATTERN,
} from './native/runtime-config.ts'
export type {
  OpenedRuntimeConfigStore,
  RuntimeConfigEntry,
  RuntimeConfigInput,
  RuntimeConfigStore,
  RuntimeReasoning,
  RuntimeReasoningEffort,
} from './native/runtime-config.ts'
export { ExternalAgentNativeService } from './native/service.ts'
export type {
  ConfiguredRuntime,
  DiscoverRuntimeModels,
  ExternalAgentNativeConfig,
  ModelDiscoveryResult,
  RuntimeConfigView,
} from './native/service.ts'
export { createVirtualModelAdapter } from './native/virtual-models.ts'
export type { VirtualModelAdapter, VirtualModelRoute, VirtualModelRoutes } from './native/virtual-models.ts'
export { detectKnownHarnesses, resolveExecutable } from './native/harness-detection.ts'
export type { DetectedHarness, KnownHarnessDefinition } from './native/harness-detection.ts'
export { markPromotedSession, registerSessionRecordStore } from './persistence/plugin-records.ts'
export type { ExternalPromotionRecord } from './persistence/plugin-records.ts'
export { userMessageToInput } from './agent/content.ts'
export { turnEndReasonFor, cancelCauseFor } from './agent/outcomes.ts'
