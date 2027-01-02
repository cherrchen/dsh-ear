/**
 * Tool, plan, and subagent-delegation chat rows for external-agent records.
 * Every row is the native 24px one-line ToolRow shape shared through
 * `./row-chrome.tsx`: kind icons at 14px, a one-line summary that never
 * drops the harness title, terminal/diff/IN-OUT expanded bodies in the
 * native geometry, and details cards for plans and delegations.
 *
 * @module dsh-ear/client/tool-views
 */

import { memo, useMemo, useState } from 'react'
import {
  DiffBlock,
  IconAgentsOutlineRegular,
  IconApiOutlineRegular,
  IconBrowseOutlineRegular,
  IconChecklistOutlineRegular,
  IconEditOutlineRegular,
  IconSearchOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconThinkOutlineRegular,
  MarkdownText,
  TerminalBlock,
  diffTotals,
  type IconProps,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ExternalPlanChatData, ExternalToolChatData } from './nodes.ts'
import type { ObservedToolCall, ObservedToolKind, OutputContent, ToolCallContent } from './wire.ts'
import {
  firstLineOf,
  formatToolInput,
  terminalExecutionOf,
  toolOutputText,
  toolSummaryOf,
} from './view-utils.ts'
import {
  DetailsCard,
  ExitCodeBadge,
  IoCard,
  ProcessRow,
  useDiffLabels,
  useMarkdownLabels,
  useTerminalLabels,
  type DetailsItem,
  type NodeProps,
  type RowState,
  type T,
} from './row-chrome.tsx'
import css from './views.module.css'

/* ------------------------------------------------------------------------ */
/* Kind presentation.                                                        */
/* ------------------------------------------------------------------------ */

const TOOL_KIND_ICON: Record<ObservedToolKind, (props: IconProps) => React.JSX.Element> = {
  read: IconBrowseOutlineRegular,
  edit: IconEditOutlineRegular,
  delete: IconEditOutlineRegular,
  move: IconEditOutlineRegular,
  search: IconSearchOutlineRegular,
  execute: IconApiOutlineRegular,
  think: IconThinkOutlineRegular,
  fetch: IconBrowseOutlineRegular,
  'switch-mode': IconSettingsOutlineRegular,
  other: IconSparkleRegular,
}

