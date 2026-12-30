/**
 * Tool authority: the {@link ToolContributionApi} facade contributors see and
 * the {@link ToolInvocationGateway} every session endpoint calls back
 * through. It owns registration, attachment, grants, exposed-name derivation
 * and the audit trail; sessions own endpoint publication.
 *
 * Every invocation re-checks, in a fixed order: endpoint generation, session
 * state, exposed-name mapping, registration/contributor liveness, attachment,
 * grant validity, argument schema. Any failure becomes an `isError` result
 * with a stable reason and a {@link ToolAuditRecord}; the handler never runs.
 *
 * @module @dsh-ear/core/application/tool-authority
 */

import { RuntimeError, brandId, isRuntimeError } from '@dsh-ear/contracts'
import type {
  AgentCapabilities,
  ContributedToolDefinition,
  ContributedToolId,
  ContributedToolName,
  JsonObject,
  RuntimeSessionId,
  SessionState,
  ToolAuditRecord,
  ToolContributor,
  ToolContributorId,
  ToolDenialReason,
  ToolExecutionContext,
  ToolExecutionId,
  ToolExposure,
  ToolGrant,
  ToolGrantId,
  ToolGrantOptions,
  ToolHandler,
  ToolRegistration,
  SessionToolView,
  ExecutionBoundary,
} from '@dsh-ear/contracts'
import { isAttachedState } from '../domain/session-state.ts'
import { isValidToolName, resolveExposedNames } from '../domain/tool-names.ts'
import { toolExposureBlocker } from '../domain/capabilities.ts'
import type { HostServices } from '../ports/host-capability.ts'
import type { SchemaValidatorPort, CompiledSchema } from '../ports/schema-validator.ts'
import type {
  ExposedToolDescriptor,
  ToolExposurePort,
  ToolInvocationGateway,
  ToolInvocationResult,
} from '../ports/tool-exposure.ts'

/** What the session side must offer the authority for one session. */
export interface SessionEndpointRecord {
  /** Generation of the endpoint the session currently points at. */
  readonly generation: number
  /** Exposed name → tool id for that generation. */
  readonly names: ReadonlyMap<string, ContributedToolId>
}

/** The session surface the authority needs; implemented by RuntimeSession. */
export interface SessionToolContext {
  readonly id: RuntimeSessionId
  state(): SessionState
  /** Execution boundary; `cancel-requested` denies new invocations. */
  executionBoundary(): ExecutionBoundary
  capabilities(): AgentCapabilities | undefined
  endpointRecord(): SessionEndpointRecord | undefined
  /** Whether the endpoint handle is still open (not closed by detach/crash/close). */
  endpointOpen(): boolean
  /**
   * Re-publish this session's attached tools on its live endpoint
   * (live-injection harnesses only; a no-op otherwise).
   */
  syncToolEndpoint(): Promise<void>
}

interface Attachment {
  /** Endpoint generation this tool was last published on. */
  publishedGeneration?: number
  /** Whether the last publish happened at native create/re-attach (`exposed`)
   *  or mid-session (`refresh-unverified`). */
  publishedVia?: 'attach' | 'live'
}

interface GrantRecord {
  readonly grantId: ToolGrantId
  readonly issuedAt: number
  readonly expiresAt?: number
  readonly maxCalls?: number
  used: number
  revoked: boolean
}

interface ToolRecord {
  readonly toolId: ContributedToolId
  readonly contributorId: ToolContributorId
  readonly contributor: ContributorState
  readonly name: ContributedToolName
  readonly definition: ContributedToolDefinition
  readonly handler: ToolHandler
  readonly compiled: CompiledSchema
  disposed: boolean
  readonly attachments: Map<RuntimeSessionId, Attachment>
  /** At most one live grant per (tool, session); re-granting replaces it. */
  readonly grants: Map<RuntimeSessionId, GrantRecord>
}

interface ContributorState {
  readonly id: ToolContributorId
  facade: ToolContributor
  disposed: boolean
  generation: number
  readonly byName: Map<ContributedToolName, ToolRecord>
}

