/**
 * Unit tests for {@link createMcpToolExposure}: transport selection, endpoint
 * descriptor honesty (loopback URL + bearer header / proxy command + env),
 * generation bookkeeping and close idempotency — without any MCP traffic.
 */

import { describe, expect, it } from 'vitest'
import { brandId } from '@dsh-ear/contracts'
import type { RuntimeSessionId } from '@dsh-ear/contracts'
import type { ToolInvocationGateway, ToolInvocationResult } from '@dsh-ear/core'
import { createMcpToolExposure } from '../../src/exposure.ts'
import type { McpToolExposureOptions } from '../../src/exposure.ts'

const SESSION = brandId<RuntimeSessionId>('session-1')

function stubGateway(result: ToolInvocationResult = { isError: false, content: [] }): {
  gateway: ToolInvocationGateway
  calls: { exposedName: string; endpointGeneration: number }[]
} {
  const calls: { exposedName: string; endpointGeneration: number }[] = []
  return {
    calls,
    gateway: {
      invoke: (request) => {
        calls.push({
          exposedName: request.exposedName,
          endpointGeneration: request.endpointGeneration,
        })
        return Promise.resolve(result)
      },
    },
  }
}

function port(options?: McpToolExposureOptions) {
  return createMcpToolExposure(options)
}

describe('createMcpToolExposure', () => {
  it('serves stdio and http', () => {
    expect([...port().transports].sort()).toEqual(['http', 'stdio'])
  })

  it('prefers http when the harness offers both', async () => {
    const exposure = port()
    const { gateway } = stubGateway()
    const handle = await exposure.open({
      sessionId: SESSION,
      transports: ['stdio', 'http'],
      gateway,
    })
    try {
      expect(handle.endpoint.transport).toBe('http')
      if (handle.endpoint.transport !== 'http') return
      expect(handle.endpoint.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/ear-mcp\/[0-9a-f-]{36}$/)
      expect(handle.endpoint.headers.authorization).toMatch(/^Bearer [A-Za-z0-9_-]{32}$/)
    } finally {
      await handle.close()
    }
  })

  it('falls back to stdio when http is not offered', async () => {
    const exposure = port()
    const { gateway } = stubGateway()
    const handle = await exposure.open({ sessionId: SESSION, transports: ['stdio'], gateway })
    try {
      const endpoint = handle.endpoint
      expect(endpoint.transport).toBe('stdio')
      if (endpoint.transport !== 'stdio') return
      expect(endpoint.command).toBe(process.execPath)
      expect(endpoint.args).toHaveLength(1)
      expect(endpoint.args[0]).toMatch(/mcp-stdio-proxy\.mjs$/)
      expect(endpoint.env.EAR_MCP_ENDPOINT).toMatch(/^tcp:\/\/127\.0\.0\.1:\d+$/)
      expect(endpoint.env.EAR_MCP_TOKEN).toMatch(/^[A-Za-z0-9_-]{32}$/)
    } finally {
      await handle.close()
    }
  })

  it('honors a proxyPath override', async () => {
    const exposure = port({ proxyPath: '/tmp/custom-proxy.mjs' })
    const { gateway } = stubGateway()
    const handle = await exposure.open({ sessionId: SESSION, transports: ['stdio'], gateway })
    try {
      expect(handle.endpoint.transport).toBe('stdio')
      if (handle.endpoint.transport !== 'stdio') return
      expect(handle.endpoint.args).toEqual(['/tmp/custom-proxy.mjs'])
    } finally {
      await handle.close()
    }
  })

  it('rejects sse-only and empty transport requests with UNSUPPORTED', async () => {
    const exposure = port()
    const { gateway } = stubGateway()
    for (const transports of [['sse'], []] as const) {
      await expect(
        exposure.open({ sessionId: SESSION, transports: [...transports], gateway }),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED' })
    }
  })

  it('keeps the MCP namespace stable while rotating endpoints for a session', async () => {
    const exposure = port()
    const { gateway } = stubGateway()
    const request = { sessionId: SESSION, transports: ['http'] as const, gateway }
    const first = await exposure.open(request)
    const second = await exposure.open(request)
    try {
      expect(first.endpoint.name).toBe(second.endpoint.name)
      expect(first.endpoint.url).not.toBe(second.endpoint.url)
      expect(first.generation).not.toBe(second.generation)
    } finally {
      await Promise.all([first.close(), second.close()])
    }
  })

  it('uses distinct endpoint names for different sessions', async () => {
    const exposure = port()
    const { gateway } = stubGateway()
    const first = await exposure.open({ sessionId: SESSION, transports: ['http'], gateway })
    const second = await exposure.open({
      sessionId: brandId<RuntimeSessionId>('session-2'),
      transports: ['http'],
      gateway,
    })
    try {
      expect(second.generation).toBe(first.generation + 1)
      expect(first.endpoint.name).not.toBe(second.endpoint.name)
      expect(first.endpoint.url).not.toBe(second.endpoint.url)
    } finally {
      await first.close()
      await second.close()
    }
  })

  it('close is idempotent and setTools after close is a no-op', async () => {
    const exposure = port()
    const { gateway } = stubGateway()
    const handle = await exposure.open({ sessionId: SESSION, transports: ['http'], gateway })
    await handle.setTools([
      {
        exposedName: 'a',
        description: 'd',
        inputSchema: { type: 'object' },
      },
    ])
    await handle.close()
    await handle.close()
    await handle.setTools([])
    // The endpoint is gone: nothing to assert beyond "did not throw".
  })
})
