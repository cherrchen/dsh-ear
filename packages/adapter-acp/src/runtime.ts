/**
 * The Generic ACP Adapter's runtime port: `probe` negotiates without a
 * session, `connect` spawns the harness process, performs `initialize` and
 * returns a live {@link AcpConnection}.
 *
 * @module @dsh-ear/adapter-acp/runtime
 */

import { client, methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import type {
  AnyMessage,
  ClientApp,
  ClientConnection,
  InitializeResponse,
  Stream,
} from '@agentclientprotocol/sdk'
import type { AgentDefinition, AgentProbe, RuntimeFailure, RuntimeId } from '@dsh-ear/contracts'
import { RuntimeError, brandId } from '@dsh-ear/contracts'
import type { AgentRuntimePort, HostServices, RuntimeConnection } from '@dsh-ear/core'
import { spawnAcpProcess } from './transport/acp-process.ts'
import type { AcpProcess, AcpProcessExit, SpawnImpl } from './transport/acp-process.ts'
import { mapAgentCapabilities, resumeStrategyFor } from './protocol/capabilities.ts'
import { toAcpError } from './protocol/errors.ts'
import { registerHostServiceHandlers } from './protocol/host-services.ts'
import { AcpConnection } from './session/connection.ts'
import type { AdvertisedAuthMethod } from './session/connection.ts'
import { resolveFlavor } from './flavors/index.ts'
import type { AcpFlavor } from './flavors/index.ts'

/** Options for {@link createAcpRuntime}. */
export interface AcpRuntimeOptions {
  /** Extra compatibility flavors; `AgentDefinition.flavor` selects one. */
  readonly flavors?: readonly AcpFlavor[]
  /**
   * Optional wire tap: called with every JSON-RPC message in each direction.
   * Used by the protocol-replay capture tooling; never enabled in production.
   */
  readonly transcript?: (direction: 'in' | 'out', message: unknown) => void
  /** Injectable process spawner (tests). */
  readonly spawn?: SpawnImpl
  /** Grace period between SIGTERM and SIGKILL on process-tree shutdown. */
  readonly shutdownGraceMs?: number
}

const DEFAULT_SHUTDOWN_GRACE_MS = 3_000
const CLIENT_INFO = { name: '@dsh-ear/adapter-acp', version: '0.0.0' } as const

/** Holder the agent→client handlers read; set once negotiation completes. */
interface ConnectionRef {
  current?: AcpConnection
}

function exitFailure(proc: AcpProcess, exit: AcpProcessExit): RuntimeFailure {
  if (exit.spawnError !== undefined) {
    return {
      code: 'RUNTIME_START_FAILED',
      message: `harness process could not start: ${exit.spawnError.message}`,
      details: { spawnError: exit.spawnError.message },
    }
  }
  return {
    code: 'RUNTIME_EXITED',
    message: `harness process exited during negotiation (code ${exit.code ?? 'null'}, signal ${exit.signal ?? 'null'})`,
    details: {
      exitCode: exit.code,
      signal: exit.signal,
      stderr: proc.stderrTail(),
    },
  }
}

function exitRuntimeError(proc: AcpProcess, exit: AcpProcessExit): RuntimeError {
  const failure = exitFailure(proc, exit)
  return new RuntimeError(failure.code, failure.message, {
    ...(failure.details === undefined ? {} : { details: failure.details }),
  })
}

/** Wrap the ACP stream so every message is reported to the transcript tap. */
function tapStream(stream: Stream, transcript: AcpRuntimeOptions['transcript']): Stream {
  if (transcript === undefined) return stream
  const inTap = new TransformStream<AnyMessage, AnyMessage>({
    transform(message, controller) {
      transcript('in', message)
      controller.enqueue(message)
    },
  })
  // WritableStream has no pipeThrough; delegate writes through a tap.
  const writer = stream.writable.getWriter()
  const writable = new WritableStream<AnyMessage>({
    async write(chunk) {
      transcript('out', chunk)
      await writer.write(chunk)
    },
    async close() {
      await writer.close()
    },
    async abort(reason) {
      await writer.abort(reason)
    },
  })
  return {
    writable,
    readable: stream.readable.pipeThrough(inTap),
  }
}

function buildClientCapabilities(definition: AgentDefinition, host: HostServices): Record<string, unknown> {
  const optIn = definition.hostCapabilities ?? {}
  return {
    // Display capability only (ADR-0016): the agent may then expose child
    // sessions it owns. Always advertised — never gated on host opt-ins.
    subagents: {},
    ...(optIn.fileSystem === true && host.fileSystem !== undefined
      ? { fs: { readTextFile: true, writeTextFile: true } }
      : {}),
    ...(optIn.terminal === true && host.terminals !== undefined ? { terminal: true } : {}),
  }
}

interface Negotiation {
  readonly response: InitializeResponse
  readonly proc: AcpProcess
  readonly conn: ClientConnection
}

/**
 * Spawn + `initialize` + wire agent→client routing. Throws a classified
 * RuntimeError on any failure; on throw the process is already terminated.
 */
async function negotiate(
  definition: AgentDefinition,
  host: HostServices,
  options: AcpRuntimeOptions,
  flavor: AcpFlavor | undefined,
  signal: AbortSignal | undefined,
  connectionRef: ConnectionRef,
): Promise<Negotiation> {
  const launch = flavor?.adjustLaunch?.(definition.launch) ?? definition.launch
  const probeDefinition = { ...definition, launch }
  const graceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS
  const proc = spawnAcpProcess(probeDefinition, {
    ...(options.spawn === undefined ? {} : { spawnImpl: options.spawn }),
    shutdownGraceMs: graceMs,
  })

  // Handlers read `connectionRef.current`; it stays undefined until the
  // caller finishes initialize and constructs the AcpConnection.
  const app: ClientApp = client({ name: 'dsh-ear-adapter-acp' })
    .onNotification(methods.client.session.update, ({ params }) => {
      connectionRef.current?.handleSessionNotification(params)
    })
    .onRequest(methods.client.session.requestPermission, ({ params, signal: requestSignal }) => {
      const current = connectionRef.current
      if (current === undefined) {
        return Promise.resolve({ outcome: { outcome: 'cancelled' as const } })
      }
      return current.handlePermissionRequest(params, requestSignal)
    })
  registerHostServiceHandlers(app, definition, host)

  const stream = tapStream(proc.stream, options.transcript)
  const conn = app.connect(stream)

  try {
    const request = conn.agent.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: buildClientCapabilities(definition, host),
        clientInfo: CLIENT_INFO,
      },
      signal === undefined ? undefined : { cancellationSignal: signal, stopWaitingOnCancel: true },
    )
    const response = (await Promise.race([
      request,
      proc.exited.then((exit) => {
        throw exitRuntimeError(proc, exit)
      }),
    ])) as InitializeResponse

    if (response.protocolVersion !== PROTOCOL_VERSION) {
      throw new RuntimeError('PROTOCOL_ERROR', 'agent negotiated an unsupported protocol version', {
        details: { expected: PROTOCOL_VERSION, representative: response.protocolVersion },
      })
    }
    return { response, proc, conn }
  } catch (error) {
    try {
      conn.close()
    } catch {
      // already closed
    }
    await proc.close(graceMs)
    if (error instanceof RuntimeError) throw error
    throw toAcpError(error, { operation: 'initialize' })
  }
}

