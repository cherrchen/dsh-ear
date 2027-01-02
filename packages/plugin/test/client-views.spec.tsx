/**
 * Server-render smoke tests for the chat-node views (`src/client/views.tsx`
 * and `src/client/tool-views.tsx`).
 *
 * `react-dom/server` runs every component body — hooks included — without a
 * DOM, and the primitives stub renders inspectable HTML, so these specs
 * assert the real emitted markup: native-shaped one-line rows, the quiet
 * stopped tag, turn-error rows, terminal/diff/IN-OUT bodies, details cards,
 * and the inter-session disclosure. Interaction paths (disclosure toggles)
 * belong to the DOM and browser lanes.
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
  readonly usePresentation: (selector: (policy: { settledReasoningPreview: boolean }) => unknown) => unknown
  readonly useProjection: (key: string, selector?: (value: unknown) => unknown) => unknown
  readonly cwd?: string
  readonly openFile: (path: string, options?: { line?: number }) => void
}

function viewProps(
  data: unknown,
  options: { expanded?: boolean; projection?: unknown; cwd?: string; reasoningPreview?: boolean } = {},
): ViewProps {
  const projection = options.projection
  const reasoningPreview = options.reasoningPreview ?? true
  return {
    node: { data },
    t,
    useDisclosure: () => ({ expanded: options.expanded ?? true, toggle: () => {} }),
    usePresentation: (selector) => selector({ settledReasoningPreview: reasoningPreview }),
    useProjection: (_key, selector) => (selector === undefined ? projection : selector(projection)),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    openFile: () => {},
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

const toolData = (call: ObservedToolCall, stopped = false): ExternalToolChatData => ({
  call,
  stopped,
  time: 1,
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
  })
})

describe('ExternalReasoningView', () => {
  const data = (over: Partial<ExternalReasoningChatData> = {}): ExternalReasoningChatData => ({
    text: '**first** line\nsecond line',
    streaming: false,
    time: 1,
    ...over,
  })

  it('renders the Think disclosure with the native data attributes and a first-line preview', () => {
    const html = render(ExternalReasoningView, viewProps(data(), { expanded: false }))
    expect(html).toContain('data-variant="think"')
    expect(html).toContain('data-state="ok"')
    expect(html).toContain('data-preview="true"')
    expect(html).toContain(`data-title="${zh['node.reasoning']}"`)
    expect(html).toContain('data-icon="think"')
    expect(html).toContain('thinkSeparator')
    expect(html).toContain('thinkSummary')
    expect(html).toContain('first line')
    expect(html).not.toContain('second line')
    expect(html).not.toContain('data-expanded')
  })

  it('hides the preview when the policy disables settled previews', () => {
    const html = render(
      ExternalReasoningView,
      viewProps(data(), { expanded: false, reasoningPreview: false }),
    )
    expect(html).not.toContain('data-preview')
  })

  it('summarizes the latest completed paragraph while streaming and names the running state', () => {
    const streaming = data({
      text: 'alpha one\nalpha rest\n\n**beta one**\nbeta rest still streaming',
      streaming: true,
    })
    const html = render(ExternalReasoningView, viewProps(streaming, { expanded: false }))
    expect(html).toContain('beta one')
    expect(html).not.toContain('alpha one')
    expect(html).toContain('data-state="running"')
    expect(html).toContain(zh['row.running'])
    expect(html).toContain('visuallyHidden')
  })

  it('renders the body while expanded and strips the signature block', () => {
    const html = render(
      ExternalReasoningView,
      viewProps(data({ text: '<signature>sec</signature>\nbody text' }), { expanded: true }),
    )
    expect(html).toContain('thinkBody')
    expect(html).toContain('body text')
    expect(html).not.toContain('sec')
    expect(html).toContain('data-expanded="true"')
  })

  it('returns null for empty or signature-only text', () => {
    expect(render(ExternalReasoningView, viewProps(data({ text: '   ' })))).toBe('')
    expect(render(ExternalReasoningView, viewProps(data({ text: '<signature>only</signature>' })))).toBe('')
  })
})

describe('ExternalNoticeView', () => {
  const turn = (outcome: Exclude<TurnOutcome, { readonly kind: 'completed' }>): ExternalNoticeChatData => ({
    kind: 'turn',
    turnId: 't1',
    outcome,
    time: 1,
  })

  it('renders cancelled as only the quiet native stopped tag', () => {
    const html = render(ExternalNoticeView, viewProps(turn({ kind: 'cancelled' })))
    expect(html).toContain('stoppedTag')
    expect(html).toContain(zh['row.stopped'])
    expect(html).toContain('data-notice-kind="turn"')
    expect(html).toContain('data-notice-outcome="cancelled"')
    expect(html).not.toContain('turnErrorRow')
    expect(html).not.toContain('data-stub="StateDot"')
    expect(html).not.toContain('<div')
  })

  it('renders other outcomes in the native turn-error geometry', () => {
    const failed = render(
      ExternalNoticeView,
      viewProps(turn({ kind: 'failed', failure: { code: 'RUNTIME_FAILED', message: 'boom' } })),
    )
    expect(failed).toContain('turnErrorRow')
    expect(failed).toContain('data-stub="StateDot"')
    expect(failed).toContain('data-state="error"')
    expect(failed).toContain(zh['node.notice.turn.failed'])
    expect(failed).toContain('boom')
    expect(failed).toContain('RUNTIME_FAILED')

    const maxTokens = render(ExternalNoticeView, viewProps(turn({ kind: 'max-tokens' })))
    expect(maxTokens).toContain('data-state="warning"')
    expect(maxTokens).toContain(zh['node.notice.turn.maxTokens'])

    const refused = render(ExternalNoticeView, viewProps(turn({ kind: 'refused', reason: 'policy' })))
    expect(refused).toContain(zh['node.notice.turn.refused'])
    expect(refused).toContain('policy')

    const maxRequests = render(ExternalNoticeView, viewProps(turn({ kind: 'max-turn-requests' })))
    expect(maxRequests).toContain('data-state="warning"')
    expect(maxRequests).toContain(zh['node.notice.turn.maxTurnRequests'])
  })

  it('renders runtime failures with the harness-failure title in the same geometry', () => {
    const runtime: ExternalNoticeChatData = {
      kind: 'runtime',
      state: 'failed',
      failure: { code: 'RUNTIME_FAILED', message: 'dead' },
      time: 1,
    }
    const html = render(ExternalNoticeView, viewProps(runtime))
    expect(html).toContain(zh['node.notice.runtime.failed'])
    expect(html).toContain('dead')
    expect(html).toContain('RUNTIME_FAILED')
    expect(html).toContain('data-notice-kind="runtime"')
    expect(html).toContain('turnErrorRow')
  })
})

describe('ExternalToolView rows', () => {
  it('renders every kind as a one-line row with its native 14px icon', () => {
    const cases: [ObservedToolKind, string][] = [
      ['execute', 'api'],
      ['read', 'browse'],
      ['edit', 'edit'],
      ['delete', 'edit'],
      ['move', 'edit'],
      ['search', 'search'],
      ['fetch', 'browse'],
      ['think', 'think'],
      ['switch-mode', 'settings'],
      ['other', 'sparkle'],
    ]
    for (const [kind, icon] of cases) {
      const html = render(
        ExternalToolView,
        viewProps(toolData(toolCall({ kind, title: 'x' })), { expanded: false }),
      )
      expect(html).toContain(`data-icon="${icon}"`)
      expect(html).toContain(`width="14"`)
    }
  })

  it('uses the localized action title and keeps the full harness title as summary', () => {
    const html = render(ExternalToolView, viewProps(toolData(toolCall()), { expanded: false }))
    expect(html).toContain(`data-title="${zh['node.tool.kind.edit']}"`)
    expect(html).toContain('Edit src/a.ts')
    expect(html).toContain('sep')
    expect(html).toContain('summary')
    expect(html).not.toContain('data-tone')
  })

  it('links the path summary when the title names exactly the call’s one path', () => {
    const call = toolCall({
      kind: 'read',
      title: 'Read src/a.ts',
      locations: [{ path: '/work/repo/src/a.ts', line: 12 }],
    })
    const html = render(ExternalToolView, viewProps(toolData(call), { expanded: false, cwd: '/work/repo' }))
    expect(html).toContain('fileLink')
    expect(html).toContain('src/a.ts')
    expect(html).not.toContain('/work/repo/src/a.ts')
  })

  it('keeps the path as plain text for delete rows and running rows', () => {
    const del = toolCall({
      kind: 'delete',
      title: 'Delete src/a.ts',
      locations: [{ path: '/work/repo/src/a.ts' }],
    })
    const html = render(ExternalToolView, viewProps(toolData(del), { expanded: false, cwd: '/work/repo' }))
    expect(html).not.toContain('fileLink')
    expect(html).toContain('src/a.ts')
  })

  it('renders execute rows as a terminal card with the first command line as summary', () => {
    const call = toolCall({
      kind: 'execute',
      title: 'fallback',
      rawInput: { command: 'pnpm test\n--reporter=dot', cwd: '/work/repo' },
      content: [{ type: 'content', content: { type: 'text', text: 'tests passed\n' } }],
      rawOutput: { exit_code: 0 },
    })
    const collapsed = render(ExternalToolView, viewProps(toolData(call), { expanded: false }))
    expect(collapsed).toContain('pnpm test')
    expect(collapsed).not.toContain('--reporter=dot')

    const html = render(ExternalToolView, viewProps(toolData(call)))
    expect(html).toContain('data-stub="TerminalBlock"')
    expect(html).toContain('data-cwd="/work/repo"')
    expect(html).toContain('data-exit-code="0"')
    expect(html).toContain('data-max-lines="Infinity"')
    expect(html).not.toContain('ioCard')
  })

  it('adds the exit-status capsule and error state for non-zero exits', () => {
    const call = toolCall({
      kind: 'execute',
      rawInput: { command: 'false' },
      rawOutput: { exit_code: 2 },
    })
    const html = render(ExternalToolView, viewProps(toolData(call), { expanded: false }))
    expect(html).toContain('data-tone="neutral"')
    expect(html).toContain(t('terminal.exitCode', { exitCode: 2 }))
    expect(html).toContain(zh['row.failed'])
  })

  it('colours the first output line for failed calls without an exit status', () => {
    const call = toolCall({ status: 'failed', rawOutput: 'permission denied\nsecond line' })
    const html = render(ExternalToolView, viewProps(toolData(call), { expanded: false }))
    expect(html).toContain('errorSummary')
    expect(html).toContain('permission denied')
    expect(html).not.toContain('second line')
    expect(html).toContain(zh['row.failed'])
  })

  it('renders stopped rows with the warning-coloured stopped summary', () => {
    const exec = toolCall({ kind: 'execute', status: 'in-progress', rawInput: { command: 'sleep 99' } })
    const html = render(ExternalToolView, viewProps(toolData(exec, true), { expanded: false }))
    expect(html).toContain('stoppedSummary')
    expect(html).toContain(zh['row.stopped'])

    const edit = toolCall({ status: 'pending', title: 'Edit src/a.ts' })
    const plain = render(ExternalToolView, viewProps(toolData(edit, true), { expanded: false }))
    expect(plain).toContain('stoppedSummary')
    expect(plain).toContain('Edit src/a.ts')
  })

  it('names the running state for assistive technology while pending', () => {
    const html = render(
      ExternalToolView,
      viewProps(toolData(toolCall({ status: 'in-progress' })), { expanded: false }),
    )
    expect(html).toContain(zh['row.running'])
    expect(html).toContain('visuallyHidden')
  })

  it('renders one DiffBlock with all diffs and the +n -m totals while ok', () => {
    const call = toolCall({
      kind: 'edit',
      title: 'Edit src/a.ts heavily',
      content: [
        { type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'a\nb' },
        { type: 'diff', path: 'src/b.ts', oldText: null, newText: 'x' },
      ],
    })
    const collapsed = render(ExternalToolView, viewProps(toolData(call), { expanded: false }))
    expect(collapsed).toContain('diffAdded')
    expect(collapsed).toContain('+2')
    const html = render(ExternalToolView, viewProps(toolData(call)))
    expect(html).toContain('data-stub="DiffBlock"')
    expect(html).toContain('data-diff-path="src/a.ts"')
    expect(html).toContain('data-diff-path="src/b.ts"')
    expect(html).not.toContain(zh['node.tool.input'])
  })

  it('renders the IN/OUT card with pretty JSON input and output text', () => {
    const call = toolCall({
      kind: 'other',
      title: 'MCP x',
      rawInput: { query: 'needle' },
      rawOutput: 'done',
    })
    const html = render(ExternalToolView, viewProps(toolData(call)))
    expect(html).toContain('ioCard')
    expect(html).toContain(zh['node.tool.input'])
    expect(html).toContain(zh['node.tool.output'])
    expect(html).toContain('&quot;query&quot;: &quot;needle&quot;')
    expect(html).toContain('done')
    expect(html).toContain('ioDivider')
  })

  it('is not expandable without details and shows no empty-content hint', () => {
    const html = render(ExternalToolView, viewProps(toolData(toolCall())))
    expect(html).toContain('data-expandable="false"')
    expect(html).not.toContain('ioCard')
  })

  it('lists locations, terminal refs, and session refs as plain muted lines', () => {
    const call = toolCall({
      kind: 'edit',
      title: 'Edit several files',
      locations: [{ path: 'src/a.ts', line: 12 }, { path: 'src/b.ts' }],
      content: [
        { type: 'terminal', terminalId: 'term-9' },
        { type: 'session', sessionId: 'child-1' } as ToolCallContent,
      ],
    })
    const html = render(ExternalToolView, viewProps(toolData(call)))
    expect(html).toContain('detailLine')
    expect(html).toContain('src/a.ts:12')
    expect(html).toContain('data-terminal-ref="term-9"')
    expect(html).toContain('data-session-ref="child-1"')
    expect(html).not.toContain('<a')
  })

  it('omits the locations list when the summary already is that path', () => {
    const call = toolCall({
      kind: 'read',
      title: 'Read src/a.ts',
      locations: [{ path: 'src/a.ts', line: 3 }],
      rawInput: { file_path: 'src/a.ts' },
    })
    const html = render(ExternalToolView, viewProps(toolData(call)))
    expect(html).not.toContain('src/a.ts:3')
  })

  it('renders rich content variants with the 4px indent', () => {
    const contents: readonly OutputContent[] = [
      { type: 'image', mimeType: 'image/png', data: 'aGk=' },
      { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
      { type: 'resource-link', uri: 'https://example.com', name: 'Example' },
      { type: 'resource', uri: 'res://1', text: 'resource text' },
    ]
    const call = toolCall({
      content: contents.map((content): ToolCallContent => ({ type: 'content', content })),
    })
    const html = render(ExternalToolView, viewProps(toolData(call)))
    expect(html).toContain('toolImage')
    expect(html).toContain('data:image/png;base64,aGk=')
    expect(html).toContain('audio · audio/wav')
    expect(html).toContain('>Example</a>')
    expect(html).toContain('resource text')
  })

  it('renders fetch rows with an external link summary', () => {
    const call = toolCall({ kind: 'fetch', title: 'fetch', rawInput: { url: 'https://x.dev/page' } })
    const html = render(ExternalToolView, viewProps(toolData(call), { expanded: false }))
    expect(html).toContain('href="https://x.dev/page"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
  })
})

describe('ExternalPlanView', () => {
  const data = (entries: readonly PlanEntry[]): ExternalPlanChatData => ({ entries, time: 1, turnId: 't1' })

  it('renders the native todo-row summary with progress, active item, and overflow count', () => {
    const entries = [
      planEntry({ status: 'completed', content: 'done item' }),
      planEntry({ status: 'in-progress', content: 'active item' }),
      planEntry({ status: 'in-progress', content: 'second active' }),
      planEntry({ status: 'pending', content: 'todo item' }),
    ]
    const collapsed = render(ExternalPlanView, viewProps(data(entries), { expanded: false }))
    expect(collapsed).toContain(`data-title="${zh['node.plan.title']}"`)
    expect(collapsed).toContain('data-icon="checklist"')
    expect(collapsed).toContain('1/4 已完成 · active item')
    expect(collapsed).toContain('+1')
    expect(collapsed).toContain('summarySuffix')
  })

  it('renders the details card with per-status icons and labels while expanded', () => {
    const entries = [
      planEntry({ status: 'completed', content: 'done item' }),
      planEntry({ status: 'in-progress', content: 'active item' }),
      planEntry({ status: 'pending', content: 'todo item' }),
    ]
    const html = render(ExternalPlanView, viewProps(data(entries)))
    expect(html).toContain('detailsRoot')
    expect(html).toContain('data-plan-entries="3"')
    for (const content of ['done item', 'active item', 'todo item']) expect(html).toContain(content)
    expect(html).toContain('data-icon="check"')
    expect(html).toContain('data-icon="play"')
    expect(html).toContain('detailsPending')
    expect(html).toContain('已完成')
    expect(html).toContain('进行中')
    expect(html).toContain('待处理')
    expect(html).toContain('data-status="completed"')
    expect(html).toContain('data-status="in_progress"')
    expect(html).toContain('data-status="pending"')
  })
})

describe('ExternalSessionMessageView (ADR-0016)', () => {
  const sessionMessageData = (
    over: Partial<ExternalSessionMessageChatData> = {},
  ): ExternalSessionMessageChatData => ({
    text: 'inter-session text\nsecond line',
    time: 1,
    ...over,
  })

  it('renders the native injection-row shape with attribution and a first-line summary', () => {
    const html = render(
      ExternalSessionMessageView,
      viewProps(sessionMessageData({ senderId: 'root-1', recipientId: 'child-1' }), { expanded: false }),
    )
    expect(html).toContain('data-notice-kind="session-message"')
    expect(html).toContain('data-icon="paper-plane"')
    expect(html).toContain(zh['node.sessionMessage.title'])
    expect(html).toContain('injectionSource')
    expect(html).toContain('root-1 → child-1')
    expect(html).toContain('inter-session text')
    expect(html).not.toContain('second line')
  })

  it('expands into the compact markdown body box', () => {
    const html = render(
      ExternalSessionMessageView,
      viewProps(sessionMessageData({ senderId: 'root-1' }), { expanded: true }),
    )
    expect(html).toContain('injectionBody')
    expect(html).toContain('data-stub="MarkdownText"')
    expect(html).toContain('second line')
    const collapsed = render(
      ExternalSessionMessageView,
      viewProps(sessionMessageData({ senderId: 'root-1' }), { expanded: false }),
    )
    expect(collapsed).toContain(t('node.sessionMessage.unknownParty'))
  })

  it('omits the source when neither party is known and renders nothing for empty messages', () => {
    const html = render(ExternalSessionMessageView, viewProps(sessionMessageData(), { expanded: false }))
    expect(html).not.toContain('injectionSource')
    expect(render(ExternalSessionMessageView, viewProps(sessionMessageData({ text: '   ' })))).toBe('')
  })
})

describe('DSH delegation rows', () => {
  function card(patch: Partial<ObservedToolCall>, options: { expanded?: boolean } = {}) {
    return render(
      ExternalToolView,
      viewProps(
        toolData(
          toolCall({
            title: 'MCP dsh-ear_native-subagents__dsh_subagent_start',
            kind: 'other',
            ...patch,
          }),
        ),
        options,
      ),
    )
  }

  it('renders the start call as a one-line row with the description summary', () => {
    const html = card(
      { status: 'pending', rawInput: { description: 'Audit', prompt: 'check <input>' } },
      { expanded: false },
    )
    expect(html).toContain('data-subagent-task="start"')
    expect(html).toContain('data-icon="agents"')
    expect(html).toContain(zh['task.start'])
    expect(html).toContain('Audit')
    expect(html).toContain('data-task-state="running"')
  })

  it('renders the details card with badge, fields, and the collapsible prompt group', () => {
    const html = card({
      rawInput: { description: 'Audit', prompt: 'check <input>' },
      rawOutput: { id: 'session-a', state: 'running' },
    })
    expect(html).toContain('detailsRoot')
    expect(html).toContain(zh['task.running'])
    expect(html).toContain('session-a')
    expect(html).toContain('<details')
    expect(html).toContain(zh['task.prompt'])
    expect(html).toContain('check &lt;input&gt;')
  })

  it('renders status lists with per-task state badges, output, and truncation notes', () => {
    const html = card({
      title: 'dsh_subagent_status',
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
    for (const value of ['all clear', 'Update', 'offline', 'launch failed', zh['task.truncated']])
      expect(html).toContain(value)
    expect(html).toContain(zh['task.completed'])
    expect(html).toContain(zh['task.interrupted'])
    expect(html).toContain(zh['task.failed'])
    // Completed output is the markdown prose block, never a bullet line.
    expect(html).toContain('detailsProse')
    // Error/diagnostic text renders in the description position.
    expect(html).toMatch(/detailsDescription[^>]*>offline/)
    expect(html).toMatch(/detailsDescription[^>]*>launch failed/)
  })

  it('summarizes multiple tasks with the agents count and none with the empty label', () => {
    const multi = card(
      {
        title: 'dsh_subagent_status',
        rawOutput: {
          tasks: [
            { state: 'running', label: 'a' },
            { state: 'running', label: 'b' },
          ],
        },
      },
      { expanded: false },
    )
    expect(multi).toContain(t('task.count', { count: 2 }))
    expect(card({ title: 'dsh_subagent_status', rawOutput: { tasks: [] } }, { expanded: false })).toContain(
      zh['task.empty'],
    )
  })

  it('renders cancellation with the input label or id', () => {
    const html = card(
      {
        title: 'Cancel',
        contributedToolId: 'dsh-ear.native-subagents/dsh_subagent_cancel#3',
        rawInput: { id: 'session-a' },
        rawOutput: '{"state":"cancelled"}',
      },
      { expanded: false },
    )
    expect(html).toContain(zh['task.cancel'])
    expect(html).toContain('session-a')
  })

  it('colours the first error line for failed delegation calls', () => {
    const html = card(
      { status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'denied\nmore' } }] },
      { expanded: false },
    )
    expect(html).toContain('errorSummary')
    expect(html).toContain('denied')
    expect(html).not.toContain('more')
  })

  it('falls back to the IN/OUT card when nothing parses', () => {
    const html = card({ title: 'dsh_subagent_status', rawOutput: 'unstructured output text' })
    expect(html).toContain('ioCard')
    expect(html).toContain('unstructured output text')
    expect(html).not.toContain('detailsRoot')
  })

  it('ignores non-delegation titles', () => {
    expect(card({ title: 'dsh_subagent_start_extra' })).not.toContain('data-subagent-task')
  })

  it('does not report task completion on a successful start RPC without task state', () => {
    const html = card({
      status: 'completed',
      rawInput: { description: 'Check files' },
      content: [{ type: 'content', content: { type: 'text', text: 'Task accepted' } }],
    })
    expect(html).toContain('data-task-state="unknown"')
    expect(html).toContain(zh['task.unknown'])
    expect(html).not.toContain(zh['task.completed'])
  })
})

describe('delegation echoes', () => {
  const echo = (patch: Partial<ExternalMessageChatData>) =>
    render(
      ExternalMessageView,
      viewProps(
        messageData({ text: 'mcp-result:{"id":"session-1","state":"running","name":"worker"}', ...patch }),
      ),
    )

  it('recognizes only complete assistant echoes for DSH child sessions', () => {
    const html = echo({})
    expect(html).toContain('data-subagent-task="result"')
    expect(html).toContain(zh['task.result'])
    for (const patch of [
      { streaming: true },
      { role: 'user' as const },
      { text: 'mcp-result:broken' },
      { text: 'mcp-result:{"id":"other","state":"running"}' },
    ])
      expect(echo(patch)).not.toContain('data-subagent-task')
  })

  it('starts open because the echo is the assistant’s answer', () => {
    const html = echo({})
    expect(html).toContain('detailsRoot')
    expect(html).toContain('worker')
  })
})
