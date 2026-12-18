/**
 * Unit coverage for the pure chat-view helpers in `src/client/view-utils.ts`:
 * execute-call terminal extraction and reasoning preview selection.
 */

import { describe, expect, it } from 'vitest'
import type { ObservedToolCall } from '../src/client/wire.ts'
import {
  firstLine,
  latestCompletedParagraphFirstLine,
  reasoningSummary,
  terminalExecutionOf,
} from '../src/client/view-utils.ts'

const call = (over: Partial<ObservedToolCall> = {}): ObservedToolCall => ({
  id: 'call-1' as ObservedToolCall['id'],
  title: 'Run tests',
  kind: 'execute',
  status: 'completed',
  origin: 'harness-native',
  content: [],
  locations: [],
  ...over,
})

describe('terminalExecutionOf', () => {
  it('extracts command, cwd, concatenated text output, and snake-case exit code', () => {
    const extracted = terminalExecutionOf(
      call({
        rawInput: { command: 'pnpm test\n--reporter=dot', cwd: '/work/repo' },
        content: [
          { type: 'content', content: { type: 'text', text: 'one\n' } },
          { type: 'terminal', terminalId: 'term-1' },
          { type: 'content', content: { type: 'text', text: 'two\n' } },
        ],
        rawOutput: { exit_code: 2 },
      }),
    )
    expect(extracted).toEqual({
      command: 'pnpm test\n--reporter=dot',
      cwd: '/work/repo',
      output: 'one\ntwo\n',
      exitCode: 2,
    })
  })

  it('joins string-array commands and accepts cmd/workdir/camelCase spellings', () => {
    expect(
      terminalExecutionOf(
        call({
          rawInput: { cmd: ['pnpm', 'test', 'unit'], workdir: '/work' },
          rawOutput: { output: 'ok\n', exitCode: 0 },
        }),
      ),
    ).toEqual({ command: 'pnpm test unit', cwd: '/work', output: 'ok\n', exitCode: 0 })
  })

  it('uses rawOutput string or stdout plus stderr only when no text content exists', () => {
    expect(terminalExecutionOf(call({ rawInput: { command: 'x' }, rawOutput: 'plain' }))?.output).toBe(
      'plain',
    )
    expect(
      terminalExecutionOf(call({ rawInput: { command: 'x' }, rawOutput: { stdout: 'out', stderr: 'err' } }))
        ?.output,
    ).toBe('outerr')
    expect(
      terminalExecutionOf(
        call({
          rawInput: { command: 'x' },
          content: [{ type: 'content', content: { type: 'text', text: '' } }],
          rawOutput: 'fallback',
        }),
      )?.output,
    ).toBe('')
  })

  it('returns undefined without an object rawInput or usable command', () => {
    expect(terminalExecutionOf(call())).toBeUndefined()
    expect(terminalExecutionOf(call({ rawInput: 'ls' }))).toBeUndefined()
    expect(terminalExecutionOf(call({ rawInput: { command: '' } }))).toBeUndefined()
    expect(terminalExecutionOf(call({ rawInput: { command: ['a', 1] } }))).toBeUndefined()
  })
})

describe('reasoning summaries', () => {
  it('uses the first line for settled text and strips strong markers', () => {
    expect(firstLine('**first**\nsecond')).toBe('**first**')
    expect(reasoningSummary('**first**\nsecond', false)).toBe('first')
  })

  it('uses the latest completed paragraph first line while streaming', () => {
    const text = 'alpha one\nalpha rest\n\nbeta one\nbeta rest still streaming'
    expect(latestCompletedParagraphFirstLine(text)).toBe('beta one')
    expect(reasoningSummary(`**${text}**`, true)).toBe('beta one')
  })

  it('returns an empty preview before the first streaming line completes', () => {
    expect(latestCompletedParagraphFirstLine('still streaming')).toBe('')
  })
})
