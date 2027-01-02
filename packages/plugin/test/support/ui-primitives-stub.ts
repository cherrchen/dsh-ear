/**
 * Vitest-only stand-in for `@deepseek-ai/dsh-client-ui-primitives`.
 *
 * The published primitives package declares its runtime libraries
 * (clsx, diff, katex, micromark, shiki, …) as devDependencies — they exist
 * only inside the composed web client's module table, never in a plain
 * node_modules. Importing the real `lib/index.js` under vitest therefore
 * fails on the first bare specifier.
 *
 * The stubs render minimal inspectable HTML (text props and children pass
 * through) so `react-dom/server` smoke specs can assert what a view emits
 * without a browser. Typechecking still runs against the real package
 * declarations — this file only shapes runtime output.
 */

import { createElement, forwardRef, type ReactNode } from 'react'

type StubProps = Record<string, unknown> & { readonly children?: ReactNode }

/** Tag → muted inline label carrying its tone and text. */
export function Tag(props: StubProps) {
  return createElement('span', { 'data-stub': 'Tag', 'data-tone': props.tone }, props.children)
}

/** Button → real button element so aria labels and text stay assertable. */
export const Button = forwardRef<HTMLButtonElement, StubProps>(function Button(props, ref) {
  const { children, icon, variant, size, ...rest } = props
  return createElement(
    'button',
    {
      ref,
      'data-stub': 'Button',
      'data-variant': variant,
      'data-size': size,
      'aria-label': props['aria-label'],
      title: props.title,
      disabled: props.disabled === true,
      ...rest,
    },
    icon as ReactNode,
    children as ReactNode,
  )
})

/** Input → forwards value/placeholder/onChange so DOM tests can drive it. */
export function Input(props: StubProps) {
  const { value, placeholder, onChange, disabled } = props
  return createElement('input', {
    'data-stub': 'Input',
    readOnly: true,
    value: typeof value === 'string' ? value : '',
    placeholder: typeof placeholder === 'string' ? placeholder : undefined,
    disabled: disabled === true,
    onChange,
  })
}

/** StateDot → inspectable aria-hidden state mark. */
export function StateDot(props: StubProps) {
  return createElement('span', {
    'data-stub': 'StateDot',
    'data-state': props.state,
    className: props.className,
    'aria-hidden': true,
  })
}

/** TextShimmer → transparent text wrapper preserving the active flag. */
export function TextShimmer(props: StubProps) {
  return createElement(
    'span',
    { 'data-stub': 'TextShimmer', 'data-active': props.active === true, className: props.className },
    props.children,
  )
}

/** CommandText → inline command text. */
export function CommandText(props: StubProps) {
  return createElement(
    'span',
    { 'data-stub': 'CommandText', className: props.className },
    props.text as ReactNode,
  )
}

/** TerminalBlock → inspectable terminal-card model plus readable text. */
export function TerminalBlock(props: StubProps) {
  const labels = props.labels as
    | {
        commandLine?: (line: number) => string
        signal?: (signal: string) => string
        exitCode?: (exitCode: number) => string
        expandAria?: (hidden: number) => string
        expand?: (hidden: number) => string
      }
    | undefined
  return createElement(
    'div',
    {
      'data-stub': 'TerminalBlock',
      'data-command': props.command,
      'data-cwd': props.cwd,
      'data-output': props.output,
      'data-exit-code': props.exitCode,
      'data-running': props.running === true,
      'data-max-lines': props.maxLines,
      'data-run-state-dot': props.runStateDot !== false,
      'data-command-line-label': labels?.commandLine?.(1),
      'data-signal-label': labels?.signal?.('SIGTERM'),
      'data-exit-code-label': labels?.exitCode?.(1),
      'data-expand-aria-label': labels?.expandAria?.(2),
      'data-expand-label': labels?.expand?.(2),
      className: props.className,
    },
    props.command as ReactNode,
    typeof props.output === 'string' ? props.output : null,
  )
}

/** diffTotals → count +/- lines across hunks, enough for row-level totals. */
export function diffTotals(diffs: readonly { oldText: string | null; newText: string }[]) {
  let added = 0
  let removed = 0
  for (const diff of diffs) {
    const oldLines = diff.oldText === null ? 0 : diff.oldText.split('\n').length
    const newLines = diff.newText.split('\n').length
    if (newLines >= oldLines) {
      added += newLines - oldLines
    } else {
      removed += oldLines - newLines
    }
  }
  return { added, removed }
}

