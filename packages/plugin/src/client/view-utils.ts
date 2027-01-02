/**
 * Pure presentation helpers for external-agent chat nodes — no React, no
 * cordis, no DOM. `views.tsx` owns the components that consume them.
 *
 * @module dsh-ear/client/view-utils
 */

import type { ObservedToolCall } from './wire.ts'
import { asNumber, asString, isRecord } from './wire.ts'

/** Terminal-shaped facts extracted from one harness-reported execute call. */
export interface TerminalExecution {
  readonly command: string
  readonly cwd?: string
  readonly output?: string
  readonly exitCode?: number
}

function commandText(value: unknown): string | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
    const joined = value.join(' ')
    return joined === '' ? undefined : joined
  }
  return undefined
}

function contentOutput(call: ObservedToolCall): string | undefined {
  const chunks: string[] = []
  let seen = false
  for (const item of call.content) {
    if (item.type === 'content' && item.content.type === 'text') {
      seen = true
      chunks.push(item.content.text)
    }
  }
  return seen ? chunks.join('') : undefined
}

function rawOutputText(rawOutput: unknown): string | undefined {
  if (typeof rawOutput === 'string') return rawOutput
  if (!isRecord(rawOutput)) return undefined
  const output = asString(rawOutput['output'])
  if (output !== undefined) return output
  const stdout = asString(rawOutput['stdout'])
  const stderr = asString(rawOutput['stderr'])
  if (stdout === undefined && stderr === undefined) return undefined
  return `${stdout ?? ''}${stderr ?? ''}`
}

/**
 * User-readable output text reported for one tool call. Text content items
 * are the authoritative rendering when present (and concatenate in order);
 * the raw-output spellings are only the fallback.
 */
export function toolOutputText(call: ObservedToolCall): string | undefined {
  return contentOutput(call) ?? rawOutputText(call.rawOutput)
}

/**
 * Native IN-card input text: pretty JSON for structured input; a string input
 * is re-printed as pretty JSON when it parses as JSON, verbatim otherwise. An
 * empty object carries no information and therefore formats to undefined.
 */
export function formatToolInput(rawInput: unknown): string | undefined {
  if (rawInput === undefined) return undefined
  if (typeof rawInput === 'string') {
    try {
      return JSON.stringify(JSON.parse(rawInput), null, 2)
    } catch {
      return rawInput === '' ? undefined : rawInput
    }
  }
  if (isRecord(rawInput) && Object.keys(rawInput).length === 0) return undefined
  return JSON.stringify(rawInput, null, 2)
}

/**
 * Extract the terminal card model from an execute-shaped tool call. ACP does
 * not standardize execute payloads, so this reads only the interoperable
 * spellings harnesses already use (`command`/`cmd`, `cwd`/`workdir`, text
 * output, `output`/`stdout`/`stderr`, `exit_code`/`exitCode`) and returns
 * undefined when no command is honestly recoverable.
 */
export function terminalExecutionOf(call: ObservedToolCall): TerminalExecution | undefined {
  if (!isRecord(call.rawInput)) return undefined
  const command = commandText(call.rawInput['command'] ?? call.rawInput['cmd'])
  if (command === undefined) return undefined
  const cwd = asString(call.rawInput['cwd']) ?? asString(call.rawInput['workdir'])
  const output = toolOutputText(call)
  const exitCode = isRecord(call.rawOutput)
    ? (asNumber(call.rawOutput['exit_code']) ?? asNumber(call.rawOutput['exitCode']))
    : undefined
  return {
    command,
    ...(cwd === undefined ? {} : { cwd }),
    ...(output === undefined ? {} : { output }),
    ...(exitCode === undefined ? {} : { exitCode }),
  }
}

/**
 * First line of the latest completed paragraph in streaming reasoning — the
 * same preview cadence as the native reasoning row.
 */
export function latestCompletedParagraphFirstLine(text: string): string {
  let summary = ''
  let paragraphStart = 0
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g
  while (true) {
    const nextParagraph = separator.exec(text)
    const paragraphEnd =
      nextParagraph === null ? text.length : nextParagraph.index + nextParagraph[0].indexOf('\n')
    const newline = text.indexOf('\n', paragraphStart)
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim()
      if (candidate !== '') summary = candidate
    }
    if (nextParagraph === null) return summary
    paragraphStart = nextParagraph.index + nextParagraph[0].length
  }
}

/**
 * Display text preparation for harness-reported reasoning: strip a leading
 * `<signature>` block exactly like the native reasoning row.
 */
export function reasoningText(text: string): string {
  if (text[0] !== '<') return text
  const opening = '<signature>'
  if (opening.startsWith(text)) return ''
  if (!text.startsWith(opening)) return text
  const closing = '</signature>'
  const end = text.indexOf(closing, opening.length)
  if (end === -1) return ''
  let start = end + closing.length
  while (start < text.length) {
    if (text[start] === '\n') start++
    else if (text[start] === '\r' && text[start + 1] === '\n') start += 2
    else break
  }
  return text.slice(start)
}

