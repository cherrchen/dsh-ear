/**
 * Server-render smoke tests for the chat-node views (`src/client/views.tsx`).
 *
 * `react-dom/server` runs every component body — hooks included — without a
 * DOM, and the primitives stub renders inspectable HTML, so these specs
 * assert the real emitted markup: native-shaped titles and summaries,
 * execute-row terminal extraction, the bounded IN/OUT card, tool-call
 * content variants (diff / terminal / rich content), plan rows, and
 * turn/runtime notices. Interaction
 * paths (disclosure toggles, selection) belong to the browser E2E lane.
 */

import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  ExternalMessageView,
  ExternalNoticeView,
  ExternalPlanView,
  ExternalReasoningView,
  ExternalSessionMessageView,
  ExternalToolView,
} from '../src/client/views.tsx'
import { zh } from '../src/client/locales.ts'
import type { ExternalAgentKey } from '../src/client/locales.ts'
import type {
  ObservedToolCall,
  ObservedToolKind,
  OutputContent,
  PlanEntry,
  ToolCallContent,
  TurnOutcome,
} from '../src/client/wire.ts'
import type {
  ExternalMessageChatData,
  ExternalNoticeChatData,
  ExternalPlanChatData,
  ExternalReasoningChatData,
  ExternalSessionMessageChatData,
  ExternalToolChatData,
} from '../src/client/nodes.ts'

