/**
 * Capability negotiation for the Generic ACP Adapter: maps the agent's
 * self-reported `AgentCapabilities` onto the framework's
 * {@link AgentCapabilities} contract, starting from `noCapabilities()` so
 * nothing is claimed that was not negotiated (AD-08).
 *
 * @module @dsh-ear/adapter-acp/protocol/capabilities
 */

import type { AgentCapabilities as AcpAgentCapabilities } from '@agentclientprotocol/sdk'
import type { AgentCapabilities, Capability, ResumeStrategy, ToolEndpointTransport } from '@dsh-ear/contracts'
import { SUPPORTED, unsupportedCapability } from '@dsh-ear/contracts'

function supported(): Capability {
  return SUPPORTED
}

function unsupported(reason: string): Capability {
  return unsupportedCapability(reason)
}

/** Per-session facts that refine the connection-level capability set. */
export interface SessionNegotiation {
  /** `configOptions` or legacy `modes` were returned by the session call. */
  readonly hasConfiguration: boolean
}

/**
 * Connection-level capabilities from the `initialize` response. `acp` may be
 * undefined when the agent omitted `agentCapabilities` entirely.
 */
export function mapAgentCapabilities(acp: AcpAgentCapabilities | undefined): AgentCapabilities {
  const sessionCaps = acp?.sessionCapabilities
  const promptCaps = acp?.promptCapabilities
  const mcpCaps = acp?.mcpCapabilities

  const session = {
    resume:
      sessionCaps?.resume !== undefined && sessionCaps?.resume !== null
        ? supported()
        : unsupported('agent did not advertise sessionCapabilities.resume'),
    load: acp?.loadSession === true ? supported() : unsupported('agent did not advertise loadSession'),
    fork: unsupported('ACP v1 has no session/fork in the stable entrypoint'),
    list:
      sessionCaps?.list !== undefined && sessionCaps?.list !== null
        ? supported()
        : unsupported('agent did not advertise sessionCapabilities.list'),
    close:
      sessionCaps?.close !== undefined && sessionCaps?.close !== null
        ? supported()
        : unsupported('agent did not advertise sessionCapabilities.close'),
    steering: unsupported('ACP v1 has no mid-turn input channel'),
    cancel: supported(),
    systemPromptAppend:
      sessionCaps?.systemPrompt !== undefined && sessionCaps?.systemPrompt !== null
        ? supported()
        : unsupported('agent did not advertise sessionCapabilities.systemPrompt'),
  }

  const transports: ToolEndpointTransport[] = ['stdio']
  if (mcpCaps?.http === true) transports.push('http')
  if (mcpCaps?.sse === true) transports.push('sse')

  return {
    session,
    input: {
      text: true,
      image:
        promptCaps?.image === true
          ? supported()
          : unsupported('agent did not advertise promptCapabilities.image'),
      audio:
        promptCaps?.audio === true
          ? supported()
          : unsupported('agent did not advertise promptCapabilities.audio'),
      embeddedResource:
        promptCaps?.embeddedContext === true
          ? supported()
          : unsupported('agent did not advertise promptCapabilities.embeddedContext'),
      // Resource links are baseline ACP content; every prompt accepts them.
      resourceLink: supported(),
    },
    tools: {
      // ACP v1 delivers MCP servers only at session create/load/resume.
      injection: transports.length > 0 ? 'session-start' : 'none',
      transports,
    },
    permissionRequests: supported(),
    plans: supported(),
    // Claimed only when a live session actually reports usage — see
    // `AcpSession.emitUpdate` for the refinement.
    usageReporting: unsupported('no usage observed'),
    // ACP v1 negotiates no cache-management operation.
    cacheManagement: unsupported('no negotiated cache operation'),
    // Refined per session: only sessions that return configOptions/modes get it.
    configuration: unsupported('no configuration options or modes reported for this session'),
  }
}

/** Best re-attach strategy this connection negotiated. */
export function resumeStrategyFor(caps: AgentCapabilities): ResumeStrategy {
  if (caps.session.resume.supported) return 'resume'
  if (caps.session.load.supported) return 'load'
  return 'none'
}

/**
 * Per-session capability refinement: `configuration` becomes supported iff the
 * session response carried `configOptions` or legacy `modes`.
 */
export function refineSessionCapabilities(
  base: AgentCapabilities,
  session: SessionNegotiation,
): AgentCapabilities {
  if (!session.hasConfiguration) return base
  return {
    ...base,
    configuration: {
      supported: true,
    },
  }
}

/** Human-readable summary for probe results. */
export function capabilitySummary(caps: AgentCapabilities): string {
  const on: string[] = []
  const off: string[] = []
  const check = (name: string, cap: Capability): void => {
    ;(cap.supported ? on : off).push(name)
  }
  check('resume', caps.session.resume)
  check('load', caps.session.load)
  check('list', caps.session.list)
  check('close', caps.session.close)
  check('cancel', caps.session.cancel)
  check('image', caps.input.image)
  check('audio', caps.input.audio)
  check('configuration', caps.configuration)
  return `supported: ${on.join(', ') || 'none'}; unsupported: ${off.join(', ') || 'none'}`
}
