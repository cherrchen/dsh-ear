/**
 * Chat-node renderers for external-agent records.
 *
 * One component per `external-*` kind declared through the `ChatNodeDataMap`
 * merge in `./nodes.ts`. The rows follow the native process-row language:
 * localized action-word titles, compact summaries, shimmer while running,
 * terminal-shaped execute output, and no provenance capsules. Replay and
 * live records render identically: both arrive as the same folded node data,
 * and reconnect rides the native event window — no client cache.
 *
 * @module dsh-ear/client/views
 */

import { memo, useMemo } from 'react'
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
  JsonTree,
  MarkdownText,
  TerminalBlock,
  TextShimmer,
  type DiffBlockLabels,
  type IconProps,
  type JsonTreeLabels,
  type MarkdownLabels,
  type TerminalBlockLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ExternalMessageChatData,
  ExternalNoticeChatData,
  ExternalPlanChatData,
  ExternalReasoningChatData,
  ExternalToolChatData,
} from './nodes.ts'
import type { ExternalAgentKey } from './locales.ts'
import { isRecord } from './wire.ts'
import type {
  ObservedToolCall,
  ObservedToolKind,
  OutputContent,
  PlanEntry,
  RuntimeFailure,
  ToolCallContent,
  TurnOutcome,
} from './wire.ts'
import { reasoningSummary, terminalExecutionOf } from './view-utils.ts'
import css from './views.module.css'

/** Translate function of this plugin's locale namespace. */
type T = TranslateNS<'external-agent'>

/** Full props of one external chat renderer. */
type NodeProps<
  Kind extends
    'external-message' | 'external-reasoning' | 'external-tool' | 'external-plan' | 'external-notice',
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

function useJsonLabels(t: T): JsonTreeLabels {
  const copyValue = t('json.copyValue')
  const copyJson = t('json.copyJson')
  const copyPath = t('json.copyPath')
  const copyPrettyJson = t('json.copyPrettyJson')
  const copyCompactJson = t('json.copyCompactJson')
  const copied = t('json.copied')
  const copyFailed = t('json.copyFailed')
  const collapseNode = t('json.collapseNode')
  const expandNode = t('json.expandNode')
  return useMemo(
    () => ({
      copyValue,
      copyJson,
      copyPath,
      copyPrettyJson,
      copyCompactJson,
      copied,
      copyFailed,
      collapseNode,
      expandNode,
      copyButtonTitle: (action: string) => t('json.copyButtonTitle', { action }),
    }),
    [
      t,
      copyValue,
      copyJson,
      copyPath,
      copyPrettyJson,
      copyCompactJson,
      copied,
      copyFailed,
      collapseNode,
      expandNode,
    ],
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

export type ExternalMessageViewProps = NodeProps<'external-message'>

/** Streamed external assistant/user text as ordinary Markdown. */
export const ExternalMessageView = memo(function ExternalMessageView({ node, t }: ExternalMessageViewProps) {
  const data: ExternalMessageChatData = node.data
  const labels = useMarkdownLabels(t)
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
  }
}

/** JsonTree accepts objects/arrays; wrap primitives so raw values still render. */
function jsonTreeData(value: unknown): object | unknown[] {
  return isRecord(value) || Array.isArray(value) ? value : { value }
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
  const jsonLabels = useJsonLabels(t)
  const terminalLabels = useTerminalLabels(t)
  const { expanded, toggle } = useDisclosure()
  const terminal = call.kind === 'execute' ? terminalExecutionOf(call) : undefined
  const commandFirstLine = terminal?.command.split('\n', 1)[0]
  const summary = commandFirstLine !== undefined && commandFirstLine !== '' ? commandFirstLine : call.title
  const running = call.status === 'pending' || call.status === 'in-progress'
  const failed = call.status === 'failed'
  const visibleContent =
    terminal === undefined
      ? call.content
      : call.content.filter(
          (item) => item.type !== 'terminal' && !(item.type === 'content' && item.content.type === 'text'),
        )
  const hasDetails =
    terminal !== undefined ||
    visibleContent.length > 0 ||
    call.locations.length > 0 ||
    call.rawInput !== undefined ||
    call.rawOutput !== undefined
  return (
    <NodeFrame>
      <DisclosureRow
        {...WRAPPING_ROW_PROPS}
        icon={<KindIcon size={16} />}
        title={t(toolKindKey(call.kind))}
        open={expanded}
        expandable={hasDetails}
        onToggle={toggle}
        running={running}
        expandOnRowClick
        keepContentWhenOpen
        collapsedContent={<RowSummary summary={summary} error={failed} />}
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
          {visibleContent.length === 0 && call.rawOutput === undefined && terminal === undefined && (
            <span className={css.hint}>{t('node.tool.noContent')}</span>
          )}
          {visibleContent.map((item, index) => (
            <ToolContentView
              key={index}
              item={item}
              markdownLabels={markdownLabels}
              diffLabels={diffLabels}
              t={t}
            />
          ))}
          {terminal === undefined && call.rawInput !== undefined && (
            <details className={css.raw}>
              <summary>{t('node.tool.rawInput')}</summary>
              <JsonTree
                data={jsonTreeData(call.rawInput)}
                label={t('node.tool.rawInput')}
                labels={jsonLabels}
              />
            </details>
          )}
          {terminal === undefined && call.rawOutput !== undefined && (
            <details className={css.raw}>
              <summary>{t('node.tool.rawOutput')}</summary>
              <JsonTree
                data={jsonTreeData(call.rawOutput)}
                label={t('node.tool.rawOutput')}
                labels={jsonLabels}
              />
            </details>
          )}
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
        collapsedContent={
          <span className={css.hint}>
            {completed}/{data.entries.length}
          </span>
        }
      >
        <ul className={css.planList} data-plan-entries={data.entries.length}>
          {data.entries.map((entry, index) => (
            <li key={index} className={css.planEntry} data-plan-status={entry.status}>
              {planStatusIcon(entry.status)}
              <span className={css.planContent}>{entry.content}</span>
            </li>
          ))}
        </ul>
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
