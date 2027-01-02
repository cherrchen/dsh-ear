/**
 * Chat-node renderers for external-agent records: assistant text, reasoning,
 * turn/runtime notices, and inter-session messages. Tool, plan, and
 * delegation rows live in `./tool-views.tsx`; every row shares the chrome in
 * `./row-chrome.tsx`. Geometry follows the native rc.5 rows — the reasoning
 * disclosure is an exact ReasoningRow port, notices are MessageItem's
 * turn-error rows or the quiet stopped tag, and inter-session messages use
 * ContextInjectionRow's disclosure shape.
 *
 * @module dsh-ear/client/views
 */

import { memo, useMemo } from 'react'
import {
  DisclosureRow,
  IconPaperPlaneOutlineRegular,
  IconThinkOutlineRegular,
  MarkdownText,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ExternalMessageChatData,
  ExternalNoticeChatData,
  ExternalReasoningChatData,
  ExternalSessionMessageChatData,
} from './nodes.ts'
import type { TurnOutcome } from './wire.ts'
import { firstLineOf, latestCompletedParagraphFirstLine, reasoningText } from './view-utils.ts'
import { TurnErrorRow, useMarkdownLabels, type NodeProps } from './row-chrome.tsx'
import { DelegationResultRow, delegationEcho } from './tool-views.tsx'
import css from './views.module.css'

export { ExternalToolView, ExternalPlanView } from './tool-views.tsx'

/* ------------------------------------------------------------------------ */
/* external-message                                                          */
/* ------------------------------------------------------------------------ */

export type ExternalMessageViewProps = NodeProps<'external-message'>

/** Streamed external assistant/user text as ordinary Markdown. */
export const ExternalMessageView = memo(function ExternalMessageView({
  node,
  t,
  useDisclosure,
}: ExternalMessageViewProps) {
  const data: ExternalMessageChatData = node.data
  const labels = useMarkdownLabels(t)
  const echo = data.role === 'assistant' && !data.streaming ? delegationEcho(data.text) : undefined
  if (echo !== undefined) {
    return <DelegationResultRow t={t} result={echo} useDisclosure={useDisclosure} />
  }
  return <MarkdownText text={data.text} streaming={data.streaming} labels={labels} />
})

/* ------------------------------------------------------------------------ */
/* external-reasoning — exact native ReasoningRow geometry.                  */
/* ------------------------------------------------------------------------ */

export type ExternalReasoningViewProps = NodeProps<'external-reasoning'>

const THINK_ICON = <IconThinkOutlineRegular size={14} />

/** Harness-reported reasoning in the native Think disclosure shape. */
export const ExternalReasoningView = memo(function ExternalReasoningView({
  node,
  t,
  useDisclosure,
  usePresentation,
}: ExternalReasoningViewProps) {
  const data: ExternalReasoningChatData = node.data
  const labels = useMarkdownLabels(t)
  const { expanded, toggle } = useDisclosure()
  const running = data.streaming
  const { text, hidden } = useMemo(() => {
    const display = reasoningText(data.text)
    return { text: display, hidden: display !== data.text && display.trim() === '' }
  }, [data.text])
  const summaryText = running ? latestCompletedParagraphFirstLine(text) : firstLineOf(text)
  const summary = useMemo(() => summaryText.replaceAll('**', ''), [summaryText])
  const preview = usePresentation(
    (policy: { settledReasoningPreview: boolean }) =>
      !expanded && summary !== '' && (running || policy.settledReasoningPreview),
  )
  const collapsedContent = useMemo(
    () => (
      <>
        <span className={css.thinkSeparator} data-shimmer-decoration aria-hidden />
        <span className={css.thinkSummary} data-streaming={running || undefined}>
          <span className={css.thinkSummaryText}>
            <TextShimmer>{summary}</TextShimmer>
          </span>
        </span>
      </>
    ),
    [running, summary],
  )
  if (hidden || data.text.trim() === '') return null
  return (
    <div
      className={css.thinkRoot}
      data-variant="think"
      data-state={running ? 'running' : 'ok'}
      data-expanded={expanded || undefined}
      data-preview={preview || undefined}
    >
      {running && <span className={css.visuallyHidden}>{t('row.running')}</span>}
      <DisclosureRow
        rowClassName={css.thinkRow}
        leadingClassName={css.thinkLeading}
        titleClassName={css.thinkTitle}
        icon={THINK_ICON}
        title={t('node.reasoning')}
        running={running}
        open={expanded}
        expandable
        expandOnRowClick
        onToggle={toggle}
        collapsedContent={collapsedContent}
      >
        {expanded ? (
          <div className={css.thinkBody}>
            <MarkdownText text={text} streaming={running} labels={labels} variant="compact" />
          </div>
        ) : undefined}
      </DisclosureRow>
    </div>
  )
})