/** The ACP adapter as an {@link AgentRuntimePort}. */
export function createAcpRuntime(options: AcpRuntimeOptions = {}): AgentRuntimePort {
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS

  async function probe(
    definition: AgentDefinition,
    host: HostServices,
    signal?: AbortSignal,
  ): Promise<AgentProbe> {
    const problems: string[] = []
    const flavor = resolveFlavor(options.flavors, definition.flavor)
    try {
      const { response, conn, proc } = await negotiate(definition, host, options, flavor, signal, {})
      try {
        conn.close()
      } finally {
        await proc.close(shutdownGraceMs)
      }
      const caps = mapAgentCapabilities(response.agentCapabilities)
      problems.push(
        `capabilities: resume=${caps.session.resume.supported ? 'yes' : 'no'}, ` +
          `load=${caps.session.load.supported ? 'yes' : 'no'}, ` +
          `close=${caps.session.close.supported ? 'yes' : 'no'}`,
      )
      const agentInfo = response.agentInfo
      return {
        definitionId: definition.id,
        reachable: true,
        // Credentials are never exercised by a probe; auth state stays unknown.
        auth: 'unknown',
        ...(agentInfo === undefined || agentInfo === null
          ? {}
          : {
              agentInfo: {
                name: agentInfo.name,
                version: agentInfo.version,
                ...(agentInfo.title === undefined || agentInfo.title === null
                  ? {}
                  : { title: agentInfo.title }),
              },
            }),
        protocolVersion: response.protocolVersion,
        problems,
      }
    } catch (error) {
      const failure =
        error instanceof RuntimeError
          ? error.toFailure()
          : {
              code: 'INTERNAL' as const,
              message: error instanceof Error ? error.message : String(error),
            }
      problems.push(`${failure.code}: ${failure.message}`)
      return {
        definitionId: definition.id,
        reachable: false,
        auth: 'unknown',
        problems,
      }
    }
  }

  async function connect(
    definition: AgentDefinition,
    host: HostServices,
    signal?: AbortSignal,
  ): Promise<RuntimeConnection> {
    const flavor = resolveFlavor(options.flavors, definition.flavor)
    const connectionRef: ConnectionRef = {}
    const { response, proc, conn } = await negotiate(definition, host, options, flavor, signal, connectionRef)

    const capabilities = mapAgentCapabilities(response.agentCapabilities)
    const resumeStrategy = resumeStrategyFor(capabilities)
    const authMethods: AdvertisedAuthMethod[] = (response.authMethods ?? []).map((method) => ({
      id: method.id,
      name: method.name,
    }))

    const connection = new AcpConnection({
      agentName: response.agentInfo?.name,
      conn,
      proc,
      host,
      flavor,
      capabilities,
      resumeStrategy,
      authMethods,
      shutdownGraceMs,
    })
    connectionRef.current = connection
    return connection
  }

  return { id: brandId<RuntimeId>('acp'), probe, connect }
}
