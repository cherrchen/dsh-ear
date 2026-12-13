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

import { createElement, type ReactNode } from 'react'

type StubProps = Record<string, unknown> & { readonly children?: ReactNode }

/** Tag → muted inline label carrying its tone and text. */
export function Tag(props: StubProps) {
  return createElement('span', { 'data-stub': 'Tag', 'data-tone': props.tone }, props.children)
}

/** Button → real button element so aria labels and text stay assertable. */
export function Button(props: StubProps) {
  const { children, icon, variant, size, ...rest } = props
  return createElement(
    'button',
    {
      'data-stub': 'Button',
      'data-variant': variant,
      'data-size': size,
      'aria-label': props['aria-label'],
      title: props.title,
      disabled: props.disabled === true,
      ...rest,
    },
    icon as ReactNode,
    children,
  )
}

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
  const diffs = Array.isArray(props.diffs) ? props.diffs : []
  return createElement(
    'div',
    { 'data-stub': 'DiffBlock' },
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

/** JsonTree → echoes its label and serialized data. */
export function JsonTree(props: StubProps) {
  return createElement(
    'div',
    { 'data-stub': 'JsonTree', 'data-label': props.label },
    (() => {
      try {
        return JSON.stringify(props.data)
      } catch {
        return String(props.data)
      }
    })(),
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
export const IconBranchOutlineRegular = icon('branch')
export const IconCheckCircleFillRegular = icon('check-circle')
export const IconCheckOutlineRegular = icon('check')
export const IconCodeOutlineRegular = icon('code')
export const IconEditOutlineRegular = icon('edit')
export const IconEyeOutlineRegular = icon('eye')
export const IconFolderOpenOutlineRegular = icon('folder-open')
export const IconGlobeOutlineMedium = icon('globe-medium')
export const IconGlobeOutlineRegular = icon('globe')
export const IconLoadingOutlineRegular = icon('loading')
export const IconPlanOutlineRegular = icon('plan')
export const IconPlusOutlineRegular = icon('plus')
export const IconSearchOutlineRegular = icon('search')
export const IconSettingsOutlineRegular = icon('settings')
export const IconStopFillRegular = icon('stop')
export const IconThinkOutlineRegular = icon('think')
export const IconTrashOutlineRegular = icon('trash')
export const IconWarningTriangleOutlineRegular = icon('warning')
