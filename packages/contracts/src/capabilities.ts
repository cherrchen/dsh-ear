/**
 * The capability model (AD-08). Capabilities describe what one connected
 * external harness actually negotiated — never what the framework wishes it
 * could do. An operation whose capability is unsupported must be refused with
 * `UNSUPPORTED`, not silently degraded into a different operation.
 *
 * @module @dsh-ear/contracts/capabilities
 */

/** One capability answer, with a reason whenever it is not supported. */
export type Capability = { readonly supported: true } | { readonly supported: false; readonly reason: string }

/** Shorthand for a supported capability. */
export const SUPPORTED: Capability = Object.freeze({ supported: true })

/**
 * @param reason - why the capability is unavailable.
 * @returns an unsupported capability answer.
 */
export function unsupportedCapability(reason: string): Capability {
  return Object.freeze({ supported: false, reason })
}

/** How contributed tools can reach a session of this harness. */
export type ToolInjectionMode =
  /** The harness accepts no host-provided tools. */
  | 'none'
  /** Tool endpoints can be supplied only when the native session is created or resumed. */
  | 'session-start'
  /** Tool endpoints can be added and removed while the native session is live. */
  | 'live'

/** Transports over which the harness can consume host-provided MCP tool endpoints. */
export type ToolEndpointTransport = 'stdio' | 'http' | 'sse'

/** Kinds of input content the harness accepts in a prompt. */
export interface InputCapabilities {
  /** Plain text is always accepted. */
  readonly text: true
  readonly image: Capability
  readonly audio: Capability
  /** Inline file/resource content embedded in the prompt. */
  readonly embeddedResource: Capability
  /** References (links) to resources the harness resolves itself. */
  readonly resourceLink: Capability
}

/** Session-level operations and their availability. */
export interface SessionCapabilities {
  /** Re-attach to the same native session after the runtime connection or host restarted. */
  readonly resume: Capability
  /** Re-attach and have the harness replay its own history (ACP `session/load`). */
  readonly load: Capability
  /** Native fork of an existing session. */
  readonly fork: Capability
  /** Enumerate the harness's native sessions. */
  readonly list: Capability
  /** Explicitly close a native session. */
  readonly close: Capability
  /** Deliver additional input into a running turn without cancelling it. */
  readonly steering: Capability
  /** Cancel a running turn. */
  readonly cancel: Capability
  /**
   * The harness accepts session-level instructions appended to its own
   * (ACP `systemPrompt` in `append` mode). Absent means never negotiated.
   */
  readonly systemPromptAppend?: Capability
  /**
   * The harness exposes child sessions it owns (ADR-0016). Absent until a
   * real live child announcement was observed — never claimed from negotiation
   * alone, since the protocol defines no agent capability for it.
   */
  readonly childSessions?: Capability
}

/** Capabilities of one connected external harness. */
export interface AgentCapabilities {
  readonly session: SessionCapabilities
  readonly input: InputCapabilities
  readonly tools: {
    readonly injection: ToolInjectionMode
    readonly transports: readonly ToolEndpointTransport[]
  }
  /** The harness may ask the host to approve its own operations. */
  readonly permissionRequests: Capability
  /** The harness publishes structured plans. */
  readonly plans: Capability
  /** The harness exposes runtime-owned configuration (model, mode, effort, …). */
  readonly configuration: Capability
  /** The harness reports token/cost usage for its turns. Absent until observed. */
  readonly usageReporting?: Capability
  /** The harness exposes a cache-management seam (keep-alive, …). Absent until negotiated. */
  readonly cacheManagement?: Capability
}

/** An all-unsupported capability set; adapters start from it and enable only what they negotiated. */
export function noCapabilities(reason = 'not negotiated'): AgentCapabilities {
  const no = unsupportedCapability(reason)
  return {
    session: { resume: no, load: no, fork: no, list: no, close: no, steering: no, cancel: no },
    input: { text: true, image: no, audio: no, embeddedResource: no, resourceLink: no },
    tools: { injection: 'none', transports: [] },
    permissionRequests: no,
    plans: no,
    configuration: no,
  }
}
