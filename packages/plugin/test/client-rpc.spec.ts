/**
 * Wire-shape coverage for `src/client/rpc.ts`: every Remote method must
 * travel `/api` as `externalAgentRuntime/<method>` with the request object
 * under `args.request` — the exact contract the host's API Gateway derives
 * from the method signature — and failures must surface as
 * `ExternalAgentRpcError` carrying the host code and details.
 */

import { describe, expect, it } from 'vitest'
import type { ClientConnectionRpc, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection/client'
import { createExternalAgentClient, ExternalAgentRpcError } from '../src/client/rpc.ts'
import type { PermissionOutcome } from '../src/client/wire.ts'

interface RecordedCall {
  readonly channel: string
  readonly endpoint: string
  readonly payload: unknown
  readonly signal: AbortSignal | undefined
}

function fakeRpc(
  respond: (endpoint: string) => ConnectionRpcResult<unknown> = () => ({ ok: true, value: {} }),
): { readonly rpc: ClientConnectionRpc; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const rpc: ClientConnectionRpc = {
    call: (channel, endpoint, payload, signal) => {
      calls.push({ channel, endpoint, payload, signal })
      return Promise.resolve(respond(endpoint))
    },
  }
  return { rpc, calls }
}

const payloadOf = (call: RecordedCall): Record<string, unknown> =>
  (call.payload as { args: { request: Record<string, unknown> } }).args.request

describe('externalAgentRuntime client wire shape', () => {
  it('addresses every method on /api under the namespace', async () => {
    const { rpc, calls } = fakeRpc((endpoint) => {
      if (endpoint === 'externalAgentRuntime/createExternalSession') {
        return { ok: true, value: { sessionId: 's-1' } }
      }
      if (endpoint === 'externalAgentRuntime/listAgents') return { ok: true, value: [] }
      if (endpoint === 'externalAgentRuntime/configOptions') return { ok: true, value: [] }
      return { ok: true, value: undefined }
    })
    const client = createExternalAgentClient(rpc)

    await client.listAgents()
    await client.probeAgent('agent-a')
    await expect(client.createExternalSession('agent-a', '/tmp/ws')).resolves.toBe('s-1')
    await client.getBinding('s-1')
    await client.listBindings()
    await client.configOptions('s-1')
    await client.setConfigOption('s-1', 'model', 'm2')
    const outcome: PermissionOutcome = { kind: 'selected', optionId: 'allow-once' }
    await client.respondToPermission('s-1', 'req-1', outcome)
    await client.closeSession('s-1')

    expect(calls.map((call) => call.endpoint)).toEqual([
      'externalAgentRuntime/listAgents',
      'externalAgentRuntime/probeAgent',
      'externalAgentRuntime/createExternalSession',
      'externalAgentRuntime/getBinding',
      'externalAgentRuntime/listBindings',
      'externalAgentRuntime/configOptions',
      'externalAgentRuntime/setConfigOption',
      'externalAgentRuntime/respondToPermission',
      'externalAgentRuntime/closeSession',
    ])
    for (const call of calls) expect(call.channel).toBe('/api')
  })

  it('sends each request under args.request with the declared fields', async () => {
    const { rpc, calls } = fakeRpc(() => ({ ok: true, value: [] }))
    const client = createExternalAgentClient(rpc)

    await client.listAgents()
    await client.listBindings()
    expect(payloadOf(calls[0]!)).toEqual({})
    expect(payloadOf(calls[1]!)).toEqual({})

    await client.probeAgent('agent-a')
    expect(payloadOf(calls[2]!)).toEqual({ agentId: 'agent-a' })

    await client.createExternalSession('agent-a', '/tmp/ws')
    expect(payloadOf(calls[3]!)).toEqual({ agentId: 'agent-a', cwd: '/tmp/ws' })

    await client.getBinding('s-1')
    expect(payloadOf(calls[4]!)).toEqual({ sessionId: 's-1' })

    await client.configOptions('s-1')
    expect(payloadOf(calls[5]!)).toEqual({ sessionId: 's-1' })

    await client.setConfigOption('s-1', 'effort', 'high')
    expect(payloadOf(calls[6]!)).toEqual({ sessionId: 's-1', optionId: 'effort', value: 'high' })

    await client.respondToPermission('s-1', 'req-9', { kind: 'cancelled' })
    expect(payloadOf(calls[7]!)).toEqual({
      sessionId: 's-1',
      requestId: 'req-9',
      outcome: { kind: 'cancelled' },
    })

    await client.closeSession('s-1')
    expect(payloadOf(calls[8]!)).toEqual({ sessionId: 's-1' })
  })

  it('passes the caller AbortSignal through to the channel', async () => {
    const { rpc, calls } = fakeRpc(() => ({ ok: true, value: [] }))
    const client = createExternalAgentClient(rpc)
    const controller = new AbortController()
    await client.listAgents(controller.signal)
    await client.probeAgent('a', controller.signal)
    expect(calls[0]!.signal).toBe(controller.signal)
    expect(calls[1]!.signal).toBe(controller.signal)
  })

  it('maps host failures to ExternalAgentRpcError with code and details', async () => {
    const { rpc } = fakeRpc(() => ({
      ok: false,
      error: {
        code: 'external-agent/not-found',
        message: 'no such session',
        details: { sessionId: 's-9' },
      },
    }))
    const client = createExternalAgentClient(rpc)
    const failure = await client.getBinding('s-9').then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(ExternalAgentRpcError)
    expect((failure as ExternalAgentRpcError).code).toBe('external-agent/not-found')
    expect((failure as ExternalAgentRpcError).message).toBe('no such session')
    expect((failure as ExternalAgentRpcError).details).toEqual({ sessionId: 's-9' })
  })
})

describe('externalAgentRuntime runtime-configuration methods', () => {
  it('addresses and shapes every runtime-management call', async () => {
    const { rpc, calls } = fakeRpc((endpoint) => {
      if (endpoint.endsWith('/listRuntimes')) return { ok: true, value: [] }
      if (endpoint.endsWith('/promoteSession')) {
        return { ok: true, value: { sessionId: 'external-1' } }
      }
      return {
        ok: true,
        value: {
          id: 'devin',
          displayName: 'Devin',
          command: 'devin',
          args: [],
          envKeys: [],
          enabled: true,
          models: [],
          source: 'registry',
          editable: true,
        },
      }
    })
    const client = createExternalAgentClient(rpc)

    await client.listRuntimes()
    await client.createRuntime({ id: 'devin', displayName: 'Devin', command: 'devin', models: ['swe-2'] })
    await client.updateRuntime({ id: 'devin', displayName: 'Devin 2', expectedRevision: 2 })
    await client.deleteRuntime('devin', 2)
    await client.setRuntimeEnabled('devin', false)
    await client.probeRuntime('devin')
    await client.discoverRuntimeModels('devin')
    await client.detectKnownHarnesses()
    await client.discoverDraftModels({ command: 'devin', args: ['acp'], env: { TOKEN: 'x' } })
    const promoted = await client.promoteSession('native-1')
    await client.acknowledgePromotion('native-1', promoted)
    await client.cancelChildSession('harness-child-abc')
    await client.setNativeSubagents('external-1', true)

    expect(calls.map((call) => call.endpoint)).toEqual([
      'externalAgentRuntime/listRuntimes',
      'externalAgentRuntime/createRuntime',
      'externalAgentRuntime/updateRuntime',
      'externalAgentRuntime/deleteRuntime',
      'externalAgentRuntime/setRuntimeEnabled',
      'externalAgentRuntime/probeRuntime',
      'externalAgentRuntime/discoverRuntimeModels',
      'externalAgentRuntime/detectKnownHarnesses',
      'externalAgentRuntime/discoverDraftModels',
      'externalAgentRuntime/promoteSession',
      'externalAgentRuntime/acknowledgePromotion',
      'externalAgentRuntime/cancelChildSession',
      'externalAgentRuntime/setNativeSubagents',
    ])
    expect(payloadOf(calls[1]!)).toEqual({
      id: 'devin',
      displayName: 'Devin',
      command: 'devin',
      models: ['swe-2'],
    })
    expect(payloadOf(calls[2]!)).toEqual({ id: 'devin', displayName: 'Devin 2', expectedRevision: 2 })
    expect(payloadOf(calls[3]!)).toEqual({ id: 'devin', expectedRevision: 2 })
    expect(payloadOf(calls[4]!)).toEqual({ id: 'devin', enabled: false })
    expect(payloadOf(calls[5]!)).toEqual({ id: 'devin' })
    expect(payloadOf(calls[6]!)).toEqual({ id: 'devin' })
    expect(payloadOf(calls[7]!)).toEqual({})
    expect(payloadOf(calls[8]!)).toEqual({ command: 'devin', args: ['acp'], env: { TOKEN: 'x' } })
    expect(payloadOf(calls[9]!)).toEqual({ sessionId: 'native-1' })
    expect(payloadOf(calls[10]!)).toEqual({ sessionId: 'native-1', target: 'external-1' })
    expect(payloadOf(calls[11]!)).toEqual({ sessionId: 'harness-child-abc' })
    expect(payloadOf(calls[12]!)).toEqual({ sessionId: 'external-1', enabled: true })
    expect(promoted).toBe('external-1')
  })
})
