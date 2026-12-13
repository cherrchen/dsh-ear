/**
 * Agent definitions: how the framework launches and identifies one external
 * harness. A definition describes launch facts only; the harness keeps its
 * own models, credentials, prompts, skills, MCP configuration and tools
 * (AD-01, AD-05).
 *
 * @module @dsh-ear/contracts/agent-definition
 */

import type { AgentDefinitionId, RuntimeId } from './ids.ts'
import type { JsonObject } from './json.ts'

/**
 * How the harness process obtains its environment (ADR-0010).
 *
 * - `minimal` (default): only a fixed set of system base variables
 *   (PATH/HOME/USER/SHELL/LANG/TMPDIR/XDG_* on POSIX, the SystemRoot/ComSpec/
 *   USERPROFILE family on Windows), plus {@link AgentLaunchSpec.passEnv}, plus
 *   the definition's `env`. Host-only secrets such as `DEEPSEEK_API_KEY` or
 *   `DSH_*` are NOT inherited.
 * - `inherit`: the complete Host process environment, plus the definition's
 *   `env`. This must be requested explicitly per runtime.
 */
export type HarnessEnvPolicy = 'inherit' | 'minimal'

/** How to start the harness process. */
export interface AgentLaunchSpec {
  /** Executable name or absolute path. */
  readonly command: string
  readonly args: readonly string[]
  /**
   * Environment variables ADDED to the policy environment. Values are user
   * configuration and may be sensitive: never log or persist them outside the
   * definition store.
   */
  readonly env?: Readonly<Record<string, string>>
  /**
   * Environment inheritance policy. Defaults to `minimal` (ADR-0010): old
   * definitions without the field also run minimal. Set `inherit` explicitly
   * when the harness needs the Host's own environment.
   */
  readonly envPolicy?: HarnessEnvPolicy
  /**
   * Extra Host variable NAMES passed through under the `minimal` policy (for
   * example a proxy or an API key the harness expects from the Host). Values
   * stay on the Host; names only are part of the definition.
   */
  readonly passEnv?: readonly string[]
}

/**
 * Host capabilities a harness may borrow from the host. Every entry defaults
 * to `false`: by default the harness uses only its own native tools (AD-05).
 */
export interface HostCapabilityOptIn {
  /** Advertise host file read/write to the harness (ACP `fs/*`). */
  readonly fileSystem?: boolean
  /** Advertise host terminals to the harness (ACP `terminal/*`). */
  readonly terminal?: boolean
}

/** One configured external agent. */
export interface AgentDefinition {
  readonly id: AgentDefinitionId
  readonly displayName: string
  /** The Agent Runtime Port implementation that speaks this harness's protocol. */
  readonly runtimeId: RuntimeId
  readonly launch: AgentLaunchSpec
  /**
   * Optional compatibility flavor (e.g. `codex`, `claude-code`) selecting a
   * runtime-specific extension. The generic path never depends on it.
   */
  readonly flavor?: string
  readonly hostCapabilities?: HostCapabilityOptIn
  /** Runtime-specific, JSON-serializable options interpreted only by the runtime named in `runtimeId`. */
  readonly runtimeOptions?: JsonObject
}

/** Authentication state as reported by the harness itself; the framework never handles credentials. */
export type AgentAuthState = 'authenticated' | 'required' | 'unknown'

/** Result of probing one definition without creating a session. */
export interface AgentProbe {
  readonly definitionId: AgentDefinitionId
  readonly reachable: boolean
  readonly auth: AgentAuthState
  /** Harness identity as self-reported during negotiation. */
  readonly agentInfo?: { readonly name: string; readonly version?: string; readonly title?: string }
  /** Negotiated protocol version, when the runtime has one. */
  readonly protocolVersion?: string | number
  /** Human-readable problems found while probing. */
  readonly problems: readonly string[]
}