function toolKindKey(kind: ObservedToolKind): Parameters<T>[0] {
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

/* ------------------------------------------------------------------------ */
/* Delegation parsing (pure; shared by the tool row and the message echo).   */
/* ------------------------------------------------------------------------ */

const TASK_STATES = ['starting', 'running', 'completed', 'failed', 'cancelled', 'interrupted'] as const
type TaskState = (typeof TASK_STATES)[number]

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

function taskText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function taskState(value: unknown): TaskState | undefined {
  return TASK_STATES.find((state) => state === value)
}

export function delegationAction(call: ObservedToolCall): 'start' | 'status' | 'cancel' | undefined {
  for (const title of [call.contributedToolId, call.title]) {
    const match = title?.match(/(?:^|[\s/:._-])dsh_subagent_(start|status|cancel)(?:#\d+)?$/)
    if (match) return match[1] as 'start' | 'status' | 'cancel'
  }
  return undefined
}

// Some harnesses echo the MCP result as a separate final assistant message.
// Require the entire envelope and DSH child identifiers to match.
export function delegationEcho(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith('mcp-result:')) return undefined
  const value = taskObject(text.slice('mcp-result:'.length))
  const rows = Array.isArray(value?.tasks) ? value.tasks.map(taskObject) : [value]
  if (
    rows.length > 0 &&
    rows.every((row) => taskText(row?.id)?.startsWith('session-') && taskState(row?.state))
  ) {
    return value
  }
  return undefined
}

function delegationResultOf(call: ObservedToolCall): Record<string, unknown> | undefined {
  const output = taskObject(call.rawOutput)
  return (
    taskObject(output?.structuredContent) ??
    (output?.state || output?.tasks || output?.error ? output : (taskObject(toolOutputText(call)) ?? output))
  )
}

type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'error'

function taskBadgeTone(state: TaskState | 'unknown'): BadgeTone {
  switch (state) {
    case 'running':
    case 'starting':
      return 'info'
    case 'completed':
      return 'success'
    case 'cancelled':
    case 'interrupted':
      return 'warning'
    case 'failed':
      return 'error'
    default:
      return 'neutral'
  }
}

interface DelegationTask {
  readonly state: TaskState | 'unknown'
  readonly title?: string
  readonly id?: string
  readonly description?: string
  /** Error/diagnostic text beside the description, never a bullet. */
  readonly failure?: string
  /** Completed-task output rendered as compact Markdown. */
  readonly output?: string
  readonly lines: readonly string[]
  readonly prompt?: string
}

function parseDelegationTasks(
  result: Record<string, unknown> | undefined,
  input: Record<string, unknown> | undefined,
  call: ObservedToolCall | undefined,
  running: boolean,
  start: boolean,
  t: T,
): readonly DelegationTask[] {
  const rows = Array.isArray(result?.tasks) ? result.tasks.map(taskObject) : [result]
  // A start call names its task through the input alone: the row exists —
  // running while the RPC is unsettled, unknown afterwards — even when the
  // harness never echoes a parseable task state.
  if (rows.every((row) => row === undefined) && !start) return []
  const effectiveRows = rows.every((row) => row === undefined) ? [{}] : rows
  return effectiveRows.map((row) => {
    const state: TaskState | 'unknown' =
      call?.status === 'failed' ? 'failed' : (taskState(row?.state) ?? (running ? 'running' : 'unknown'))
    const failure =
      taskText(row?.error) ??
      taskText(row?.diagnostic) ??
      (state === 'failed' && call !== undefined ? toolOutputText(call) : undefined)
    const output = taskText(row?.output)
    const messages = Array.isArray(row?.messages)
      ? row.messages.map((message) => {
          const item = taskObject(message)
          return [taskText(item?.text), item?.truncated === true ? t('task.truncated') : undefined]
            .filter(Boolean)
            .join(' · ')
        })
      : []
    const title =
      taskText(row?.label) ??
      taskText(row?.name) ??
      taskText(input?.description) ??
      taskText(row?.id) ??
      taskText(input?.id)
    const id = taskText(row?.id)
    const description = taskText(row?.description)
    const prompt = taskText(input?.prompt)
    return {
      state,
      lines: [row?.truncated === true ? t('task.truncated') : undefined, ...messages].filter(
        (line): line is string => line !== undefined,
      ),
      ...(title === undefined ? {} : { title }),
      ...(id === undefined ? {} : { id }),
      ...(description === undefined ? {} : { description }),
      ...(failure === undefined ? {} : { failure }),
      ...(output === undefined ? {} : { output }),
      ...(prompt === undefined ? {} : { prompt }),
    }
  })
}

function delegationSummary(
  action: 'start' | 'status' | 'cancel' | 'result',
  tasks: readonly DelegationTask[],
  input: Record<string, unknown> | undefined,
  t: T,
): string {
  if (action === 'start') {
    return taskText(input?.description) ?? firstLineOf(taskText(input?.prompt) ?? '') ?? ''
  }
  if (action === 'cancel') {
    return taskText(input?.label) ?? taskText(input?.id) ?? ''
  }
  if (tasks.length === 0) return t('task.empty')
  if (tasks.length === 1) return tasks[0]?.title ?? t('task.empty')
  return t('task.count', { count: tasks.length })
}

/** Subagent delegation row in the native DetailsRow shape. */
function DelegationRow({
  t,
  action,
  call,
  result,
  stopped = false,
  useDisclosure,
}: {
  readonly t: T
  readonly action: 'start' | 'status' | 'cancel' | 'result'
  readonly call?: ObservedToolCall | undefined
  readonly result: Record<string, unknown> | undefined
  readonly stopped?: boolean
  readonly useDisclosure: () => { readonly expanded: boolean; readonly toggle: () => void }
}) {
  const disclosure = useDisclosure()
  // The echo of a result IS the assistant's answer: it starts open.
  const [echoOpen, setEchoOpen] = useState(true)
  const open = action === 'result' ? echoOpen : disclosure.expanded
  const toggleOpen =
    action === 'result'
      ? () => {
          setEchoOpen((current) => !current)
        }
      : disclosure.toggle
  const input = taskObject(call?.rawInput)
  const unsettled = call?.status === 'pending' || call?.status === 'in-progress'
  const running = !stopped && unsettled
  const failed = call?.status === 'failed'
  const state: RowState = stopped && unsettled ? 'stopped' : running ? 'running' : failed ? 'error' : 'ok'
  const tasks = useMemo(
    () => parseDelegationTasks(result, input, call, running, action === 'start', t),
    [result, input, call, running, action, t],
  )
  const items: readonly DetailsItem[] = tasks.map((task) => {
    const description = task.failure ?? task.description
    return {
      ...(task.title === undefined ? {} : { title: task.title }),
      badge: { label: t(`task.${task.state}`), tone: taskBadgeTone(task.state) },
      ...(task.id === undefined || task.id === task.title ? {} : { subtitle: task.id }),
      ...(description === undefined ? {} : { description }),
      ...(task.lines.length === 0 ? {} : { lines: task.lines }),
      ...(task.output === undefined ? {} : { markdown: task.output }),
      ...(task.prompt === undefined
        ? {}
        : { groups: [{ label: t('task.prompt'), items: [{ description: task.prompt }] }] }),
    }
  })
  const outputText = call === undefined ? undefined : toolOutputText(call)
  const failureLine = failed && outputText !== undefined ? firstLineOf(outputText) : undefined
  const summaryText = failureLine ?? delegationSummary(action, tasks, input, t)
  const parsed = tasks.length > 0
  const inputText = call === undefined ? undefined : formatToolInput(call.rawInput)
  const expandable = parsed || inputText !== undefined || outputText !== undefined
  return (
    <div data-subagent-task={action} data-task-state={tasks[0]?.state}>
      <ProcessRow
        t={t}
        icon={<IconAgentsOutlineRegular size={14} />}
        title={t(`task.${action}`)}
        state={state}
        expanded={open}
        onToggle={toggleOpen}
        expandable={expandable}
        summary={{
          text: summaryText,
          error: failed && failureLine !== undefined,
          stopped: state === 'stopped',
        }}
      >
        {parsed ? (
          <DetailsCard items={items} empty={t('task.empty')} t={t} />
        ) : (
          <IoCard input={inputText} output={outputText} error={failed} t={t} />
        )}
      </ProcessRow>
    </div>
  )
}

/** The harness's delegation echo rendered as a result row (starts open). */
export function DelegationResultRow({
  t,
  result,
  useDisclosure,
}: {
  readonly t: T
  readonly result: Record<string, unknown>
  readonly useDisclosure: () => { readonly expanded: boolean; readonly toggle: () => void }
}) {
  return <DelegationRow t={t} action="result" result={result} useDisclosure={useDisclosure} />
}

/* ------------------------------------------------------------------------ */
/* external-tool                                                             */
/* ------------------------------------------------------------------------ */

export type ExternalToolViewProps = NodeProps<'external-tool'>

interface ExtraContentProps {
  readonly item: ToolCallContent
  readonly labels: MarkdownLabels
}

/** Rich non-text content entries: images keep the card indent and radius. */
function ExtraContent({ item, labels }: ExtraContentProps) {
  if (item.type !== 'content') return null
  const content: OutputContent = item.content
  switch (content.type) {
    case 'image': {
      const src =
        content.data !== undefined && content.data !== ''
          ? `data:${content.mimeType};base64,${content.data}`
          : content.uri
      return src !== undefined ? (
        <img className={css.toolImage} src={src} alt={content.uri ?? content.mimeType} />
      ) : (
        <div className={css.detailLine}>{content.mimeType}</div>
      )
    }
    case 'audio':
      return <div className={css.detailLine}>audio · {content.mimeType}</div>
    case 'resource-link':
      return (
        <div className={css.detailLine}>
          {/^https?:\/\//i.test(content.uri) ? (
            <a className={css.link} href={content.uri} target="_blank" rel="noopener noreferrer">
              {content.name}
            </a>
          ) : (
            `${content.name} · ${content.uri}`
          )}
        </div>
      )
    case 'resource':
      return content.text !== undefined ? (
        <MarkdownText text={content.text} labels={labels} variant="compact" />
      ) : (
        <div className={css.detailLine}>resource · {content.uri}</div>
      )
    default:
      return null
  }
}

/** Observed tool call in the native one-line ToolRow shape. */
export const ExternalToolView = memo(function ExternalToolView({
  node,
  t,
  useDisclosure,
  cwd,
  openFile,
}: ExternalToolViewProps) {
  const data: ExternalToolChatData = node.data
  const call: ObservedToolCall = data.call
  const KindIcon = TOOL_KIND_ICON[call.kind] ?? IconSparkleRegular
  const diffLabels = useDiffLabels(t)
  const terminalLabels = useTerminalLabels(t)
  const markdownLabels = useMarkdownLabels(t)
  const { expanded, toggle } = useDisclosure()

  const action = delegationAction(call)
  if (action !== undefined) {
    return (
      <DelegationRow
        t={t}
        action={action}
        call={call}
        result={delegationResultOf(call)}
        stopped={data.stopped}
        useDisclosure={useDisclosure}
      />
    )
  }

  const unsettled = call.status === 'pending' || call.status === 'in-progress'
  const stopped = data.stopped && unsettled
  const running = !stopped && unsettled
  const terminal = call.kind === 'execute' ? terminalExecutionOf(call) : undefined
  const exitCode = terminal?.exitCode
  const exitFailed = exitCode !== undefined && exitCode !== 0
  const failed = call.status === 'failed'
  const state: RowState = stopped ? 'stopped' : running ? 'running' : failed || exitFailed ? 'error' : 'ok'

  const facts = toolSummaryOf(call, cwd)
  const outputText = toolOutputText(call)
  const inputText = formatToolInput(call.rawInput)
  const diffs = call.content.flatMap((item) =>
    item.type === 'diff' ? [{ path: item.path, oldText: item.oldText ?? null, newText: item.newText }] : [],
  )
  const hasDiff = diffs.length > 0
  const totals = state === 'ok' && hasDiff ? diffTotals(diffs) : undefined

  // Failure rows carry the first output line in the error colour; execute
  // exits keep their description beside the exit-status capsule. Stopped
  // execute rows replace the summary with the stopped label; other stopped
  // kinds keep their summary in the warning colour.
  let summaryText = facts.text
  let errorSummary = false
  if (state === 'error' && !exitFailed) {
    const line = outputText === undefined ? undefined : firstLineOf(outputText)
    if (line !== undefined && line !== '') summaryText = line
    errorSummary = true
  }
  if (state === 'stopped' && call.kind === 'execute') summaryText = t('row.stopped')

  const locations = call.locations
  const showLocations = locations.length > 0 && facts.filePath === undefined
  const extraItems = call.content.filter((item) => item.type === 'content' && item.content.type !== 'text')
  // The extracted terminal card already IS the execute call's terminal
  // reference; other kinds list theirs as plain muted lines.
  const terminalRefs =
    terminal === undefined
      ? call.content.flatMap((item) => (item.type === 'terminal' ? [item.terminalId] : []))
      : []
  const sessionRefs = call.content.flatMap((item) => (item.type === 'session' ? [item.sessionId] : []))
  const showIo = terminal === undefined && (inputText !== undefined || outputText !== undefined)
  const diffOutputOnly = terminal === undefined && hasDiff && outputText !== undefined
  const plainIo = terminal === undefined && !hasDiff && showIo
  const hasDetails =
    terminal !== undefined ||
    hasDiff ||
    showIo ||
    showLocations ||
    extraItems.length > 0 ||
    terminalRefs.length > 0 ||
    sessionRefs.length > 0

  const fileLinkable = facts.filePath !== undefined && state === 'ok' && call.kind !== 'delete'
  return (
    <ProcessRow
      t={t}
      icon={<KindIcon size={14} />}
      title={t(toolKindKey(call.kind))}
      state={state}
      expanded={expanded}
      onToggle={toggle}
      expandable={hasDetails}
      summary={{
        text: summaryText,
        error: errorSummary,
        stopped: state === 'stopped',
        ...(fileLinkable ? { filePath: facts.filePath, onOpenFile: openFile } : {}),
        ...(facts.fileLine === undefined ? {} : { fileLine: facts.fileLine }),
        ...(facts.href === undefined || state !== 'ok' ? {} : { href: facts.href }),
      }}
      badge={
        exitFailed ? <ExitCodeBadge label={t('terminal.exitCode', { exitCode: exitCode ?? 0 })} /> : undefined
      }
      totals={totals}
    >
      <div data-tool-call={call.id}>
        {terminal !== undefined && (
          <TerminalBlock
            command={terminal.command}
            cwd={terminal.cwd}
            output={terminal.output}
            exitCode={terminal.exitCode}
            running={running}
            maxLines={Infinity}
            labels={terminalLabels}
            className={css.terminalBody}
          />
        )}
        {hasDiff && <DiffBlock diffs={diffs} labels={diffLabels} maxLines={9} className={css.diffBody} />}
        {diffOutputOnly && <IoCard output={outputText} error={state === 'error'} t={t} />}
        {plainIo && <IoCard input={inputText} output={outputText} error={state === 'error'} t={t} />}
        {showLocations &&
          locations.map((location, index) => (
            <div key={index} className={css.detailLine}>
              {location.path}
              {location.line === undefined ? '' : `:${location.line}`}
            </div>
          ))}
        {terminalRefs.map((id) => (
          <div key={id} className={css.detailLine} data-terminal-ref={id}>
            {t('node.tool.terminal', { id })}
          </div>
        ))}
        {sessionRefs.map((id) => (
          <div key={id} className={css.detailLine} data-session-ref={id}>
            {t('node.tool.sessionRef', { id })}
          </div>
        ))}
        {extraItems.map((item, index) => (
          <ExtraContent key={index} item={item} labels={markdownLabels} />
        ))}
      </div>
    </ProcessRow>
  )
})

/* ------------------------------------------------------------------------ */
/* external-plan — native todo row.                                          */
/* ------------------------------------------------------------------------ */

export type ExternalPlanViewProps = NodeProps<'external-plan'>

/** Latest harness-published plan snapshot in the native todo-row shape. */
export const ExternalPlanView = memo(function ExternalPlanView({
  node,
  t,
  useDisclosure,
}: ExternalPlanViewProps) {
  const data: ExternalPlanChatData = node.data
  const { expanded, toggle } = useDisclosure()
  const done = data.entries.filter((entry) => entry.status === 'completed').length
  const active = data.entries.filter((entry) => entry.status === 'in-progress')
  const firstActive = active[0]
  const head = t('plan.completed', { done, total: data.entries.length })
  const summaryText = firstActive === undefined ? head : `${head} · ${firstActive.content}`
  const activeExtra = firstActive === undefined ? 0 : active.length - 1
  const statusLabel = (status: 'pending' | 'in-progress' | 'completed'): string =>
    status === 'completed'
      ? t('plan.status.completed')
      : status === 'in-progress'
        ? t('plan.status.inProgress')
        : t('plan.status.pending')
  const items: readonly DetailsItem[] = data.entries.map((entry) => ({
    title: entry.content,
    status: {
      value: entry.status === 'in-progress' ? 'in_progress' : entry.status,
      label: statusLabel(entry.status),
    },
  }))
  return (
    <ProcessRow
      t={t}
      icon={<IconChecklistOutlineRegular size={14} />}
      title={t('node.plan.title')}
      state="ok"
      expanded={expanded}
      onToggle={toggle}
      expandable={data.entries.length > 0}
      summary={{ text: summaryText }}
      suffix={activeExtra > 0 ? `+${activeExtra}` : undefined}
    >
      <div data-plan-entries={data.entries.length}>
        <DetailsCard items={items} empty={t('task.empty')} t={t} />
      </div>
    </ProcessRow>
  )
})
