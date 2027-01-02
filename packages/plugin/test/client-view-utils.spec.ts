/**
 * Unit coverage for the pure chat-view helpers in `src/client/view-utils.ts`:
 * tool input/output extraction, execute-call terminal extraction, and
 * reasoning preview selection.
 */

import { describe, expect, it } from 'vitest'
import type { ObservedToolCall } from '../src/client/wire.ts'
import {
  firstLineOf,
  formatToolInput,
  latestCompletedParagraphFirstLine,
  reasoningText,
  relativePath,
  singleCallPath,
  terminalExecutionOf,
  titleIsJustPath,
  toolOutputText,
  toolSummaryOf,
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
  it('renders objects as native pretty JSON', () => {
    expect(formatToolInput({ file_path: 'src/a.ts', offset: 12 })).toBe(
      '{\n  "file_path": "src/a.ts",\n  "offset": 12\n}',
    )
  })

  it('re-prints a string input as pretty JSON when it parses, verbatim otherwise', () => {
    expect(formatToolInput('{"a":1}')).toBe('{\n  "a": 1\n}')
    expect(formatToolInput('raw text\nverbatim')).toBe('raw text\nverbatim')
  })

  it('JSON-formats other primitives', () => {
    expect(formatToolInput(42)).toBe('42')
    expect(formatToolInput(false)).toBe('false')
    expect(formatToolInput(null)).toBe('null')
  })

  it('treats an empty object or string as absent', () => {
    expect(formatToolInput({})).toBeUndefined()
    expect(formatToolInput('')).toBeUndefined()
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
    expect(firstLineOf('**first**\nsecond')).toBe('**first**')
  })

  it('uses the latest completed paragraph first line while streaming', () => {
    const text = 'alpha one\nalpha rest\n\nbeta one\nbeta rest still streaming'
    expect(latestCompletedParagraphFirstLine(text)).toBe('beta one')
    expect(latestCompletedParagraphFirstLine(text).replaceAll('**', '')).toBe('beta one')
  })

  it('returns an empty preview before the first streaming line completes', () => {
    expect(latestCompletedParagraphFirstLine('still streaming')).toBe('')
  })
})

describe('reasoningText', () => {
  it('strips a leading signature block like the native row', () => {
    expect(reasoningText('<signature>abc</signature>\n\nvisible')).toBe('visible')
    expect(reasoningText('plain')).toBe('plain')
    expect(reasoningText('<signature>unclosed')).toBe('')
  })
})

describe('firstLineOf', () => {
  it('returns the first line after leading whitespace', () => {
    expect(firstLineOf('  alpha\nbeta')).toBe('alpha')
    expect(firstLineOf('single')).toBe('single')
  })
})

describe('relativePath', () => {
  it('relativizes paths inside the cwd and keeps outside paths verbatim', () => {
    expect(relativePath('/work/repo/src/a.ts', '/work/repo')).toBe('src/a.ts')
    expect(relativePath('/other/a.ts', '/work/repo')).toBe('/other/a.ts')
    expect(relativePath('src/a.ts', undefined)).toBe('src/a.ts')
  })
})

describe('titleIsJustPath', () => {
  it('accepts verb-prefixed, quoted, and suffix-equal titles', () => {
    expect(titleIsJustPath('Read src/a.ts', 'src/a.ts')).toBe(true)
    expect(titleIsJustPath('read file `src/a.ts`', 'src/a.ts')).toBe(true)
    expect(titleIsJustPath('Edit /work/repo/src/a.ts', 'src/a.ts')).toBe(true)
    expect(titleIsJustPath('src/a.ts', '/work/repo/src/a.ts')).toBe(true)
  })

  it('rejects titles carrying extra information', () => {
    expect(titleIsJustPath('Edit src/a.ts heavily', 'src/a.ts')).toBe(false)
    expect(titleIsJustPath('src/a.ts.bak', 'src/a.ts')).toBe(false)
    expect(titleIsJustPath('', 'src/a.ts')).toBe(false)
  })
})

describe('singleCallPath', () => {
  it('dedupes locations, diffs, and raw input paths to one path', () => {
    const edit = call({
      kind: 'edit',
      locations: [{ path: 'src/a.ts' }],
      content: [{ type: 'diff', path: 'src/a.ts', newText: 'x' }],
      rawInput: { file_path: 'src/a.ts' },
    })
    expect(singleCallPath(edit)).toBe('src/a.ts')
  })

  it('returns undefined for zero or several distinct paths', () => {
    expect(singleCallPath(call({ kind: 'edit' }))).toBeUndefined()
    const multi = call({
      kind: 'edit',
      locations: [{ path: 'src/a.ts' }],
      rawInput: { file_path: 'src/b.ts' },
    })
    expect(singleCallPath(multi)).toBeUndefined()
  })
})

describe('toolSummaryOf', () => {
  it('execute: description else first command line', () => {
    expect(
      toolSummaryOf(call({ rawInput: { command: 'ls -la\nextra', description: 'List files' } }), undefined)
        .text,
    ).toBe('List files')
    expect(toolSummaryOf(call({ rawInput: { command: 'ls -la\nextra' } }), undefined).text).toBe('ls -la')
    expect(toolSummaryOf(call({ title: 'Bash' }), undefined).text).toBe('Bash')
  })

  it('file kinds: the relative path when the title names exactly that path', () => {
    const edit = call({
      kind: 'edit',
      title: 'Edit src/a.ts',
      locations: [{ path: '/work/repo/src/a.ts', line: 12 }],
      content: [{ type: 'diff', path: '/work/repo/src/a.ts', newText: 'x' }],
    })
    const facts = toolSummaryOf(edit, '/work/repo')
    expect(facts.text).toBe('src/a.ts')
    expect(facts.filePath).toBe('/work/repo/src/a.ts')
    expect(facts.fileLine).toBe(12)
  })

  it('file kinds: keeps the full harness title when it carries more than the path', () => {
    const edit = call({ kind: 'edit', title: 'Edit config files', locations: [{ path: 'src/a.ts' }] })
    expect(toolSummaryOf(edit, undefined).text).toBe('Edit config files')
    expect(toolSummaryOf(edit, undefined).filePath).toBeUndefined()
  })

  it('search and fetch pick their argument, fetch linking only http(s)', () => {
    expect(toolSummaryOf(call({ kind: 'search', rawInput: { query: 'needle' } }), undefined).text).toBe(
      'needle',
    )
    const fetch = toolSummaryOf(call({ kind: 'fetch', rawInput: { url: 'https://x.dev' } }), undefined)
    expect(fetch.href).toBe('https://x.dev')
    expect(
      toolSummaryOf(call({ kind: 'fetch', rawInput: { url: 'file:///etc' } }), undefined).href,
    ).toBeUndefined()
  })

  it('other kinds join the title with the argument base, never losing information', () => {
    const facts = toolSummaryOf(
      call({ kind: 'other', title: 'MCP everything', rawInput: { description: 'searching' } }),
      undefined,
    )
    expect(facts.text).toBe('MCP everything · searching')
    expect(toolSummaryOf(call({ kind: 'other', title: 'MCP everything' }), undefined).text).toBe(
      'MCP everything',
    )
  })
})
