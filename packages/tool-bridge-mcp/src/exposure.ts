/**
 * `createMcpToolExposure`: the {@link ToolExposurePort} implementation that
 * publishes one session's contributed tools as a real MCP endpoint.
 *
 * Transport selection per `open()`: `http` whenever the harness offers it
 * (loopback Streamable HTTP — no extra process), otherwise `stdio` (the
 * package's proxy bin relaying to a loopback socket). `sse` is not served.
 *
 * @module @dsh-ear/tool-bridge-mcp/exposure
 */

import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { RuntimeError } from '@dsh-ear/contracts'
import type { ToolEndpointTransport } from '@dsh-ear/contracts'
import type { ToolExposurePort } from '@dsh-ear/core'
import { createEndpointState } from './endpoint-state.ts'
import { openHttpEndpoint } from './http-endpoint.ts'
import { openStdioEndpoint } from './stdio-endpoint.ts'

/** Options for {@link createMcpToolExposure}. */
export interface McpToolExposureOptions {
  /**
   * Absolute path of the stdio proxy script handed to the harness. Defaults
   * to `bin/mcp-stdio-proxy.mjs` next to this package's root — which, once
   * inlined into the plugin bundle, resolves to the plugin's own `bin/`
   * copy shipped in the tarball.
   */
  readonly proxyPath?: string
  /**
   * Pre-auth deadline for stdio endpoint sockets, in milliseconds. Defaults
   * to the endpoint's own 10s constant; exposed for tests.
   */
  readonly authTimeoutMs?: number
}

/**
 * Create the MCP tool-exposure port.
 * @param options - optional overrides (mainly the proxy script location).
 * @returns a port serving `stdio` and `http` MCP endpoints.
 */
export function createMcpToolExposure(options: McpToolExposureOptions = {}): ToolExposurePort {
  const proxyPath = options.proxyPath ?? fileURLToPath(new URL('../bin/mcp-stdio-proxy.mjs', import.meta.url))
  const transports: readonly ToolEndpointTransport[] = ['stdio', 'http']
  let generation = 0
  return {
    transports,
    async open(request) {
      generation += 1
      const state = createEndpointState(
        // Keep model-visible tool names stable across reattachment. The
        // gateway still authenticates each fresh endpoint generation.
        `ear-tools-${createHash('sha256').update(request.sessionId).digest('hex').slice(0, 12)}`,
        request.sessionId,
        generation,
        request.gateway,
      )
      if (request.transports.includes('http')) {
        return openHttpEndpoint(state)
      }
      if (request.transports.includes('stdio')) {
        return openStdioEndpoint(state, proxyPath, { authTimeoutMs: options.authTimeoutMs })
      }
      throw new RuntimeError(
        'UNSUPPORTED',
        `no servable tool endpoint transport in [${request.transports.join(', ')}]`,
      )
    },
  }
}
