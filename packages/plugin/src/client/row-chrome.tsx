/**
 * Shared chat-row chrome for the external-agent surfaces: the native 24px
 * one-line process row, the turn-error row, the IN/OUT card, and the details
 * card. One implementation consumed by the tool, plan, delegation, and
 * notice views — geometry copied from the native rc.5 rows (ToolRow,
 * MessageItem, ToolDetails).
 *
 * @module dsh-ear/client/row-chrome
 */

import { useMemo } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type {
  PropsLocale,
  PropsRenderFactories,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots'
import {
  DisclosureRow,
  IconCheckOutlineRegular,
  IconChevronRightOutlineRegular,
  IconPlayOutlineRegular,
  MarkdownText,
  StateDot,
  Tag,
  TextShimmer,
  type DiffBlockLabels,
  type MarkdownLabels,
  type TerminalBlockLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import css from './views.module.css'

/** Translate function of this plugin's locale namespace. */
export type T = TranslateNS<'external-agent'>

/** Full props of one external chat renderer. */
export type NodeProps<
  Kind extends
    | 'external-message'
    | 'external-reasoning'
    | 'external-tool'
    | 'external-plan'
    | 'external-notice'
    | 'external-session-message',
> = PropsRuntime<'conversation.chat.node', Kind> & PropsLocale<'external-agent'> & PropsRenderFactories

export function useMarkdownLabels(t: T): MarkdownLabels {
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

export function useDiffLabels(t: T): DiffBlockLabels {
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

export function useTerminalLabels(t: T): TerminalBlockLabels {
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

/* ------------------------------------------------------------------------ */
/* Process row chrome.                                                       */
/* ------------------------------------------------------------------------ */

/**
 * Lifecycle of one process row. The native union's fifth state, `preparing`,
 * is the host's pre-dispatch phase; harness-observed calls are always already
 * dispatched, so the union here starts at `running`.
 */
export type RowState = 'ok' | 'running' | 'error' | 'stopped'

/** Visually hidden run-state label for assistive technology, like native. */
export function stateStatus(state: RowState, t: T): string | null {
  switch (state) {
    case 'running':
      return t('row.running')
    case 'error':
      return t('row.failed')
    case 'stopped':
      return t('row.stopped')
    default:
      return null
  }
}

/** Native exit-status capsule: neutral Tag with a failure dot. */
export function ExitCodeBadge({ label }: { label: string }) {
  return (
    <Tag tone="neutral" className={css.exitBadge}>
      <span className={css.exitBadgeDot} aria-hidden />
      {label}
    </Tag>
  )
}

/** Structured summary content of one collapsed process row. */
export interface RowSummaryProps {
  readonly text: string
  /** First failure line colouring; incompatible with the file link. */
  readonly error?: boolean
  /** Normal summary in the stopped warning colour. */
  readonly stopped?: boolean
  /** Render as the native dotted path button opening this file. */
  readonly filePath?: string
  readonly fileLine?: number
  readonly onOpenFile?: ((path: string, options?: { line?: number }) => void) | undefined
  /** Render as an external-link anchor instead of plain text. */
  readonly href?: string
}

/**
 * Keep Enter/Space on the focused path or URL link from bubbling to the row's
 * keydown handler, which would preventDefault() the key and toggle expand
 * instead of activating the link — the keyboard analogue of the click
 * handlers' stopPropagation.
 */
function summaryLinkKeyDown(event: KeyboardEvent<HTMLElement>): void {
  if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
}

/** The collapsed row's summary slot: separator dot plus content, exactly native. */
export function RowSummaryContent({
  summary,
  suffix,
  badge,
  totals,
}: {
  readonly summary: RowSummaryProps | undefined
  readonly suffix?: string | undefined
  readonly badge?: ReactNode
  readonly totals?: { readonly added: number; readonly removed: number } | undefined
}) {
  if (summary === undefined || summary.text === '') return null
  const text = <TextShimmer>{summary.text}</TextShimmer>
  return (
    <>
      <span className={css.sep} data-shimmer-decoration aria-hidden />
      {summary.filePath !== undefined && summary.onOpenFile !== undefined ? (
        <button
          type="button"
          className={css.fileLink}
          onClick={(event) => {
            event.stopPropagation()
            const open = summary.onOpenFile
            if (open === undefined) return
            if (summary.fileLine === undefined) open(summary.filePath ?? '')
            else open(summary.filePath ?? '', { line: summary.fileLine })
          }}
          onKeyDown={summaryLinkKeyDown}
        >
          {text}
        </button>
      ) : summary.href !== undefined ? (
        <a
          className={css.fileLink}
          href={summary.href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => {
            event.stopPropagation()
          }}
          onKeyDown={summaryLinkKeyDown}
        >
          {text}
        </a>
      ) : (
        <span
          className={`${css.summary}${summary.error === true ? ` ${css.errorSummary}` : ''}${
            summary.stopped === true ? ` ${css.stoppedSummary}` : ''
          }`}
        >
          {text}
        </span>
      )}
      {badge}
      {suffix !== undefined && suffix !== '' && (
        <TextShimmer className={css.summarySuffix}>{suffix}</TextShimmer>
      )}
      {totals !== undefined && (
        <TextShimmer className={`${css.summarySuffix} ${css.diffStat}`}>
          <span className={css.diffAdded}>{`+${totals.added}`}</span>{' '}
          <span className={css.diffRemoved}>{`-${totals.removed}`}</span>
        </TextShimmer>
      )}
    </>
  )
}

/**
 * The native 24px one-line process row shared by every external row kind:
 * DisclosureRow chrome, visually-hidden state text, and the collapsed
 * summary slot. Bodies mount only while expanded.
 */
export function ProcessRow({
  icon,
  title,
  state,
  expanded,
  onToggle,
  expandable,
  summary,
  suffix,
  badge,
  totals,
  children,
  t,
}: {
  readonly icon: ReactNode
  readonly title: string
  readonly state: RowState
  readonly expanded: boolean
  readonly onToggle: () => void
  readonly expandable: boolean
  readonly summary?: RowSummaryProps | undefined
  readonly suffix?: string | undefined
  readonly badge?: ReactNode
  readonly totals?: { readonly added: number; readonly removed: number } | undefined
  readonly children?: ReactNode
  readonly t: T
}) {
  const status = stateStatus(state, t)
  const open = expanded && expandable
  return (
    <div className={css.rowRoot}>
      {status !== null && <span className={css.visuallyHidden}>{status}</span>}
      <DisclosureRow
        rowClassName={css.row}
        leadingClassName={css.leading}
        titleClassName={css.title}
        icon={icon}
        title={title}
        running={state === 'running'}
        open={open}
        expandable={expandable}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={onToggle}
        collapsedContent={
          <RowSummaryContent summary={summary} suffix={suffix} badge={badge} totals={totals} />
        }
      >
        {open ? <div className={css.bodyWrap}>{children}</div> : undefined}
      </DisclosureRow>
    </div>
  )
}

/* ------------------------------------------------------------------------ */
/* Turn-error row (native MessageItem geometry).                             */
/* ------------------------------------------------------------------------ */

/** One turn-positioned terminal feedback row in exact native geometry. */
export function TurnErrorRow({
  tone,
  title,
  message,
  code,
  role = 'status',
  dataAttributes,
}: {
  readonly tone: 'error' | 'warning'
  readonly title?: string | undefined
  readonly message?: string | undefined
  readonly code?: string | undefined
  readonly role?: 'status' | 'alert'
  readonly dataAttributes?: Record<string, string | undefined>
}) {
  return (
    <div className={css.turnErrorRow} role={role} {...dataAttributes}>
      <StateDot state={tone} className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        {title !== undefined && title !== '' && (
          <span className={tone === 'error' ? css.turnErrorTitle : css.maxTokensTitle}>{title}</span>
        )}
        {message !== undefined && message !== '' && <span className={css.turnErrorMessage}>{message}</span>}
      </div>
      {code !== undefined && code !== '' && <code className={css.turnErrorCode}>{code}</code>}
    </div>
  )
}

/* ------------------------------------------------------------------------ */
/* IN/OUT card.                                                              */
/* ------------------------------------------------------------------------ */

/** Native input/output card; sections render only when their text exists. */
export function IoCard({
  input,
  output,
  error = false,
  t,
}: {
  readonly input?: string | undefined
  readonly output?: string | undefined
  readonly error?: boolean
  readonly t: T
}) {
  return (
    <div className={css.ioCard}>
      {input !== undefined && (
        <div className={css.ioSection}>
          <span className={css.ioLabel}>{t('node.tool.input')}</span>
          <span className={css.ioText}>{input}</span>
        </div>
      )}
      {input !== undefined && output !== undefined && <span className={css.ioDivider} aria-hidden />}
      {output !== undefined && (
        <div className={css.ioSection}>
          <span className={css.ioLabel}>{t('node.tool.output')}</span>
          <span className={css.ioText} data-error={error || undefined}>
            {output}
          </span>
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------------ */
/* Details card (native ToolDetails geometry, read-only subset).             */
/* ------------------------------------------------------------------------ */

/** One entity row inside the details card. */
export interface DetailsItem {
  readonly title?: string
  readonly subtitle?: string
  readonly description?: string
  readonly badge?: {
    readonly label: string
    readonly tone: 'neutral' | 'info' | 'success' | 'warning' | 'error'
  }
  readonly status?: { readonly value: 'completed' | 'in_progress' | 'pending'; readonly label: string }
  readonly fields?: readonly { readonly label: string; readonly value: string }[]
  readonly lines?: readonly string[]
  /** Task output rendered as compact Markdown, like the native details card. */
  readonly markdown?: string
  readonly groups?: readonly { readonly label: string; readonly items: readonly DetailsItem[] }[]
}

function DetailsItemView({ item, t }: { readonly item: DetailsItem; readonly t: T }) {
  const markdownLabels = useMarkdownLabels(t)
  const status = item.status
  return (
    <li className={css.detailsItem} data-status={status?.value}>
      {item.title !== undefined && (
        <div className={css.detailsHeading} data-has-status={status !== undefined || undefined}>
          {status !== undefined && (
            <span className={css.detailsStatus} role="img" aria-label={status.label}>
              {status.value === 'completed' ? (
                <IconCheckOutlineRegular size={14} />
              ) : status.value === 'in_progress' ? (
                <IconPlayOutlineRegular size={14} />
              ) : (
                <span className={css.detailsPending} />
              )}
            </span>
          )}
          <span className={css.detailsText}>{item.title}</span>
          {item.badge !== undefined && (
            <span className={css.detailsBadge} data-tone={item.badge.tone}>
              {item.badge.label}
            </span>
          )}
          {status !== undefined && (
            <span className={css.detailsStatusText}>
              <span>{status.label}</span>
            </span>
          )}
        </div>
      )}
      {item.subtitle !== undefined && <div className={css.detailsSubtitle}>{item.subtitle}</div>}
      {item.description !== undefined && <p className={css.detailsDescription}>{item.description}</p>}
      {item.fields !== undefined && item.fields.length > 0 && (
        <dl className={css.detailsFields}>
          {item.fields.map((field) => (
            <div key={field.label} className={css.detailsField}>
              <dt>{field.label}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {item.lines !== undefined && item.lines.length > 0 && (
        <ul className={css.detailsLines}>
          {item.lines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      )}
      {item.markdown !== undefined && (
        <div className={css.detailsProse}>
          <MarkdownText text={item.markdown} labels={markdownLabels} variant="compact" />
        </div>
      )}
      {item.groups?.map((group, index) => (
        <details key={index} className={css.detailsGroup}>
          <summary>
            <IconChevronRightOutlineRegular />
            <span>{group.label}</span>
          </summary>
          <ul className={css.detailsList}>
            {group.items.map((child, childIndex) => (
              <DetailsItemView key={childIndex} item={child} t={t} />
            ))}
          </ul>
        </details>
      ))}
    </li>
  )
}

/** Read-only fields/list card in the native ToolDetails shape. */
export function DetailsCard({
  items,
  empty,
  t,
}: {
  readonly items: readonly DetailsItem[]
  readonly empty?: string | undefined
  readonly t: T
}) {
  return (
    <div className={css.detailsRoot}>
      {items.length === 0 ? (
        <p className={css.detailsEmpty}>{empty}</p>
      ) : (
        <ul className={css.detailsList}>
          {items.map((item, index) => (
            <DetailsItemView key={index} item={item} t={t} />
          ))}
        </ul>
      )}
    </div>
  )
}