interface InFlightExecution {
  readonly executionId: ToolExecutionId
  readonly sessionId: RuntimeSessionId
  readonly toolId: ContributedToolId
  readonly grantId: ToolGrantId
  readonly controller: AbortController
}

export interface ToolAuthorityDeps {
  readonly sessions: (id: RuntimeSessionId) => SessionToolContext | undefined
  readonly host: HostServices
  readonly schemaValidator: SchemaValidatorPort
  readonly toolExposure?: ToolExposurePort
  readonly defaultToolTimeoutMs: number
  readonly onAudit?: (record: ToolAuditRecord) => void
}

/** Content published for one session's endpoint. */
export interface EndpointContent {
  readonly guidance?: string
  readonly descriptors: readonly ExposedToolDescriptor[]
  /** Exposed name → tool id for the generation being published. */
  readonly names: ReadonlyMap<string, ContributedToolId>
}

export class ToolAuthority implements ToolInvocationGateway {
  private readonly contributors = new Map<ToolContributorId, ContributorState>()
  private readonly tools = new Map<ContributedToolId, ToolRecord>()
  private readonly executions = new Map<ToolExecutionId, InFlightExecution>()

  constructor(private readonly deps: ToolAuthorityDeps) {}

  // ------------------------------------------------------------------
  // ToolContributionApi
  // ------------------------------------------------------------------

  contributor(id: ToolContributorId): ToolContributor {
    let state = this.contributors.get(id)
    // A disposed contributor id is recyclable: plugin reload (cordis entry
    // re-apply) asks for the same id again and must get a live facade whose
    // generation continues, so re-registered toolIds never collide with the
    // disposed records' audit trail.
    if (state === undefined || state.disposed) {
      state = {
        id,
        disposed: false,
        generation: state?.generation ?? 0,
        byName: new Map(),
        facade: undefined as unknown as ToolContributor,
      }
      state.facade = this.buildFacade(state)
      this.contributors.set(id, state)
    }
    return state.facade
  }

  private buildFacade(c: ContributorState): ToolContributor {
    return {
      id: c.id,
      register: (definition, handler) => this.register(c, definition, handler),
      attach: (sessionId, toolId) => this.attach(c, sessionId, toolId),
      detach: (sessionId, toolId) => this.detach(c, sessionId, toolId),
      grant: (sessionId, toolId, options) => this.grant(c, sessionId, toolId, options),
      revoke: (grantId) => this.revoke(c, grantId),
      list: (sessionId) => this.list(c, sessionId),
      dispose: () => this.disposeContributor(c),
    }
  }

  private register(
    c: ContributorState,
    definition: ContributedToolDefinition,
    handler: ToolHandler,
  ): ToolRegistration {
    if (c.disposed) throw this.invalidState(`contributor ${c.id} is disposed`)
    if (!isValidToolName(definition.name)) {
      throw this.invalidInput(`invalid contributed tool name: ${String(definition.name)}`)
    }
    if (c.byName.has(definition.name)) {
      throw new RuntimeError('CONFLICT', `tool ${definition.name} is already registered`, {
        details: { contributor: c.id, name: definition.name },
      })
    }
    let compiled: CompiledSchema
    try {
      compiled = this.deps.schemaValidator.compile(definition.inputSchema)
    } catch (error) {
      if (isRuntimeError(error)) throw error
      throw this.invalidInput(`inputSchema of ${definition.name} failed to compile`, error)
    }
    c.generation += 1
    const toolId = brandId<ContributedToolId>(`${c.id}/${definition.name}#${c.generation}`)
    const record: ToolRecord = {
      toolId,
      contributorId: c.id,
      contributor: c,
      name: definition.name,
      definition,
      handler,
      compiled,
      disposed: false,
      attachments: new Map(),
      grants: new Map(),
    }
    c.byName.set(definition.name, record)
    this.tools.set(toolId, record)
    return { toolId, dispose: () => this.disposeRegistration(record) }
  }

