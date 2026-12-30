/**
 * Chat-node renderers for external-agent records.
 *
 * One component per `external-*` kind declared through the `ChatNodeDataMap`
 * merge in `./nodes.ts`. The rows follow the native process-row language:
 * localized action-word titles, compact summaries, shimmer while running,
 * terminal-shaped execute output, bounded IN/OUT details, and no provenance
 * capsules. Replay and live records render identically: both arrive as the
 * same folded node data, and reconnect rides the native event window — no
 * client cache.
 *
 * @module dsh-ear/client/views
 */

import { memo, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type {
  PropsLocale,
  PropsRenderFactories,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots'
import {
  DiffBlock,
  DisclosureRow,
  IconAgentsOutlineRegular,
  IconApiOutlineRegular,
  IconBranchOutlineRegular,
  IconCheckCircleFillRegular,
  IconCheckOutlineRegular,
  IconCodeOutlineRegular,
  IconEditOutlineRegular,
  IconEyeOutlineRegular,
  IconGlobeOutlineRegular,
  IconLoadingOutlineRegular,
  IconPlanOutlineRegular,
  IconSearchOutlineRegular,
  IconSettingsOutlineRegular,
  IconStopFillRegular,
  IconThinkOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningTriangleOutlineRegular,
  MarkdownText,
  TerminalBlock,
  TextShimmer,
  type DiffBlockLabels,
  type IconProps,
  type MarkdownLabels,
  type TerminalBlockLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ExternalMessageChatData,
  ExternalNoticeChatData,
  ExternalPlanChatData,
  ExternalReasoningChatData,
  ExternalSessionMessageChatData,
  ExternalToolChatData,
} from './nodes.ts'
import type { ExternalAgentKey } from './locales.ts'
import type {
  ObservedToolCall,
  ObservedToolKind,
  OutputContent,
  PlanEntry,
  RuntimeFailure,
  ToolCallContent,
  TurnOutcome,
} from './wire.ts'
import { formatToolInput, reasoningSummary, terminalExecutionOf, toolOutputText } from './view-utils.ts'
import css from './views.module.css'

/** Translate function of this plugin's locale namespace. */
type T = TranslateNS<'external-agent'>

/** Full props of one external chat renderer. */
type NodeProps<
  Kind extends
    | 'external-message'
    | 'external-reasoning'
    | 'external-tool'
    | 'external-plan'
    | 'external-notice'
    | 'external-session-message',
> = PropsRuntime<'conversation.chat.node', Kind> & PropsLocale<'external-agent'> & PropsRenderFactories

/* ------------------------------------------------------------------------ */
/* Shared chrome.                                                            */
/* ------------------------------------------------------------------------ */

/** Node column: process row + body. */
function NodeFrame({ children }: { children: ReactNode }) {
  return <div className={css.node}>{children}</div>
}

function useMarkdownLabels(t: T): MarkdownLabels {
  const copy = t('md.copy')
  const copied = t('md.copied')
  const footnotes = t('md.footnotes')
  const codeLabel = t('md.codeLabel')
  const wrap = t('md.wrap')
  const unwrap = t('md.unwrap')
  return useMemo(
    () => ({
      code: {
        copyLabel: copy,
        copiedLabel: copied,
        toolbarLabels: { codeLabel, wrapLabel: wrap, unwrapLabel: unwrap },
      },
      footnotes,
    }),
    [copy, copied, footnotes, codeLabel, wrap, unwrap],
  )
}

function useDiffLabels(t: T): DiffBlockLabels {
  const copy = t('diff.copy')
  const copied = t('diff.copied')
  const collapseAria = t('diff.collapseAria')
  const collapse = t('diff.collapse')
  const codeLabel = t('md.codeLabel')
  const wrap = t('md.wrap')
  const unwrap = t('md.unwrap')
  return useMemo(
    () => ({
      codeLabel,
      wrapLabel: wrap,
      unwrapLabel: unwrap,
      copy,
      copied,
      collapseAria,
      expandAria: (hidden: number) => t('diff.expandAria', { count: hidden }),
      collapse,
      expand: (hidden: number) => t('diff.expand', { count: hidden }),
    }),
    [t, copy, copied, collapseAria, collapse, codeLabel, wrap, unwrap],
  )
}

function useTerminalLabels(t: T): TerminalBlockLabels {
  return useMemo(
    () => ({
      commandLine: (line: number) => t('terminal.commandLine', { line }),
      signal: (signal: string) => t('terminal.signal', { signal }),
      exitCode: (exitCode: number) => t('terminal.exitCode', { exitCode }),
      noExitCode: t('terminal.noExitCode'),
      running: t('terminal.running'),
      failed: t('terminal.failed'),
      done: t('terminal.done'),
      copy: t('terminal.copy'),
      copied: t('terminal.copied'),
      noOutput: t('terminal.noOutput'),
      collapseAria: t('terminal.collapseAria'),
      collapse: t('terminal.collapse'),
      expandAria: (hidden: number) => t('terminal.expandAria', { count: hidden }),
      expand: (hidden: number) => t('terminal.expand', { count: hidden }),
    }),
    [t],
  )
}

/**
 * Native process-row summary: a round separator plus shimmering text. The
 * default wraps onto following lines; `truncate` keeps the native one-line
 * row and ends overflowing text with an ellipsis (the collapsed Think row).
 */
function RowSummary({
  summary,
  error = false,
  truncate = false,
}: {
  summary: string
  error?: boolean
  truncate?: boolean
}) {
  if (truncate) {
    return (
      <>
        <span className={css.sepInline} data-shimmer-decoration aria-hidden />
        <span className={css.summaryTruncate}>
          <span className={css.summaryTruncateText}>
            <TextShimmer>{summary}</TextShimmer>
          </span>
        </span>
      </>
    )
  }
  return (
    <>
      <span className={css.sep} data-shimmer-decoration aria-hidden />
      <span className={`${css.summary}${error ? ` ${css.errorSummary}` : ''}`}>
        <TextShimmer>{summary}</TextShimmer>
      </span>
    </>
  )
}

/** Class overrides that let long row titles/summaries wrap like text. */
const WRAPPING_ROW_PROPS = {
  rowClassName: css.wrapRow,
  contentClassName: css.wrapContent,
  contentLayoutClassName: css.wrapContentLayout,
  leadingClassName: css.wrapLeading,
  titleClassName: css.wrapTitle,
} as const

/* ------------------------------------------------------------------------ */
/* external-message                                                          */
/* ------------------------------------------------------------------------ */

const taskStates = ['starting', 'running', 'completed', 'failed', 'cancelled', 'interrupted'] as const
type TaskState = (typeof taskStates)[number]

function taskObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function taskText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function taskState(value: unknown) {
  return taskStates.find((state) => state === value)
}

function delegationAction(call: ObservedToolCall) {
  for (const title of [call.contributedToolId, call.title]) {
    const match = title?.match(/(?:^|[\s/:._-])dsh_subagent_(start|status|cancel)(?:#\d+)?$/)
    if (match) return match[1] as 'start' | 'status' | 'cancel'
  }
  return undefined
}

function DelegationRow({
  t,
  action,
  call,
  result,
  raw,
}: {
  t: T
  action: 'start' | 'status' | 'cancel' | 'result'
  call?: ObservedToolCall
  result: Record<string, unknown> | undefined
  raw?: string
}) {
  const [open, setOpen] = useState(false)
  const input = taskObject(call?.rawInput)
  const rows = Array.isArray(result?.tasks) ? result.tasks.map(taskObject) : [result]
  const running = call?.status === 'pending' || call?.status === 'in-progress'
  const tasks = rows.map((row) => {
    const state: TaskState | 'unknown' =
      call?.status === 'failed' ? 'failed' : (taskState(row?.state) ?? (running ? 'running' : 'unknown'))
    const label =
      taskText(row?.label) ??
      taskText(input?.description) ??
      taskText(row?.name) ??
      taskText(row?.id) ??
      taskText(input?.id)
    const output =
      taskText(row?.error) ??
      taskText(row?.diagnostic) ??
      taskText(row?.output) ??
      (state === 'failed' && call ? toolOutputText(call) : undefined)
    const messages = Array.isArray(row?.messages)
      ? row.messages.map((message) => {
          const item = taskObject(message)
          return [taskText(item?.text), item?.truncated === true ? t('task.truncated') : undefined]
            .filter(Boolean)
            .join(' · ')
        })
      : []
    return {
      state,
      summary: [label, t(`task.${state}`)].filter(Boolean).join(' · '),
      body: [output, row?.truncated === true ? t('task.truncated') : undefined, ...messages]
        .filter(Boolean)
        .join('\n'),
    }
  })
  const first = tasks[0]
  const summary =
    first === undefined
      ? t('task.empty')
      : tasks.length === 1
        ? first.summary
        : `${first.summary} +${tasks.length - 1}`
  return (
    <div className={css.node} data-subagent-task={action} data-task-state={first?.state}>
      <DisclosureRow
        {...WRAPPING_ROW_PROPS}
        icon={<IconAgentsOutlineRegular size={14} />}
        title={t(`task.${action}`)}
        running={running}
        open={open}
        expandable
        expandOnRowClick
        keepContentWhenOpen
        onToggle={() => setOpen((current) => !current)}
        collapsedContent={<RowSummary summary={summary} error={first?.state === 'failed'} />}
      >
        {open && (
          <div className={css.inputOutputCard}>
            <div className={css.inputOutputSection}>
              <span className={css.inputOutputLabel}>{t('task.raw')}</span>
              <code className={css.inputOutputText}>{raw ?? JSON.stringify(call, null, 2)}</code>
            </div>
          </div>
        )}
      </DisclosureRow>
      {tasks.map(
        (task, index) =>
          (task.body || tasks.length > 1) && (
            <div key={index} className={css.taskOutput}>
              {tasks.length > 1 && <div className={css.hint}>{task.summary}</div>}
              {task.body}
            </div>
          ),
      )}
    </div>
  )
}

// Some harnesses echo the MCP result as a separate final assistant message.
// Require the entire envelope and DSH child identifiers to match.
function delegationEcho(text: string) {
  if (!text.startsWith('mcp-result:')) return
  const value = taskObject(text.slice('mcp-result:'.length))
  const rows = Array.isArray(value?.tasks) ? value.tasks.map(taskObject) : [value]
  if (rows.length && rows.every((row) => taskText(row?.id)?.startsWith('session-') && taskState(row?.state)))
    return value
}

export type ExternalMessageViewProps = NodeProps<'external-message'>

/** Streamed external assistant/user text as ordinary Markdown. */
export const ExternalMessageView = memo(function ExternalMessageView({ node, t }: ExternalMessageViewProps) {
  const data: ExternalMessageChatData = node.data
  const labels = useMarkdownLabels(t)
  const echo = data.role === 'assistant' && !data.streaming ? delegationEcho(data.text) : undefined
  if (echo) return <DelegationRow t={t} action="result" result={echo} raw={data.text} />
  return <MarkdownText text={data.text} streaming={data.streaming} labels={labels} />
})

/* ------------------------------------------------------------------------ */
/* external-reasoning                                                        */
/* ------------------------------------------------------------------------ */

export type ExternalReasoningViewProps = NodeProps<'external-reasoning'>

/** Harness-reported reasoning in the native Think disclosure shape. */
export const ExternalReasoningView = memo(function ExternalReasoningView({
  node,
  t,
  useDisclosure,
}: ExternalReasoningViewProps) {
  const data: ExternalReasoningChatData = node.data
  const labels = useMarkdownLabels(t)
  const { expanded, toggle } = useDisclosure()
  const summary = useMemo(() => reasoningSummary(data.text, data.streaming), [data.text, data.streaming])
  if (data.text.trim() === '') return null
  return (
    <NodeFrame>
      <DisclosureRow
        icon={<IconThinkOutlineRegular size={16} />}
        title={t('node.reasoning')}
        open={expanded}
        expandable
        onToggle={toggle}
        running={data.streaming}
        expandOnRowClick
        collapsedContent={summary === '' ? undefined : <RowSummary summary={summary} truncate />}
      >
        <div className={css.thinkBody}>
          <MarkdownText text={data.text} streaming={data.streaming} labels={labels} variant="compact" />
        </div>
      </DisclosureRow>
    </NodeFrame>
  )
})

/* ------------------------------------------------------------------------ */
/* external-tool                                                             */
/* ------------------------------------------------------------------------ */

export type ExternalToolViewProps = NodeProps<'external-tool'>

const TOOL_KIND_ICON: Record<ObservedToolKind, (props: IconProps) => React.JSX.Element> = {
  read: IconEyeOutlineRegular,
  edit: IconEditOutlineRegular,
  delete: IconTrashOutlineRegular,
  move: IconBranchOutlineRegular,
  search: IconSearchOutlineRegular,
  execute: IconCodeOutlineRegular,
  think: IconThinkOutlineRegular,
  fetch: IconGlobeOutlineRegular,
  'switch-mode': IconSettingsOutlineRegular,
  other: IconApiOutlineRegular,
}

function toolKindKey(kind: ObservedToolKind): ExternalAgentKey {
  switch (kind) {
    case 'execute':
      return 'node.tool.kind.execute'
    case 'read':
      return 'node.tool.kind.read'
    case 'edit':
      return 'node.tool.kind.edit'
    case 'delete':
      return 'node.tool.kind.delete'
    case 'move':
      return 'node.tool.kind.move'
    case 'search':
      return 'node.tool.kind.search'
    case 'fetch':
      return 'node.tool.kind.fetch'
    case 'think':
      return 'node.tool.kind.think'
    case 'switch-mode':
      return 'node.tool.kind.switch-mode'
    case 'other':
      return 'node.tool.kind.other'
  }
}

/** One OutputContent block inside a tool call's content list. */
function OutputContentView({ content, labels }: { content: OutputContent; labels: MarkdownLabels }) {
  switch (content.type) {
    case 'text':
      return <MarkdownText text={content.text} labels={labels} variant="compact" />
    case 'image': {
      const src =
        content.data !== undefined && content.data !== ''
          ? `data:${content.mimeType};base64,${content.data}`
          : content.uri
      return src !== undefined ? (
        <img className={css.toolImage} src={src} alt={content.uri ?? content.mimeType} />
      ) : (
        <span className={css.hint}>{content.mimeType}</span>
      )
    }
    case 'audio':
      return <span className={css.hint}>audio · {content.mimeType}</span>
    case 'resource-link':
      return /^https?:\/\//i.test(content.uri) ? (
        <a className={css.link} href={content.uri} target="_blank" rel="noreferrer">
          {content.name}
        </a>
      ) : (
        <span className={css.hint}>
          {content.name} · {content.uri}
        </span>
      )
    case 'resource':
      return content.text !== undefined ? (
        <MarkdownText text={content.text} labels={labels} variant="compact" />
      ) : (
        <span className={css.hint}>resource · {content.uri}</span>
      )
  }
}

/** One ToolCallContent entry: nested output, a diff, or a terminal reference. */
function ToolContentView({
  item,
  markdownLabels,
  diffLabels,
  t,
}: {
  item: ToolCallContent
  markdownLabels: MarkdownLabels
  diffLabels: DiffBlockLabels
  t: T
}) {
  switch (item.type) {
    case 'content':
      return <OutputContentView content={item.content} labels={markdownLabels} />
    case 'diff':
      return (
        <DiffBlock
          diffs={[{ path: item.path, oldText: item.oldText ?? null, newText: item.newText }]}
          labels={diffLabels}
        />
      )
    case 'terminal':
      return (
        <div className={css.terminalNote} data-terminal-ref={item.terminalId}>
          <IconCodeOutlineRegular size={14} />
          <span>{t('node.tool.terminal', { id: item.terminalId })}</span>
        </div>
      )
    case 'session':
      // Display-only reference (ADR-0016): rendered as a plain labelled text,
      // never a navigation affordance — ownership stays with the tree panel.
      return (
        <div className={css.terminalNote} data-session-ref={item.sessionId}>
          <IconBranchOutlineRegular size={14} />
          <span>{t('node.tool.sessionRef', { id: item.sessionId })}</span>
        </div>
      )
  }
}

/** Observed tool call in the native action-word + summary disclosure shape. */
export const ExternalToolView = memo(function ExternalToolView({
  node,
  t,
  useDisclosure,
}: ExternalToolViewProps) {
  const data: ExternalToolChatData = node.data
  const call: ObservedToolCall = data.call
  const KindIcon = TOOL_KIND_ICON[call.kind] ?? IconApiOutlineRegular
  const markdownLabels = useMarkdownLabels(t)
  const diffLabels = useDiffLabels(t)
  const terminalLabels = useTerminalLabels(t)
  const { expanded, toggle } = useDisclosure()
  const action = delegationAction(call)
  if (action) {
    const output = taskObject(call.rawOutput)
    const result =
      taskObject(output?.structuredContent) ??
      (output?.state || output?.tasks || output?.error
        ? output
        : (taskObject(toolOutputText(call)) ?? output))
    return <DelegationRow t={t} action={action} call={call} result={result} />
  }
  const terminal = call.kind === 'execute' ? terminalExecutionOf(call) : undefined
  const commandFirstLine = terminal?.command.split('\n', 1)[0]
  const summary = commandFirstLine !== undefined && commandFirstLine !== '' ? commandFirstLine : call.title
  const running = call.status === 'pending' || call.status === 'in-progress'
  const failed = call.status === 'failed'
  const inputText = terminal === undefined ? formatToolInput(call.rawInput) : undefined
  const outputText = terminal === undefined ? toolOutputText(call) : undefined
  const hasTextContent = call.content.some((item) => item.type === 'content' && item.content.type === 'text')
  const textItemsConsumed = terminal !== undefined || (outputText !== undefined && hasTextContent)
  const visibleContent = call.content.filter((item) => {
    if (terminal !== undefined && item.type === 'terminal') return false
    if (textItemsConsumed && item.type === 'content' && item.content.type === 'text') return false
    return true
  })
  const hasDetails =
    terminal !== undefined ||
    call.locations.length > 0 ||
    inputText !== undefined ||
    outputText !== undefined ||
    visibleContent.length > 0
  return (
    <NodeFrame>
      <DisclosureRow
        {...(call.kind === 'execute' ? {} : WRAPPING_ROW_PROPS)}
        icon={<KindIcon size={16} />}
        title={t(toolKindKey(call.kind))}
        open={expanded}
        expandable={hasDetails}
        onToggle={toggle}
        running={running}
        expandOnRowClick
        keepContentWhenOpen
        collapsedContent={<RowSummary summary={summary} error={failed} truncate={call.kind === 'execute'} />}
      >
        <div className={css.body} data-tool-call={call.id}>
          {terminal !== undefined && (
            <TerminalBlock
              command={terminal.command}
              cwd={terminal.cwd}
              output={terminal.output}
              exitCode={terminal.exitCode}
              running={running}
              maxLines={Infinity}
              runStateDot={false}
              labels={terminalLabels}
              className={css.terminal}
            />
          )}
          {call.locations.length > 0 && (
            <div className={css.locations}>
              {call.locations.map((location, index) => (
                <code key={index} className={css.location}>
                  {location.path}
                  {location.line !== undefined ? `:${location.line}` : ''}
                </code>
              ))}
            </div>
          )}
          {(inputText !== undefined || outputText !== undefined) && (
            <div className={css.inputOutputCard}>
              {inputText !== undefined && (
                <div className={css.inputOutputSection}>
                  <span className={css.inputOutputLabel}>{t('node.tool.input')}</span>
                  <span className={css.inputOutputText}>{inputText}</span>
                </div>
              )}
              {inputText !== undefined && outputText !== undefined && (
                <span className={css.inputOutputDivider} aria-hidden />
              )}
              {outputText !== undefined && (
                <div className={css.inputOutputSection}>
                  <span className={css.inputOutputLabel}>{t('node.tool.output')}</span>
                  <span className={css.inputOutputText} data-error={failed || undefined}>
                    {outputText}
                  </span>
                </div>
              )}
            </div>
          )}
          {!hasDetails && <span className={css.hint}>{t('node.tool.noContent')}</span>}
          {visibleContent.map((item, index) => (
            <ToolContentView
              key={index}
              item={item}
              markdownLabels={markdownLabels}
              diffLabels={diffLabels}
              t={t}
            />
          ))}
        </div>
      </DisclosureRow>
    </NodeFrame>
  )
})

/* ------------------------------------------------------------------------ */
/* external-plan                                                             */
/* ------------------------------------------------------------------------ */

export type ExternalPlanViewProps = NodeProps<'external-plan'>

function planStatusIcon(status: PlanEntry['status']) {
  switch (status) {
    case 'completed':
      return <IconCheckCircleFillRegular size={14} className={css.planDone} />
    case 'in-progress':
      return <IconLoadingOutlineRegular size={14} className={css.planActive} />
    case 'pending':
      return <IconCheckOutlineRegular size={14} className={css.planPending} />
  }
}

/** Latest harness-published plan snapshot. */
export const ExternalPlanView = memo(function ExternalPlanView({
  node,
  t,
  useDisclosure,
}: ExternalPlanViewProps) {
  const data: ExternalPlanChatData = node.data
  const { expanded, toggle } = useDisclosure()
  const completed = data.entries.filter((entry) => entry.status === 'completed').length
  return (
    <NodeFrame>
      <DisclosureRow
        icon={<IconPlanOutlineRegular size={16} />}
        title={t('node.plan.title')}
        open={expanded}
        expandable={data.entries.length > 0}
        onToggle={toggle}
        expandOnRowClick
        keepContentWhenOpen
        collapsedContent={<RowSummary summary={`${completed}/${data.entries.length}`} truncate />}
      >
        <div className={css.planCard}>
          <ul className={css.planList} data-plan-entries={data.entries.length}>
            {data.entries.map((entry, index) => (
              <li key={index} className={css.planEntry} data-plan-status={entry.status}>
                {planStatusIcon(entry.status)}
                <span className={css.planContent}>{entry.content}</span>
              </li>
            ))}
          </ul>
        </div>
      </DisclosureRow>
    </NodeFrame>
  )
})

/* ------------------------------------------------------------------------ */
/* external-notice                                                           */
/* ------------------------------------------------------------------------ */

export type ExternalNoticeViewProps = NodeProps<'external-notice'>

type TurnNoticeOutcome = Exclude<TurnOutcome, { readonly kind: 'completed' }>

function turnNoticeText(outcome: TurnNoticeOutcome, t: T): { text: string; failure?: RuntimeFailure } {
  switch (outcome.kind) {
    case 'cancelled':
      return { text: t('node.notice.turn.cancelled') }
    case 'refused':
      return {
        text:
          outcome.reason !== undefined && outcome.reason !== ''
            ? `${t('node.notice.turn.refused')}: ${outcome.reason}`
            : t('node.notice.turn.refused'),
      }
    case 'max-tokens':
      return { text: t('node.notice.turn.maxTokens') }
    case 'max-turn-requests':
      return { text: t('node.notice.turn.maxTurnRequests') }
    case 'failed':
      return { text: `${t('node.notice.turn.failed')}: ${outcome.failure.message}`, failure: outcome.failure }
  }
}

/** Turn-outcome or runtime-failure notice row. */
export const ExternalNoticeView = memo(function ExternalNoticeView({ node, t }: ExternalNoticeViewProps) {
  const data: ExternalNoticeChatData = node.data
  const turn = data.kind === 'turn' ? data : undefined
  const runtime = data.kind === 'runtime' ? data : undefined
  const { text, failure } =
    turn !== undefined
      ? turnNoticeText(turn.outcome, t)
      : {
          text:
            runtime !== undefined && runtime.failure !== undefined
              ? `${t('node.notice.runtime.failed')}: ${runtime.failure.message}`
              : `${t('node.notice.runtime.failed')} (${runtime?.state ?? 'unknown'})`,
          ...(runtime?.failure === undefined ? {} : { failure: runtime.failure }),
        }
  const failed = turn?.outcome.kind === 'failed' || runtime !== undefined
  return (
    <NodeFrame>
      <div
        className={css.notice}
        data-notice-kind={data.kind}
        data-notice-outcome={turn?.outcome.kind ?? runtime?.state}
      >
        {failed ? (
          <IconStopFillRegular size={14} className={css.noticeDanger} />
        ) : (
          <IconWarningTriangleOutlineRegular size={14} className={css.noticeWarn} />
        )}
        <span className={css.noticeText}>{text}</span>
        {failure !== undefined && <code className={css.noticeCode}>{failure.code}</code>}
      </div>
    </NodeFrame>
  )
})

/* ------------------------------------------------------------------------ */
/* external-session-message                                                  */
/* ------------------------------------------------------------------------ */

export type ExternalSessionMessageViewProps = NodeProps<'external-session-message'>

/**
 * One inter-session message (ADR-0016): compact, attributed, never user
 * text. The attribution names the sender/recipient session ids verbatim —
 * the log carries no display names for them.
 */
export const ExternalSessionMessageView = memo(function ExternalSessionMessageView({
  node,
  t,
}: ExternalSessionMessageViewProps) {
  const data: ExternalSessionMessageChatData = node.data
  const labels = useMarkdownLabels(t)
  const attribution =
    data.senderId !== undefined || data.recipientId !== undefined
      ? `${data.senderId ?? t('node.sessionMessage.unknownParty')} → ${data.recipientId ?? t('node.sessionMessage.unknownParty')}`
      : undefined
  if (data.text.trim() === '') return null
  return (
    <NodeFrame>
      <div className={css.notice} data-notice-kind="session-message">
        <IconBranchOutlineRegular size={14} className={css.noticeWarn} />
        <span className={css.noticeText}>
          {attribution !== undefined && <span className={css.hint}>{attribution} </span>}
          <MarkdownText text={data.text} labels={labels} variant="compact" />
        </span>
      </div>
    </NodeFrame>
  )
})
