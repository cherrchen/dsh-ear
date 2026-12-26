/** Standalone caller: no host, runtime implementation, adapter or transport imports. */
import { brandId } from '@dsh-ear/contracts'
import type {
  AgentDefinitionId,
  ContributedToolName,
  ExternalAgentRuntimeApi,
  RuntimeEventEnvelope,
  RuntimeSessionHandle,
  RuntimeSessionId,
  ToolContributorId,
  ToolExecutionContext,
  ToolGrant,
} from '@dsh-ear/contracts'

export const instructions = { version: 'v1', text: 'Use the consumer echo tool.\nPreserve whitespace. ' }

export function runtimeConsumer(api: ExternalAgentRuntimeApi) {
  const contributor = api.tools.contributor(brandId<ToolContributorId>('consumer'))
  const calls: ToolExecutionContext[] = []
  const aborted: ToolExecutionContext[] = []
  const { toolId } = contributor.register(
    {
      name: brandId<ContributedToolName>('echo'),
      description: 'Echo the supplied value',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    },
    async ({ value }, context) => {
      calls.push(context)
      if (value === 'hold') {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        aborted.push(context)
        context.signal.throwIfAborted()
      }
      return { content: [{ type: 'text', text: String(value) }], structuredContent: { echo: value ?? null } }
    },
  )

  let grant: ToolGrant | undefined
  async function prepareTools(sessionId: RuntimeSessionId) {
    await contributor.attach(sessionId, toolId)
    grant = contributor.grant(sessionId, toolId)
  }

  function observe(session: RuntimeSessionHandle) {
    if (!grant) throw new Error('Session opened without preparing tools')
    const { grantId } = grant
    const events: RuntimeEventEnvelope[] = []
    session.subscribe((envelope) => events.push(envelope))
    return {
      session,
      events,
      calls,
      aborted,
      grantId,
      toolId,
      revoke: () => contributor.revoke(grantId),
      submit: (value: string) =>
        session.submit([{ type: 'text', text: `mcp-call consumer__echo ${JSON.stringify({ value })}` }]),
    }
  }

  return {
    async createWithLateTools(agentId: AgentDefinitionId, cwd: string) {
      const session = await api.createSession({ agentId, cwd, instructions })
      await prepareTools(session.id)
      return observe(session)
    },
    async create(agentId: AgentDefinitionId, cwd: string) {
      return observe(await api.createSession({ agentId, cwd, instructions, prepareTools }))
    },
    async resume(id: RuntimeSessionId, version = instructions.version) {
      const session = await api.resumeSession(id, {
        attach: 'lazy',
        instructions: { ...instructions, version },
      })
      await prepareTools(session.id)
      return observe(session)
    },
  }
}