  private async attach(
    c: ContributorState,
    sessionId: RuntimeSessionId,
    toolId: ContributedToolId,
  ): Promise<ToolExposure> {
    if (c.disposed) throw this.invalidState(`contributor ${c.id} is disposed`)
    const record = this.ownRecord(c, toolId)
    const session = this.requireSession(sessionId)
    this.requireAttachable(session)
    if (!record.attachments.has(sessionId)) record.attachments.set(sessionId, {})
    const capabilities = session.capabilities()
    if (capabilities?.tools.injection === 'live' && isAttachedState(session.state())) {
      try {
        await session.syncToolEndpoint()
      } catch (error) {
        this.deps.host.logger.warn('tool endpoint sync failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return this.exposureFor(session, record)
  }

  private async detach(
    c: ContributorState,
    sessionId: RuntimeSessionId,
    toolId: ContributedToolId,
  ): Promise<void> {
    if (c.disposed) throw this.invalidState(`contributor ${c.id} is disposed`)
    const record = this.ownRecord(c, toolId)
    if (!record.attachments.delete(sessionId)) return
    this.abortExecutionsForPair(sessionId, toolId)
    const session = this.deps.sessions(sessionId)
    if (session !== undefined && isAttachedState(session.state())) {
      try {
        await session.syncToolEndpoint()
      } catch (error) {
        this.deps.host.logger.warn('tool endpoint sync failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private grant(
    c: ContributorState,
    sessionId: RuntimeSessionId,
    toolId: ContributedToolId,
    options?: ToolGrantOptions,
  ): ToolGrant {
    if (c.disposed) throw this.invalidState(`contributor ${c.id} is disposed`)
    const record = this.ownRecord(c, toolId)
    const session = this.requireSession(sessionId)
    this.requireAttachable(session)
    if (!record.attachments.has(sessionId)) {
      throw this.invalidState(`tool ${toolId} is not attached to session ${sessionId}`)
    }
    const now = this.deps.host.clock.now()
    const grant: GrantRecord = {
      grantId: brandId<ToolGrantId>(this.deps.host.ids.mint('grant')),
      issuedAt: now,
      used: 0,
      revoked: false,
      ...(options?.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
      ...(options?.maxCalls !== undefined ? { maxCalls: options.maxCalls } : {}),
    }
    record.grants.set(sessionId, grant)
    return {
      grantId: grant.grantId,
      sessionId,
      toolId,
      issuedAt: now,
      ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
      ...(grant.maxCalls !== undefined ? { maxCalls: grant.maxCalls } : {}),
    }
  }

  private revoke(c: ContributorState, grantId: ToolGrantId): void {
    if (c.disposed) return
    for (const record of c.byName.values()) {
      for (const grant of record.grants.values()) {
        if (grant.grantId === grantId) {
          grant.revoked = true
          this.abortExecutionsForGrant(grantId)
          return
        }
      }
    }
  }

  private list(c: ContributorState, sessionId: RuntimeSessionId): readonly SessionToolView[] {
    if (c.disposed) return []
    const session = this.deps.sessions(sessionId)
    if (session === undefined) return []
    const views: SessionToolView[] = []
    for (const record of c.byName.values()) {
      if (!record.attachments.has(sessionId)) continue
      views.push({
        toolId: record.toolId,
        contributor: c.id,
        definition: record.definition,
        exposure: this.exposureFor(session, record),
        authorized: this.grantValidNow(record, sessionId),
      })
    }
    return views
  }

  private async disposeContributor(c: ContributorState): Promise<void> {
    if (c.disposed) return
    c.disposed = true
    for (const record of [...c.byName.values()]) {
      await this.disposeRegistration(record)
    }
  }

  private async disposeRegistration(record: ToolRecord): Promise<void> {
    if (record.disposed) return
    record.disposed = true
    record.contributor.byName.delete(record.name)
    this.tools.delete(record.toolId)
    const sessionIds = [...record.attachments.keys()]
    record.attachments.clear()
    record.grants.clear()
    this.abortExecutionsForTool(record.toolId)
    for (const sessionId of sessionIds) {
      const session = this.deps.sessions(sessionId)
      if (session !== undefined && isAttachedState(session.state())) {
        try {
          await session.syncToolEndpoint()
        } catch (error) {
          this.deps.host.logger.warn('tool endpoint sync failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
  }

  // ------------------------------------------------------------------
  // Session-facing internals (called by RuntimeSession)
  // ------------------------------------------------------------------

  /** Live, non-disposed records attached to `sessionId`, in stable tool-id order. */
  attachedTools(sessionId: RuntimeSessionId): readonly ToolRecord[] {
    const records: ToolRecord[] = []
    for (const record of this.tools.values()) {
      if (!record.disposed && record.attachments.has(sessionId)) records.push(record)
    }
    records.sort((a, b) => (a.toolId < b.toolId ? -1 : a.toolId > b.toolId ? 1 : 0))
    return records
  }

  /**
   * The descriptors and exposed-name mapping for `sessionId`'s next publish.
   * Collision suffixes are resolved fresh for every generation.
   */
  endpointContent(sessionId: RuntimeSessionId): EndpointContent {
    const records = this.attachedTools(sessionId)
    const entries = records.map((record) => ({
      key: record.toolId,
      contributorId: record.contributorId,
      name: record.name,
    }))
    const byKey = resolveExposedNames(entries)
    const names = new Map<string, ContributedToolId>()
    const descriptors: ExposedToolDescriptor[] = []
    for (const record of records) {
      const exposedName = byKey.get(record.toolId)
      if (exposedName === undefined) continue
      names.set(exposedName, record.toolId)
      descriptors.push({
        exposedName,
        ...(record.definition.title !== undefined ? { title: record.definition.title } : {}),
        description: record.definition.description,
        inputSchema: record.definition.inputSchema,
        ...(record.definition.outputSchema !== undefined
          ? { outputSchema: record.definition.outputSchema }
          : {}),
        ...(record.definition.annotations !== undefined
          ? { annotations: { ...record.definition.annotations } }
          : {}),
      })
    }
    const guidance = [
      ...new Set(records.map((r) => r.definition.sessionInstructions?.trim()).filter(Boolean)),
    ].join('\n')
    return { descriptors, names, ...(guidance ? { guidance } : {}) }
  }

  /** Mark every attachment of `sessionId` as published at native create/re-attach. */
  markEndpointExposed(sessionId: RuntimeSessionId, generation: number): void {
    for (const record of this.tools.values()) {
      const attachment = record.attachments.get(sessionId)
      if (attachment !== undefined) {
        attachment.publishedGeneration = generation
        attachment.publishedVia = 'attach'
      }
    }
  }

  /** Mark every attachment of `sessionId` as published by a live mid-session update. */
  markLivePublished(sessionId: RuntimeSessionId, generation: number): void {
    for (const record of this.tools.values()) {
      const attachment = record.attachments.get(sessionId)
      if (attachment !== undefined) {
        attachment.publishedGeneration = generation
        attachment.publishedVia = 'live'
      }
    }
  }

  /**
   * The session reached a terminal state (`closed` or `failed`): every
   * attachment and grant of that session is void and in-flight executions are
   * aborted. Detach/crash keeps both — a later re-attach republishes.
   */
  sessionEnded(sessionId: RuntimeSessionId): void {
    for (const record of this.tools.values()) {
      record.attachments.delete(sessionId)
      record.grants.delete(sessionId)
    }
    this.abortExecutionsForSession(sessionId)
  }

  /** Abort every in-flight execution of `sessionId` (cancel initiation calls this). */
  abortExecutionsForSession(sessionId: RuntimeSessionId): void {
    for (const execution of this.executions.values()) {
      if (execution.sessionId === sessionId) execution.controller.abort()
    }
  }

  /** Dispose every contributor (service teardown). */
  async dispose(): Promise<void> {
    for (const contributor of [...this.contributors.values()]) {
      await this.disposeContributor(contributor)
    }
  }

  // ------------------------------------------------------------------
  // ToolInvocationGateway
  // ------------------------------------------------------------------

  async invoke(request: {
    readonly sessionId: RuntimeSessionId
    readonly endpointGeneration: number
    readonly exposedName: string
    readonly arguments: unknown
    readonly signal: AbortSignal
  }): Promise<ToolInvocationResult> {
    const executionId = brandId<ToolExecutionId>(this.deps.host.ids.mint('exec'))
    const sessionId = request.sessionId

    const audit = (toolId: ContributedToolId | undefined, outcome: ToolAuditRecord['outcome']): void => {
      const record: ToolAuditRecord = {
        executionId,
        sessionId,
        toolId,
        at: this.deps.host.clock.now(),
        outcome,
      }
      try {
        this.deps.onAudit?.(record)
      } catch (error) {
        this.deps.host.logger.warn('tool audit callback failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    const deny = (reason: ToolDenialReason, toolId?: ContributedToolId): ToolInvocationResult => {
      audit(toolId, { kind: 'denied', reason })
      return { isError: true, content: [{ type: 'text', text: `tool call denied: ${reason}` }] }
    }

    const session = this.deps.sessions(sessionId)
    const endpoint = session?.endpointRecord()
    if (
      session === undefined ||
      endpoint === undefined ||
      endpoint.generation !== request.endpointGeneration
    ) {
      return deny('stale-tool-generation')
    }
    const state = session.state()
    if (state !== 'idle' && state !== 'running') return deny('session-not-active')
    if (session.executionBoundary() === 'cancel-requested') return deny('session-cancelling')
    const toolId = endpoint.names.get(request.exposedName)
    if (toolId === undefined) return deny('unknown-tool')
    const record = this.tools.get(toolId)
    if (record === undefined || record.disposed) return deny('tool-disposed', toolId)
    if (record.contributor.disposed) return deny('contributor-disposed', toolId)
    if (!record.attachments.has(sessionId)) return deny('not-attached', toolId)
    const grant = record.grants.get(sessionId)
    if (grant === undefined) return deny('no-grant', toolId)
    const now = this.deps.host.clock.now()
    if (grant.revoked) return deny('grant-revoked', toolId)
    if (grant.expiresAt !== undefined && now >= grant.expiresAt) return deny('grant-expired', toolId)
    if (grant.maxCalls !== undefined && grant.used >= grant.maxCalls) return deny('grant-exhausted', toolId)
    if (!isPlainObject(request.arguments)) return deny('invalid-arguments', toolId)
    const validation = record.compiled(request.arguments)
    if (!validation.valid) return deny('invalid-arguments', toolId)

    // Authorization succeeded: reserve one call before the handler runs.
    grant.used += 1

    const timeoutMs = record.definition.timeoutMs ?? this.deps.defaultToolTimeoutMs
    const controller = new AbortController()
    const execution: InFlightExecution = {
      executionId,
      sessionId,
      toolId,
      grantId: grant.grantId,
      controller,
    }
    this.executions.set(executionId, execution)

    const onOuterAbort = (): void => controller.abort()
    if (request.signal.aborted) controller.abort()
    else request.signal.addEventListener('abort', onOuterAbort, { once: true })

    let resolveTimeout!: (value: 'timeout') => void
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      resolveTimeout = resolve
    })
    const timer = setTimeout(() => {
      controller.abort()
      resolveTimeout('timeout')
    }, timeoutMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()

    const context: ToolExecutionContext = {
      executionId,
      sessionId,
      toolId,
      grantId: grant.grantId,
      signal: controller.signal,
    }
    const handlerOutcome = Promise.resolve()
      .then(() => record.handler(request.arguments as JsonObject, context))
      .then(
        (result) => ({ kind: 'ok' as const, result }),
        (error) => ({ kind: 'err' as const, error }),
      )

    try {
      const outcome = await Promise.race([handlerOutcome, timeoutPromise])
      if (outcome === 'timeout') {
        audit(toolId, { kind: 'failed', code: 'TIMEOUT' })
        return {
          isError: true,
          content: [{ type: 'text', text: 'tool execution timed out' }],
        }
      }
      if (outcome.kind === 'err') {
        audit(toolId, { kind: 'failed', code: 'INTERNAL' })
        const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error)
        return { isError: true, content: [{ type: 'text', text: `tool handler failed: ${message}` }] }
      }
      const result = outcome.result
      audit(toolId, { kind: 'succeeded', isError: result.isError ?? false })
      return {
        isError: result.isError ?? false,
        content: result.content,
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      }
    } finally {
      clearTimeout(timer)
      request.signal.removeEventListener('abort', onOuterAbort)
      this.executions.delete(executionId)
    }
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private exposureFor(session: SessionToolContext, record: ToolRecord): ToolExposure {
    const port = this.deps.toolExposure
    if (port === undefined) {
      return { state: 'unavailable', reason: 'no tool exposure port is configured' }
    }
    const capabilities = session.capabilities()
    if (capabilities === undefined) {
      return { state: 'pending' }
    }
    const blocker = toolExposureBlocker(capabilities, port.transports)
    if (blocker !== undefined) {
      return { state: 'unavailable', reason: blocker }
    }
    const attachment = record.attachments.get(session.id)
    const endpoint = session.endpointRecord()
    const onEndpoint =
      attachment?.publishedGeneration !== undefined &&
      endpoint !== undefined &&
      endpoint.generation === attachment.publishedGeneration &&
      session.endpointOpen()
    if (!onEndpoint) return { state: 'pending' }
    if (capabilities.tools.injection === 'session-start' || !isAttachedState(session.state())) {
      return { state: 'exposed' }
    }
    return attachment?.publishedVia === 'attach' ? { state: 'exposed' } : { state: 'refresh-unverified' }
  }

  private grantValidNow(record: ToolRecord, sessionId: RuntimeSessionId): boolean {
    const grant = record.grants.get(sessionId)
    if (grant === undefined || grant.revoked) return false
    const now = this.deps.host.clock.now()
    if (grant.expiresAt !== undefined && now >= grant.expiresAt) return false
    if (grant.maxCalls !== undefined && grant.used >= grant.maxCalls) return false
    return true
  }

  private ownRecord(c: ContributorState, toolId: ContributedToolId): ToolRecord {
    const record = this.tools.get(toolId)
    if (record === undefined) {
      throw new RuntimeError('NOT_FOUND', `unknown contributed tool: ${toolId}`, {
        details: { toolId },
      })
    }
    if (record.contributor !== c) {
      throw new RuntimeError('UNAUTHORIZED', `tool ${toolId} belongs to another contributor`, {
        details: { toolId },
      })
    }
    if (record.disposed) {
      throw this.invalidState(`tool ${toolId} is disposed`)
    }
    return record
  }

  private requireSession(sessionId: RuntimeSessionId): SessionToolContext {
    const session = this.deps.sessions(sessionId)
    if (session === undefined) {
      throw new RuntimeError('NOT_FOUND', `unknown session: ${sessionId}`, {
        details: { sessionId },
      })
    }
    return session
  }

  private requireAttachable(session: SessionToolContext): void {
    const state = session.state()
    if (state === 'closing' || state === 'closed' || state === 'failed') {
      throw this.invalidState(`session ${session.id} is ${state}`)
    }
  }

  private abortExecutionsForGrant(grantId: ToolGrantId): void {
    for (const execution of this.executions.values()) {
      if (execution.grantId === grantId) execution.controller.abort()
    }
  }

  private abortExecutionsForTool(toolId: ContributedToolId): void {
    for (const execution of this.executions.values()) {
      if (execution.toolId === toolId) execution.controller.abort()
    }
  }

  private abortExecutionsForPair(sessionId: RuntimeSessionId, toolId: ContributedToolId): void {
    for (const execution of this.executions.values()) {
      if (execution.sessionId === sessionId && execution.toolId === toolId) {
        execution.controller.abort()
      }
    }
  }

  private invalidState(message: string): RuntimeError {
    return new RuntimeError('INVALID_STATE', message)
  }

  private invalidInput(message: string, cause?: unknown): RuntimeError {
    return new RuntimeError('INVALID_INPUT', message, cause === undefined ? {} : { cause })
  }
}

/** Plain-object check for invocation arguments (arrays and null rejected). */
function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
