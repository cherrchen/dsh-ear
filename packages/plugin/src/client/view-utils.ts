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
 * Compact input text for the native IN/OUT card. Object inputs become one
 * line per own key; multiline strings own the following indented lines,
 * while nested values stay as compact JSON. An empty object carries no
 * information and therefore formats to undefined. Array and primitive inputs
 * use their JSON form, except strings which stay verbatim.
 */
export function formatToolInput(rawInput: unknown): string | undefined {
  if (rawInput === undefined) return undefined
  if (typeof rawInput === 'string') return rawInput
  if (!isRecord(rawInput)) return JSON.stringify(rawInput, null, 2)
  const lines: string[] = []
  for (const key of Object.keys(rawInput)) {
    const value = rawInput[key]
    if (typeof value === 'string') {
      if (/\r?\n/.test(value)) {
        lines.push(`${key}:`, ...value.split(/\r?\n/).map((line) => `  ${line}`))
      } else {
        lines.push(`${key}: ${value}`)
      }
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      lines.push(`${key}: ${String(value)}`)
    } else {
      lines.push(`${key}: ${JSON.stringify(value)}`)
    }
  }
  return lines.length === 0 ? undefined : lines.join('\n')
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

/** First line of settled reasoning text. */
export function firstLine(text: string): string {
  const newline = text.indexOf('\n')
  return newline === -1 ? text : text.slice(0, newline)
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

/** Collapsed-row reasoning preview, without Markdown strong markers. */
export function reasoningSummary(text: string, streaming: boolean): string {
  return (streaming ? latestCompletedParagraphFirstLine(text) : firstLine(text)).replaceAll('**', '')
}
