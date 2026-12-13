/**
 * `@dsh-ear/adapter-acp` — the Generic ACP Adapter: an
 * {@link AgentRuntimePort} implementation over
 * `@agentclientprotocol/sdk` (stable v1) speaking to harnesses over stdio.
 *
 * @module @dsh-ear/adapter-acp
 */

import type { AgentRuntimePort } from '@dsh-ear/core'
import { createAcpRuntime as createRuntime } from './runtime.ts'
import type { AcpRuntimeOptions } from './runtime.ts'

export type { AcpRuntimeOptions }
export type { AcpFlavor } from './flavors/index.ts'
export { ACP_MODE_OPTION_ID } from './projection/config-options.ts'
export {
  buildLaunchEnv,
  POSIX_BASE_ENV,
  WINDOWS_BASE_ENV,
  resolveProcessCwd,
  STDERR_TAIL_BYTES,
} from './transport/acp-process.ts'
export type { AcpProcess, AcpProcessExit, SpawnImpl } from './transport/acp-process.ts'

/**
 * Create the Generic ACP Adapter runtime.
 * @param options - flavors, transcript tap, spawn override, shutdown grace.
 * @returns an {@link AgentRuntimePort} with `id === 'acp'`.
 */
export function createAcpRuntime(options?: AcpRuntimeOptions): AgentRuntimePort {
  return createRuntime(options ?? {})
}