/* ------------------------------------------------------------------------ */
/* external-notice                                                           */
/* ------------------------------------------------------------------------ */

export type ExternalNoticeViewProps = NodeProps<'external-notice'>

type TurnNoticeOutcome = Exclude<TurnOutcome, { readonly kind: 'completed' }>

/** Turn-outcome or runtime-failure notice row. */
export const ExternalNoticeView = memo(function ExternalNoticeView({ node, t }: ExternalNoticeViewProps) {
  const data: ExternalNoticeChatData = node.data
  if (data.kind === 'turn' && data.outcome.kind === 'cancelled') {
    // The native aborted-turn marker: a quiet inline tag, no icon and no chrome.
    return (
      <span className={css.stoppedTag} data-notice-kind="turn" data-notice-outcome="cancelled">
        {t('row.stopped')}
      </span>
    )
  }
  if (data.kind === 'turn') {
    const outcome: TurnNoticeOutcome = data.outcome
    const warning = outcome.kind === 'max-tokens' || outcome.kind === 'max-turn-requests'
    const title =
      outcome.kind === 'failed'
        ? t('node.notice.turn.failed')
        : outcome.kind === 'refused'
          ? t('node.notice.turn.refused')
          : outcome.kind === 'max-tokens'
            ? t('node.notice.turn.maxTokens')
            : t('node.notice.turn.maxTurnRequests')
    const message =
      outcome.kind === 'failed'
        ? outcome.failure.message
        : outcome.kind === 'refused'
          ? outcome.reason
          : undefined
    const code = outcome.kind === 'failed' ? outcome.failure.code : undefined
    return (
      <TurnErrorRow
        tone={warning ? 'warning' : 'error'}
        title={title}
        message={message}
        code={code}
        dataAttributes={{ 'data-notice-kind': 'turn', 'data-notice-outcome': outcome.kind }}
      />
    )
  }
  return (
    <TurnErrorRow
      tone="error"
      title={t('node.notice.runtime.failed')}
      message={data.failure?.message}
      code={data.failure?.code}
      dataAttributes={{ 'data-notice-kind': 'runtime', 'data-notice-outcome': data.state }}
    />
  )
})

/* ------------------------------------------------------------------------ */
/* external-session-message — native ContextInjectionRow shape.              */
/* ------------------------------------------------------------------------ */

export type ExternalSessionMessageViewProps = NodeProps<'external-session-message'>

/**
 * One inter-session message (ADR-0016): a collapsed disclosure naming the
 * sender/recipient pair beside the first line, expanding into the compact
 * Markdown body.
 */
export const ExternalSessionMessageView = memo(function ExternalSessionMessageView({
  node,
  t,
  useDisclosure,
}: ExternalSessionMessageViewProps) {
  const data: ExternalSessionMessageChatData = node.data
  const labels = useMarkdownLabels(t)
  const { expanded, toggle } = useDisclosure()
  if (data.text.trim() === '') return null
  const source =
    data.senderId !== undefined || data.recipientId !== undefined
      ? `${data.senderId ?? t('node.sessionMessage.unknownParty')} → ${data.recipientId ?? t('node.sessionMessage.unknownParty')}`
      : undefined
  return (
    <div className={css.injectionRoot} data-open={expanded || undefined} data-notice-kind="session-message">
      <DisclosureRow
        chevronClassName={css.injectionChevron}
        icon={<IconPaperPlaneOutlineRegular size={14} />}
        title={t('node.sessionMessage.title')}
        collapsedContent={
          <>
            {source !== undefined && (
              <>
                <span className={css.sep} aria-hidden />
                <span className={css.injectionSource} data-context-source>
                  {source}
                </span>
              </>
            )}
            <span className={css.sep} aria-hidden />
            <span className={css.injectionSummary} data-context-summary>
              {firstLineOf(data.text)}
            </span>
          </>
        }
        keepContentWhenOpen
        open={expanded}
        expandable
        expandOnRowClick
        onToggle={toggle}
      >
        <div className={css.injectionBody} data-context-injection-body>
          <MarkdownText text={data.text} labels={labels} variant="compact" />
        </div>
      </DisclosureRow>
    </div>
  )
})