/** Locale `t` backed by the real zh dictionary with `{var}` interpolation. */
const t = (key: string, vars?: Record<string, unknown>): string => {
  let text = zh[key as ExternalAgentKey] ?? key
  if (vars !== undefined) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

interface ViewProps {
  readonly node: { readonly data: unknown }
  readonly t: typeof t
  readonly useDisclosure: () => { readonly expanded: boolean; readonly toggle: () => void }
  readonly useProjection: (key: string, selector?: (value: unknown) => unknown) => unknown
}

function viewProps(data: unknown, options: { expanded?: boolean; projection?: unknown } = {}): ViewProps {
  const projection = options.projection
  return {
    node: { data },
    t,
    useDisclosure: () => ({ expanded: options.expanded ?? true, toggle: () => {} }),
    useProjection: (_key, selector) => (selector === undefined ? projection : selector(projection)),
  }
}

const render = (component: unknown, props: ViewProps): string =>
  renderToStaticMarkup(createElement(component as never, props as never))

const messageData = (over: Partial<ExternalMessageChatData> = {}): ExternalMessageChatData => ({
  text: 'Hello **world**',
  role: 'assistant',
  streaming: false,
  time: 1,
  ...over,
})

const toolCall = (over: Partial<ObservedToolCall> = {}): ObservedToolCall => ({
  id: 'call-1' as ObservedToolCall['id'],
  title: 'Edit src/a.ts',
  kind: 'edit',
  status: 'completed',
  origin: 'harness-native',
  content: [],
  locations: [],
  ...over,
})

const planEntry = (over: Partial<PlanEntry> = {}): PlanEntry => ({
  content: 'do the thing',
  priority: 'high',
  status: 'pending',
  ...over,
})

describe('ExternalMessageView', () => {
  it('renders only the Markdown body, with no provenance or streaming chrome', () => {
    const html = render(ExternalMessageView, viewProps(messageData({ streaming: true })))
    expect(html).toContain('Hello **world**')
    expect(html).toContain('data-streaming="true"')
    expect(html).not.toContain('data-tone')
    expect(html).not.toContain('助手')
    expect(html).not.toContain('生成中')
  })
})

describe('ExternalReasoningView', () => {
  const data = (over: Partial<ExternalReasoningChatData> = {}): ExternalReasoningChatData => ({
    text: '**first** line\nsecond line',
    streaming: false,
    time: 1,
    ...over,
  })

  it('renders the Think title with a first-line summary while collapsed', () => {
    const html = render(ExternalReasoningView, viewProps(data(), { expanded: false }))
    expect(html).toContain(`data-title="${zh['node.reasoning']}"`)
    expect(html).toContain('first line')
    expect(html).not.toContain('second line')
    expect(html).toContain('sepInline')
    expect(html).toContain('summaryTruncate')
    expect(html).toContain('summaryTruncateText')
    expect(html).not.toContain('wrapRow')
    expect(html).not.toContain('data-tone')
  })

  it('summarizes the latest completed paragraph while streaming', () => {
    const streaming = data({
      text: 'alpha one\nalpha rest\n\n**beta one**\nbeta rest still streaming',
      streaming: true,
    })
    const html = render(ExternalReasoningView, viewProps(streaming, { expanded: false }))
    expect(html).toContain('beta one')
    expect(html).not.toContain('alpha one')
  })

  it('renders the reasoning body while expanded and returns null when empty', () => {
    const html = render(ExternalReasoningView, viewProps(data(), { expanded: true }))
    expect(html).toContain('**first** line')
    expect(html).toContain('second line')
    expect(render(ExternalReasoningView, viewProps(data({ text: '   ' })))).toBe('')
  })
})

describe('ExternalToolView', () => {
  const data = (call: ObservedToolCall): ExternalToolChatData => ({ call, time: 1 })

  it('renders the localized action title and title summary without status capsules', () => {
    const html = render(ExternalToolView, viewProps(data(toolCall()), { expanded: false }))
    expect(html).toContain(`data-title="${zh['node.tool.kind.edit']}"`)
    expect(html).toContain('Edit src/a.ts')
    expect(html).not.toContain('summaryTruncate')
    expect(html).not.toContain('已完成')
    expect(html).not.toContain('由 devin 执行')
    expect(html).not.toContain('data-tone')
  })

  it('uses the native action word for every tool kind', () => {
    const cases: [ObservedToolKind, string][] = [
      ['execute', zh['node.tool.kind.execute']],
      ['read', zh['node.tool.kind.read']],
      ['edit', zh['node.tool.kind.edit']],
      ['delete', zh['node.tool.kind.delete']],
      ['move', zh['node.tool.kind.move']],
      ['search', zh['node.tool.kind.search']],
      ['fetch', zh['node.tool.kind.fetch']],
      ['think', zh['node.tool.kind.think']],
      ['switch-mode', zh['node.tool.kind.switch-mode']],
      ['other', zh['node.tool.kind.other']],
    ]
    for (const [kind, title] of cases) {
      const html = render(ExternalToolView, viewProps(data(toolCall({ kind })), { expanded: false }))
      expect(html).toContain(`data-title="${title}"`)
    }
  })

  it('renders an extracted execute call as TerminalBlock and skips terminal/text duplicates', () => {
    const call = toolCall({
      kind: 'execute',
      title: 'fixture title fallback',
      status: 'completed',
      rawInput: { command: 'pnpm test\n--reporter=dot', cwd: '/work/repo' },
      content: [
        { type: 'content', content: { type: 'text', text: 'tests passed\n' } },
        { type: 'terminal', terminalId: 'term-9' },
      ],
      rawOutput: { exit_code: 2 },
    })
    const collapsed = render(ExternalToolView, viewProps(data(call), { expanded: false }))
    expect(collapsed).toContain(`data-title="${zh['node.tool.kind.execute']}"`)
    expect(collapsed).toContain('pnpm test')
    expect(collapsed).not.toContain('--reporter=dot')
    expect(collapsed).toContain('sepInline')
    expect(collapsed).toContain('summaryTruncate')
    expect(collapsed).toContain('summaryTruncateText')

    const html = render(ExternalToolView, viewProps(data(call)))
    expect(html).toContain('data-stub="TerminalBlock"')
    expect(html).toContain('data-cwd="/work/repo"')
    expect(html).toContain('data-output="tests passed\n"')
    expect(html).toContain('data-exit-code="2"')
    expect(html).toContain('data-max-lines="Infinity"')
    expect(html).toContain('data-run-state-dot="false"')
    expect(html).not.toContain('data-terminal-ref="term-9"')
    expect(html).not.toContain('inputOutputCard')
    expect(html).not.toContain('data-stub="JsonTree"')
  })

  it('keeps non-execute details and renders input/output in the bounded card', () => {
    const call = toolCall({
      locations: [{ path: 'src/a.ts', line: 12 }],
      content: [
        { type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b' },
        { type: 'terminal', terminalId: 'term-9' },
      ],
      rawInput: { cmd: 'ls' },
      rawOutput: 'done',
    })
    const html = render(ExternalToolView, viewProps(data(call)))
    expect(html).toContain('data-tool-call="call-1"')
    expect(html).toContain('src/a.ts:12')
    expect(html).toContain('data-diff-path="src/a.ts"')
    expect(html).toContain('data-terminal-ref="term-9"')
    expect(html).toContain('inputOutputCard')
    expect(html).toContain('inputOutputDivider')
    expect(html).toContain(zh['node.tool.input'])
    expect(html).toContain(zh['node.tool.output'])
    expect(html).toContain('cmd: ls')
    expect(html).toContain('done')
    expect(html).not.toContain('<details')
    expect(html).not.toContain('data-stub="JsonTree"')
    expect(html).not.toContain('原始输入')
    expect(html).not.toContain('原始输出')
  })

  it('renders the empty-content hint when there is no extracted terminal or detail', () => {
    const html = render(ExternalToolView, viewProps(data(toolCall({ status: 'failed' }))))
    expect(html).toContain(zh['node.tool.noContent'])
    expect(html).not.toContain('失败')
  })

  it('renders every output content variant', () => {
    const contents: readonly OutputContent[] = [
      { type: 'text', text: 'text body' },
      { type: 'image', mimeType: 'image/png', data: 'aGk=' },
      { type: 'image', mimeType: 'image/png', uri: 'https://x/img.png' },
      { type: 'image', mimeType: 'image/png' },
      { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
      { type: 'resource-link', uri: 'https://example.com', name: 'Example' },
      { type: 'resource-link', uri: 'file:///etc/hosts', name: 'Hosts' },
      { type: 'resource', uri: 'res://1', text: 'resource text' },
      { type: 'resource', uri: 'res://2' },
    ]
    const call = toolCall({
      content: contents.map((content): ToolCallContent => ({ type: 'content', content })),
    })
    const html = render(ExternalToolView, viewProps(data(call)))
    expect(html).toContain('text body')
    expect(html).toContain('data:image/png;base64,aGk=')
    expect(html).toContain('https://x/img.png')
    expect(html).toContain('image/png') // bare mimeType hint
    expect(html).toContain('audio · audio/wav')
    expect(html).toContain('>Example</a>')
    expect(html).toContain('Hosts')
    expect(html).toContain('resource text')
    expect(html).toContain('resource · res://2')
  })

  it('does not duplicate text content below the OUT card and keeps non-text content', () => {
    const call = toolCall({
      rawInput: { file_path: 'src/a.ts' },
      content: [
        { type: 'content', content: { type: 'text', text: 'read output' } },
        { type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b' },
        { type: 'content', content: { type: 'resource-link', uri: 'https://example.com', name: 'Example' } },
      ],
    })
    const html = render(ExternalToolView, viewProps(data(call)))
    expect(html).toContain('file_path: src/a.ts')
    expect(html).toContain('read output')
    expect(html.split('read output').length - 1).toBe(1)
    expect(html).toContain('inputOutputCard')
    expect(html).toContain('data-diff-path="src/a.ts"')
    expect(html).toContain('>Example</a>')
    expect(html).not.toContain('data-stub="MarkdownText"')
  })

  it('marks failed OUT text with data-error', () => {
    const html = render(
      ExternalToolView,
      viewProps(data(toolCall({ status: 'failed', rawOutput: 'permission denied' }))),
    )
    expect(html).toContain('inputOutputCard')
    expect(html).toContain('data-error')
    expect(html).toContain('permission denied')
  })

  it('shows the IN/OUT card for execute rows without terminal extraction', () => {
    const call = toolCall({
      kind: 'execute',
      rawInput: { script: 'echo hi' },
      rawOutput: { output: 'execution failed' },
    })
    const html = render(ExternalToolView, viewProps(data(call)))
    expect(html).not.toContain('data-stub="TerminalBlock"')
    expect(html).toContain('inputOutputCard')
    expect(html).toContain('script: echo hi')
    expect(html).toContain('execution failed')
  })

  it('formats primitive input in the card and does not resurrect unextractable raw output', () => {
    const primitiveInput = render(ExternalToolView, viewProps(data(toolCall({ rawInput: 42 }))))
    expect(primitiveInput).toContain('inputOutputCard')
    expect(primitiveInput).toContain(zh['node.tool.input'])
    expect(primitiveInput).toContain('>42<')

    const hiddenOutput = render(ExternalToolView, viewProps(data(toolCall({ rawOutput: 42 }))))
    expect(hiddenOutput).not.toContain('inputOutputCard')
    expect(hiddenOutput).not.toContain('>42<')
    expect(hiddenOutput).toContain(zh['node.tool.noContent'])
    expect(hiddenOutput).not.toContain('data-stub="JsonTree"')
  })
})

describe('ExternalPlanView', () => {
  const data = (entries: readonly PlanEntry[]): ExternalPlanChatData => ({ entries, time: 1, turnId: 't1' })

  it('renders the plan title, progress, and status-icon rows without capsules', () => {
    const entries = [
      planEntry({ status: 'completed', priority: 'low', content: 'done item' }),
      planEntry({ status: 'in-progress', priority: 'medium', content: 'active item' }),
      planEntry({ status: 'pending', priority: 'high', content: 'todo item' }),
    ]
    const collapsed = render(ExternalPlanView, viewProps(data(entries), { expanded: false }))
    expect(collapsed).toContain(`data-title="${zh['node.plan.title']}"`)
    expect(collapsed).toContain('1/3')
    expect(collapsed).toContain('sepInline')
    expect(collapsed).toContain('summaryTruncate')
    const html = render(ExternalPlanView, viewProps(data(entries)))
    expect(html).toContain('planCard')
    expect(html).toContain('data-plan-entries="3"')
    for (const content of ['done item', 'active item', 'todo item']) expect(html).toContain(content)
    expect(html).toContain('data-plan-status="completed"')
    expect(html).toContain('data-plan-status="in-progress"')
    expect(html).toContain('data-plan-status="pending"')
    expect(html).not.toContain('data-tone')
  })

  it('renders an empty plan without entries', () => {
    const collapsed = render(ExternalPlanView, viewProps(data([]), { expanded: false }))
    expect(collapsed).toContain('0/0')
    const html = render(ExternalPlanView, viewProps(data([])))
    expect(html).toContain('data-plan-entries="0"')
  })
})

describe('ExternalNoticeView', () => {
  const turn = (outcome: Exclude<TurnOutcome, { readonly kind: 'completed' }>): ExternalNoticeChatData => ({
    kind: 'turn',
    turnId: 't1',
    outcome,
    time: 1,
  })

  it('renders cancelled, refused (with and without reason), and limit outcomes', () => {
    expect(render(ExternalNoticeView, viewProps(turn({ kind: 'cancelled' })))).toContain(
      zh['node.notice.turn.cancelled'],
    )
    expect(render(ExternalNoticeView, viewProps(turn({ kind: 'refused' })))).toContain(
      zh['node.notice.turn.refused'],
    )
    const refused = render(ExternalNoticeView, viewProps(turn({ kind: 'refused', reason: 'policy' })))
    expect(refused).toContain('policy')
    expect(render(ExternalNoticeView, viewProps(turn({ kind: 'max-tokens' })))).toContain(
      zh['node.notice.turn.maxTokens'],
    )
    expect(render(ExternalNoticeView, viewProps(turn({ kind: 'max-turn-requests' })))).toContain(
      zh['node.notice.turn.maxTurnRequests'],
    )
  })

  it('renders failed turn and runtime notices with failure codes and no provenance capsule', () => {
    const failedTurn = render(
      ExternalNoticeView,
      viewProps(
        turn({
          kind: 'failed',
          failure: { code: 'RUNTIME_FAILED', message: 'boom' },
        }),
      ),
    )
    expect(failedTurn).toContain(zh['node.notice.turn.failed'])
    expect(failedTurn).toContain('boom')
    expect(failedTurn).toContain('RUNTIME_FAILED')
    expect(failedTurn).not.toContain('data-tone')

    const runtime: ExternalNoticeChatData = {
      kind: 'runtime',
      state: 'failed',
      failure: { code: 'RUNTIME_FAILED', message: 'dead' },
      time: 1,
    }
    const html = render(ExternalNoticeView, viewProps(runtime))
    expect(html).toContain(zh['node.notice.runtime.failed'])
    expect(html).toContain('RUNTIME_FAILED')
    expect(html).toContain('data-notice-kind="runtime"')

    const noFailure: ExternalNoticeChatData = { kind: 'runtime', state: 'detached', time: 1 }
    const bare = render(ExternalNoticeView, viewProps(noFailure))
    expect(bare).toContain('detached')
    expect(bare).not.toContain('data-notice-outcome="failed"')
  })
})

describe('ExternalSessionMessageView (ADR-0016)', () => {
  const sessionMessageData = (
    over: Partial<ExternalSessionMessageChatData> = {},
  ): ExternalSessionMessageChatData => ({
    text: 'inter-session text',
    time: 1,
    ...over,
  })

  it('renders compact attributed text, never user-shaped', () => {
    const html = render(
      ExternalSessionMessageView,
      viewProps(sessionMessageData({ senderId: 'root-1', recipientId: 'child-1' })),
    )
    expect(html).toContain('inter-session text')
    expect(html).toContain('root-1')
    expect(html).toContain('child-1')
    expect(html).toContain('data-notice-kind="session-message"')
  })

  it('falls back to the unknown-party label when attribution is partial', () => {
    const html = render(ExternalSessionMessageView, viewProps(sessionMessageData({ senderId: 'root-1' })))
    expect(html).toContain('root-1')
    expect(html).toContain(t('node.sessionMessage.unknownParty'))
  })

  it('renders nothing for empty messages', () => {
    const html = render(ExternalSessionMessageView, viewProps(sessionMessageData({ text: '   ' })))
    expect(html).toBe('')
  })
})

describe('tool content session reference (ADR-0016)', () => {
  it('renders as a plain labelled text reference, never a link', () => {
    const call = toolCall({
      content: [{ type: 'session', sessionId: 'harness-child-abc' } as ToolCallContent],
    })
    const html = render(ExternalToolView, viewProps({ call, time: 1 }))
    expect(html).toContain('data-session-ref="harness-child-abc"')
    expect(html).not.toContain('<a')
  })
})

describe('DSH delegation rows', () => {
  function card(patch: Partial<ObservedToolCall>) {
    return render(
      ExternalToolView,
      viewProps({
        call: toolCall({
          title: 'MCP dsh-ear_native-subagents__dsh_subagent_start',
          kind: 'other',
          ...patch,
        }),
        time: 1,
      }),
    )
  }
  it('keeps the full call behind a disclosure and separates acceptance from task completion', () => {
    const html = card({
      rawInput: { description: 'Audit', prompt: 'check <input>' },
      rawOutput: { id: 'session-a', state: 'running' },
    })
    expect(html).toContain('data-subagent-task="start"')
    expect(html).toContain('Audit')
    expect(html).not.toContain('check &lt;input&gt;')
    expect(html).toContain('data-task-state="running"')
    expect(html).toContain('data-stub="DisclosureRow"')
    expect(html).not.toContain('session-a')
    expect(card({ status: 'pending' })).toContain('data-task-state="running"')
    expect(
      card({ status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'denied' } }] }),
    ).toContain('denied')
  })
  it('renders status lists, messages, errors, cancellation and the empty state', () => {
    const title = 'dsh_subagent_status'
    const html = card({
      title,
      rawOutput: {
        structuredContent: {
          tasks: [
            {
              label: 'Completed',
              state: 'completed',
              output: 'all clear',
              truncated: true,
              messages: [{ text: 'Update', truncated: true }],
            },
            { name: 'Interrupted', state: 'interrupted', diagnostic: 'offline' },
            { id: 'session-x', state: 'failed', error: 'launch failed' },
          ],
        },
      },
    })
    const visible = html
    for (const value of ['all clear', 'Update', 'offline', 'launch failed', zh['task.truncated']])
      expect(visible).toContain(value)
    expect(card({ title, rawOutput: { tasks: [] } })).toContain(zh['task.empty'])
    expect(
      card({
        title: 'Cancel',
        contributedToolId: 'dsh-ear.native-subagents/dsh_subagent_cancel#3',
        rawInput: { id: 'session-a' },
        rawOutput: '{"state":"cancelled"}',
      }),
    ).toContain(zh['task.cancelled'])
    expect(card({ title: 'dsh_subagent_start_extra' })).not.toContain('data-subagent-task')
  })
  it('recognizes only complete assistant echoes for DSH child sessions', () => {
    const text = 'mcp-result:{"id":"session-1","state":"running","name":"worker"}'
    const echo = (patch: Partial<ExternalMessageChatData>) =>
      render(ExternalMessageView, viewProps(messageData({ text, ...patch })))
    expect(echo({})).toContain('data-subagent-task="result"')
    expect(echo({ text: 'mcp-result:{"tasks":[{"id":"session-a","state":"completed"}]}' })).toContain(
      zh['task.completed'],
    )
    for (const patch of [
      { streaming: true },
      { role: 'user' as const },
      { text: 'mcp-result:broken' },
      { text: 'mcp-result:{"id":"other","state":"running"}' },
    ])
      expect(echo(patch)).not.toContain('data-subagent-task')
  })
})

it('does not report task completion on a successful start RPC without task state', () => {
  const call = toolCall({
    title: 'MCP dsh-ear_native-subagents__dsh_subagent_start',
    kind: 'other',
    status: 'completed',
    rawInput: { description: 'Check files' },
    content: [{ type: 'content', content: { type: 'text', text: 'Task accepted' } }],
  })
  const html = render(ExternalToolView, viewProps({ call, time: 1 }))
  expect(html).toContain('data-task-state="unknown"')
  expect(html).toContain(zh['task.unknown'])
  expect(html).not.toContain(zh['task.completed'])
})