/** Menu → anchor plus selectable rows while open. */
export function Menu(props: StubProps) {
  const items = Array.isArray(props.items) ? props.items : []
  const rows = items.filter((entry) => typeof entry === 'object' && entry !== null && !('type' in entry))
  return createElement(
    'span',
    { 'data-stub': 'Menu', className: props.className, 'data-open': props.open === true },
    props.anchor as ReactNode,
    props.open === true
      ? rows.map((entry) => {
          const item = entry as { id: string; label?: ReactNode }
          return createElement(
            'button',
            {
              key: item.id,
              type: 'button',
              role: 'menuitem',
              'data-menu-item': item.id,
              'aria-checked': props.selectedId === item.id,
              onClick: () => {
                ;(props.onSelect as (id: string) => void)(item.id)
              },
            },
            item.label,
          )
        })
      : null,
  )
}

/** Modal → renders title + body + footer only while open, like the real one. */
export function Modal(props: StubProps) {
  if (props.open !== true) return null
  return createElement(
    'div',
    { 'data-stub': 'Modal', 'data-title': props.title },
    props.children,
    props.footer as ReactNode,
  )
}

/** MarkdownText → echoes the markdown source inside a marked block. */
export function MarkdownText(props: StubProps) {
  return createElement(
    'div',
    {
      'data-stub': 'MarkdownText',
      'data-variant': props.variant,
      'data-streaming': props.streaming === true,
    },
    props.text as ReactNode,
  )
}

/** DiffBlock → lists the diff paths it was asked to render. */
export function DiffBlock(props: StubProps) {
  const labels = props.labels as
    | {
        expandAria?: (hidden: number) => string
        expand?: (hidden: number) => string
      }
    | undefined
  const diffs = Array.isArray(props.diffs) ? props.diffs : []
  return createElement(
    'div',
    {
      'data-stub': 'DiffBlock',
      'data-expand-aria-label': labels?.expandAria?.(2),
      'data-expand-label': labels?.expand?.(2),
    },
    diffs.map((diff, index) =>
      createElement(
        'span',
        { key: index, 'data-diff-path': (diff as { path?: string }).path },
        (diff as { path?: string }).path,
      ),
    ),
  )
}

/** SettingsValueField → labelled input forwarding value/placeholder/onChange. */
export function SettingsValueField(props: StubProps) {
  const { id, label, text, placeholder, disabled, invalid, hint, invalidLabel, onEdit } = props
  const message = invalid === true ? invalidLabel : hint
  return createElement(
    'div',
    { 'data-stub': 'SettingsValueField' },
    createElement('label', { htmlFor: id as string }, label as ReactNode),
    createElement('input', {
      id: id as string,
      value: typeof text === 'string' ? text : '',
      placeholder: typeof placeholder === 'string' ? placeholder : undefined,
      disabled: disabled === true,
      'aria-invalid': invalid === true ? true : undefined,
      onChange: (event: { target: { value: string } }) => {
        ;(onEdit as (value: string) => void)(event.target.value)
      },
    }),
    typeof message === 'string' && message.length > 0 ? createElement('p', null, message) : null,
  )
}

/** SettingsSecretField → password input forwarding text/onChange. */
export function SettingsSecretField(props: StubProps) {
  const { id, label, text, disabled, hint, onEdit } = props
  return createElement(
    'div',
    { 'data-stub': 'SettingsSecretField' },
    createElement('label', { htmlFor: id as string }, label as ReactNode),
    createElement('input', {
      id: id as string,
      type: 'password',
      value: typeof text === 'string' ? text : '',
      disabled: disabled === true,
      onChange: (event: { target: { value: string } }) => {
        ;(onEdit as (value: string) => void)(event.target.value)
      },
    }),
    typeof hint === 'string' ? createElement('p', null, hint) : null,
  )
}