/** First line of one text block. */
export function firstLineOf(text: string): string {
  const trimmed = text.trimStart()
  const newline = trimmed.indexOf('\n')
  return newline === -1 ? trimmed : trimmed.slice(0, newline)
}

/** Path relative to the session cwd when it sits inside it, verbatim otherwise. */
export function relativePath(path: string, cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return path
  const base = cwd.endsWith('/') ? cwd : `${cwd}/`
  return path.startsWith(base) ? path.slice(base.length) : path
}

function samePathBoundary(longer: string, shorter: string): boolean {
  return (
    longer.endsWith(shorter) &&
    (longer.length === shorter.length || longer[longer.length - shorter.length - 1] === '/')
  )
}

function normalizePathToken(value: string): string {
  return value.replace(/^[.][/\\]/, '').replace(/[/\\]+$/, '')
}

/** Whether the harness title — verb and quotes stripped — names exactly this path. */
export function titleIsJustPath(title: string, path: string): boolean {
  const stripped = title
    .trim()
    .replace(/^(?:read|edit|write|create|update|delete|move)(?:\s+file)?\s+/i, '')
    .replace(/^[`'"“”‘’]+|[`'"“”‘’]+$/g, '')
    .trim()
  if (stripped === '') return false
  const candidate = normalizePathToken(stripped)
  const target = normalizePathToken(path)
  if (candidate === target) return true
  const [longer, shorter] = candidate.length > target.length ? [candidate, target] : [target, candidate]
  return samePathBoundary(longer, shorter)
}

function pushPath(paths: string[], value: unknown): void {
  if (typeof value !== 'string' || value === '') return
  if (!paths.includes(value)) paths.push(value)
}

/**
 * The single path a file tool call names, deduplicated across locations,
 * diff content entries, and the raw input's `path`/`file_path`. Returns
 * undefined when the call names zero or several distinct paths.
 */
export function singleCallPath(call: ObservedToolCall): string | undefined {
  const paths: string[] = []
  for (const location of call.locations) pushPath(paths, location.path)
  for (const item of call.content) {
    if (item.type === 'diff') pushPath(paths, item.path)
  }
  if (isRecord(call.rawInput)) {
    pushPath(paths, asString(call.rawInput['path']) ?? asString(call.rawInput['file_path']))
  }
  return paths.length === 1 ? paths[0] : undefined
}

/** Structured summary facts of one tool call for the native one-line row. */
export interface ToolSummaryFacts {
  readonly text: string
  /** The single named path when the row summary is exactly that path. */
  readonly filePath?: string
  readonly fileLine?: number
  /** Safe http(s) target the summary links to. */
  readonly href?: string
}

function firstStringArgument(rawInput: unknown): string | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of Object.keys(rawInput)) {
    const value = rawInput[key]
    if (typeof value === 'string' && value.trim() !== '') return firstLineOf(value)
  }
  return undefined
}

function inputText(rawInput: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of keys) {
    const value = asString(rawInput[key])
    if (value !== undefined && value.trim() !== '') return firstLineOf(value)
  }
  return undefined
}

const FILE_KINDS = new Set(['read', 'edit', 'delete', 'move'])

/**
 * Summary of one tool call in the native row language. The harness title is
 * information in its own right: kinds without a dedicated summary shape fall
 * back to it verbatim, and generic calls prefix it to the argument base.
 */
export function toolSummaryOf(call: ObservedToolCall, cwd: string | undefined): ToolSummaryFacts {
  const input = call.rawInput
  if (call.kind === 'execute') {
    const description = inputText(input, ['description'])
    if (description !== undefined) return { text: description }
    const command = terminalExecutionOf(call)
    if (command !== undefined) return { text: firstLineOf(command.command) }
    return { text: call.title }
  }
  if (FILE_KINDS.has(call.kind)) {
    const path = singleCallPath(call)
    if (path !== undefined && titleIsJustPath(call.title, path)) {
      const line = call.locations.find((location) => location.path === path)?.line
      return {
        text: relativePath(path, cwd),
        filePath: path,
        ...(line === undefined ? {} : { fileLine: line }),
      }
    }
    return { text: call.title }
  }
  if (call.kind === 'search') {
    const query = inputText(input, ['query', 'pattern', 'url'])
    return { text: query ?? call.title }
  }
  if (call.kind === 'fetch') {
    const url = inputText(input, ['url'])
    if (url !== undefined) {
      return /^https?:\/\//i.test(url) ? { text: url, href: url } : { text: url }
    }
    return { text: call.title }
  }
  const base = inputText(input, ['description']) ?? firstStringArgument(input)
  if (base === undefined || base === call.title) return { text: call.title }
  return call.title === '' ? { text: base } : { text: `${call.title} · ${base}` }
}
