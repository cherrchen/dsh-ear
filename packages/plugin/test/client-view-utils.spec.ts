/**
 * Unit coverage for the pure chat-view helpers in `src/client/view-utils.ts`:
 * tool input/output extraction, execute-call terminal extraction, and
 * reasoning preview selection.
 */

import { describe, expect, it } from 'vitest'
import type { ObservedToolCall } from '../src/client/wire.ts'
import {
  firstLine,
  formatToolInput,
  latestCompletedParagraphFirstLine,
  reasoningSummary,
  terminalExecutionOf,
  toolOutputText,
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

describe('formatToolInput', () => {
  it('formats a flat object one key per line in insertion order', () => {
    expect(formatToolInput({ file_path: 'src/a.ts', offset: 12, limit: 30, exact: false, extra: null })).toBe(
      'file_path: src/a.ts\noffset: 12\nlimit: 30\nexact: false\nextra: null',
    )
  })

  it('puts a multiline string on indented lines after its key', () => {
    expect(formatToolInput({ command: 'alpha\nbeta', cwd: '/work' })).toBe(
      'command:\n  alpha\n  beta\ncwd: /work',
    )
  })

  it('keeps nested objects and arrays as compact inline JSON', () => {
    expect(formatToolInput({ range: { start: 1, end: 2 }, flags: [true, null] })).toBe(
      'range: {"start":1,"end":2}\nflags: [true,null]',
    )
  })

  it('pretty-prints array input', () => {
    expect(formatToolInput(['a', { b: 2 }])).toBe('[\n  "a",\n  {\n    "b": 2\n  }\n]')
  })

  it('keeps a primitive string verbatim and JSON-formats other primitives', () => {
    expect(formatToolInput('raw text\nverbatim')).toBe('raw text\nverbatim')
    expect(formatToolInput(42)).toBe('42')
    expect(formatToolInput(false)).toBe('false')
    expect(formatToolInput(null)).toBe('null')
  })

  it('treats an empty object as absent', () => {
    expect(formatToolInput({})).toBeUndefined()
    expect(formatToolInput(undefined)).toBeUndefined()
  })
})

describe('toolOutputText', () => {
  it('concatenates text content and does not duplicate the raw fallback', () => {
    expect(
      toolOutputText(
        call({
          content: [
            { type: 'content', content: { type: 'text', text: 'one\n' } },
            { type: 'diff', path: 'src/a.ts', newText: 'x' },
            { type: 'content', content: { type: 'text', text: 'two\n' } },
          ],
          rawOutput: { output: 'raw duplicate' },
        }),
      ),
    ).toBe('one\ntwo\n')
  })

  it('uses raw output spellings only when no text content exists', () => {
    expect(toolOutputText(call({ rawOutput: 'plain' }))).toBe('plain')
    expect(toolOutputText(call({ rawOutput: { output: 'object output' } }))).toBe('object output')
    expect(toolOutputText(call({ rawOutput: { stdout: 'out', stderr: 'err' } }))).toBe('outerr')
    expect(toolOutputText(call({ rawOutput: { changed: true } }))).toBeUndefined()
  })

  it('preserves an explicitly empty text result as present output', () => {
    expect(
      toolOutputText(
        call({
          content: [{ type: 'content', content: { type: 'text', text: '' } }],
          rawOutput: 'fallback',
        }),
      ),
    ).toBe('')
  })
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