/** SegmentedControl → tablist of buttons forwarding onChange. */
export function SegmentedControl(props: StubProps) {
  const { id, value, options, onChange, label, disabled } = props
  const list = Array.isArray(options) ? options : []
  return createElement(
    'div',
    { role: 'tablist', 'aria-label': label as string, 'data-stub': 'SegmentedControl' },
    list.map((option: { value: string; label: string }) =>
      createElement(
        'button',
        {
          key: option.value,
          id: `${String(id)}-${option.value}`,
          type: 'button',
          role: 'tab',
          'aria-selected': option.value === value,
          disabled: disabled === true,
          onClick: () => {
            ;(onChange as (next: string) => void)(option.value)
          },
        },
        option.label,
      ),
    ),
  )
}

/** Switch → role=switch button forwarding the toggled state. */
export function Switch(props: StubProps) {
  const { checked, onChange, label, disabled } = props
  return createElement('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked === true,
    'aria-label': label as string,
    className: props.className,
    disabled: disabled === true,
    onClick: () => {
      ;(onChange as (next: boolean) => void)(checked !== true)
    },
  })
}

/** SettingsForm → the native frame's save control and status lines. */
export function SettingsForm(props: StubProps) {
  const { labels, state, onSave, children } = props
  const copy = labels as { save: string; saving: string; unavailable: string; saveFailed: string }
  const shell = state as {
    available: boolean
    dirty: boolean
    invalid: boolean
    saving: boolean
    failed: boolean
  }
  if (!shell.available) return createElement('p', { role: 'status' }, copy.unavailable)
  return createElement(
    'div',
    { 'data-stub': 'SettingsForm' },
    children as ReactNode,
    shell.failed ? createElement('p', { role: 'status' }, copy.saveFailed) : null,
    createElement(
      'button',
      {
        type: 'button',
        disabled: !shell.dirty || shell.invalid || shell.saving,
        onClick: () => {
          ;(onSave as () => void)()
        },
      },
      shell.saving ? copy.saving : copy.save,
    ),
  )
}

/** DisclosureRow → collapsedContent while closed, children while open. */
export function DisclosureRow(props: StubProps) {
  const open = props.open === true
  return createElement(
    'div',
    {
      'data-stub': 'DisclosureRow',
      'data-title': props.title,
      'data-open': open,
      'data-expandable': props.expandable === true,
    },
    props.icon as ReactNode,
    props.title as ReactNode,
    open ? props.children : (props.collapsedContent as ReactNode),
  )
}

const icon = (name: string) => {
  const Icon = (props: StubProps) =>
    createElement('svg', {
      'data-stub': 'Icon',
      'data-icon': name,
      width: props.size,
      height: props.size,
      className: props.className,
    })
  Icon.displayName = name
  return Icon
}

export const IconApiOutlineRegular = icon('api')
export const IconBrowseOutlineRegular = icon('browse')
export const IconChecklistOutlineRegular = icon('checklist')
export const IconPaperPlaneOutlineRegular = icon('paper-plane')
export const IconPlayOutlineRegular = icon('play')
export const IconSparkleRegular = icon('sparkle')
export const IconAgentsOutlineRegular = icon('agents')
export const IconBranchOutlineRegular = icon('branch')
export const IconCheckCircleFillRegular = icon('check-circle')
export const IconCheckOutlineRegular = icon('check')
export const IconChevronRightOutlineRegular = icon('chevron-right')
export const IconChevronDownOutlineRegular = icon('chevron-down')
export const IconCodeOutlineRegular = icon('code')
export const IconEditOutlineRegular = icon('edit')
export const IconEyeOutlineRegular = icon('eye')
export const IconFolderOpenOutlineRegular = icon('folder-open')
export const IconGlobeOutlineMedium = icon('globe-medium')
export const IconGlobeOutlineRegular = icon('globe')
export const IconLoadingOutlineRegular = icon('loading')
export const IconPlanOutlineRegular = icon('plan')
export const IconPlusOutlineRegular = icon('plus')
export const IconRefreshOutlineRegular = icon('refresh')
export const IconSearchOutlineRegular = icon('search')
export const IconSettingsOutlineRegular = icon('settings')
export const IconStopFillRegular = icon('stop')
export const IconThinkOutlineRegular = icon('think')
export const IconTrashOutlineRegular = icon('trash')
export const IconWarningTriangleOutlineRegular = icon('warning')
