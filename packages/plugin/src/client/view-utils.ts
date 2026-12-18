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
  const output = contentOutput(call) ?? rawOutputText(call.rawOutput)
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
