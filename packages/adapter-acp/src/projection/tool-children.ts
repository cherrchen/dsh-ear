import { brandId } from '@dsh-ear/contracts'
import type { ExternalSessionId, ObservedToolCall, RuntimeEvent } from '@dsh-ear/contracts'

// Fingerprints from persisted harness calls. Never infer delegation from prose,
// arbitrary MCP arguments or a tool display title alone.
function invocation(
  agent: string | undefined,
  call: ObservedToolCall,
): { title: string; task: string } | undefined {
  const input: unknown = call.rawInput
  if (call.kind !== 'other' || !input || typeof input !== 'object' || Array.isArray(input)) return
  if (
    'profile' in input &&
    'task' in input &&
    'title' in input &&
    agent === 'affogato' &&
    /^run_subagent:\d+#\S+$/.test(call.id) &&
    typeof input.profile === 'string' &&
    typeof input.task === 'string' &&
    typeof input.title === 'string'
  )
    return { title: input.title.trim() || input.profile, task: input.task }
  if (
    'Prompt' in input &&
    'TypeName' in input &&
    'Role' in input &&
    agent === 'Antigravity ACP Server' &&
    /^call_\d+$/.test(call.id) &&
    call.title === 'Run invoke_subagent' &&
    typeof input.Prompt === 'string' &&
    typeof input.TypeName === 'string' &&
    typeof input.Role === 'string'
  )
    return { title: input.Role.trim() || input.TypeName, task: input.Prompt }
}

/** Display-only children. Their ids never enter ACP routing or authorize cancel. */
export class ToolChildren {
  private readonly calls = new Map<string, { title: string; settled: boolean }>()
  constructor(private readonly agent: string | undefined) {}

  project(
    event: Extract<RuntimeEvent, { type: 'tool.observed' }>,
    replay: boolean,
    standardChildren: boolean,
  ): RuntimeEvent[] {
    const { call } = event
    const known = this.calls.get(call.id)
    // Once standard announcements arrive, only finish already observed calls.
    if (known === undefined && standardChildren) return []
    if (known?.settled) return []
    const first = known === undefined ? invocation(this.agent, call) : undefined
    const title = known?.title ?? first?.title
    if (!title) return []
    const id = brandId<ExternalSessionId>(`ear:tool:${call.id}`)
    const child = { id, title, cancellable: false }
    const events: RuntimeEvent[] = []
    const terminal = call.status === 'completed' || call.status === 'failed'
    this.calls.set(call.id, { title, settled: terminal && !replay })
    if (known === undefined || !terminal) {
      events.push({
        type: 'child-session.updated',
        child: { ...child, activity: !replay && call.status === 'in-progress' ? 'running' : 'unconfirmed' },
      })
    }
    if (first?.task) {
      events.push({
        type: 'child-session.event',
        childId: id,
        event: {
          type: 'session.message',
          messageId: call.id,
          update: 'replace',
          content: [{ type: 'text', text: first.task }],
        },
      })
    }
    // Write the actual merged tool record before closing the projected turn.
    // A tool may return no output; never manufacture an assistant response.
    events.push({ type: 'child-session.event', childId: id, event })
    if (terminal && !replay) {
      const detail = call.content.find((item) => item.type === 'content' && item.content.type === 'text')
      const message =
        detail?.type === 'content' && detail.content.type === 'text' ? detail.content.text : undefined
      events.push({
        type: 'child-session.updated',
        child: {
          ...child,
          activity: 'idle',
          stopReason: call.status === 'failed' ? 'error' : 'end_turn',
          ...(call.status === 'failed' && message ? { error: { message: message.slice(0, 512) } } : {}),
        },
      })
    }
    return events
  }
}
