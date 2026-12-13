/**
 * Unit tests for the known-harness PATH detection used by the runtime registry
 * (Phase B). Detection never executes a candidate: these tests prove only the
 * file lookup, the registration flag, and the ordering the GUI relies on.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { detectKnownHarnesses, resolveExecutable } from '../../src/native/harness-detection.ts'
import type { KnownHarnessDefinition } from '../../src/native/harness-detection.ts'

const dirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Create a scratch directory with one file; POSIX tests need it executable. */
function scratch(file: string, executable = true): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ear-detect-'))
  dirs.push(dir)
  const path = join(dir, file)
  writeFileSync(path, '#!/bin/sh\n')
  chmodSync(path, executable ? 0o755 : 0o644)
  return path
}

function catalog(id: string, command: string): KnownHarnessDefinition {
  return { id, displayName: id, command, args: ['acp'] }
}

describe('resolveExecutable', () => {
  it('finds a bare command on the injected PATH in lookup order', () => {
    const empty = mkdtempSync(join(tmpdir(), 'dsh-ear-detect-empty-'))
    dirs.push(empty)
    const hit = scratch('devin')
    const directory = join(hit, '..')
    expect(resolveExecutable('devin', { PATH: [empty, directory].join(delimiter) })).toBe(hit)
  })

  it('returns undefined for a missing command, an empty command, and a missing path', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-ear-detect-miss-'))
    dirs.push(directory)
    expect(resolveExecutable('devin', { PATH: directory })).toBeUndefined()
    expect(resolveExecutable('', { PATH: directory })).toBeUndefined()
    expect(resolveExecutable(join(directory, 'missing'), {})).toBeUndefined()
  })

  it('reads PATH case variants Windows and callers may use', () => {
    const path = scratch('variant')
    const directory = join(path, '..')
    expect(resolveExecutable('variant', { Path: directory })).toBe(path)
    expect(resolveExecutable('variant', { path: directory })).toBe(path)
  })

  it('accepts an absolute command with a path separator', () => {
    const path = scratch('agy')
    expect(resolveExecutable(path, {})).toBe(path)
  })

  it.skipIf(process.platform === 'win32')('skips a non-executable file on POSIX', () => {
    const path = scratch('opencode', false)
    expect(resolveExecutable(path, {})).toBeUndefined()
  })

  it('resolves Windows commands through PATHEXT', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-ear-detect-win-'))
    dirs.push(directory)
    const path = join(directory, 'codex.cmd')
    writeFileSync(path, '@echo off\n')
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    expect(resolveExecutable('codex', { PATH: directory })).toBe(path)
    expect(resolveExecutable('missing', { PATH: directory })).toBeUndefined()
  })
})

describe('detectKnownHarnesses', () => {
  it('reports found catalog entries, unregistered first, with their absolute path', () => {
    const devin = scratch('devin')
    const found = detectKnownHarnesses(
      [catalog('devin', 'devin'), catalog('absent', 'absent'), catalog('local', devin)],
      (id) => id === 'devin',
      { PATH: join(devin, '..') },
    )
    expect(found.map((entry) => entry.id)).toEqual(['local', 'devin'])
    expect(found[0]).toMatchObject({ path: devin, registered: false })
    expect(found[1]).toMatchObject({ path: devin, registered: true })
  })

  it('returns nothing when the catalog is empty or nothing is installed', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-ear-detect-none-'))
    dirs.push(directory)
    expect(detectKnownHarnesses([], () => false, { PATH: directory })).toEqual([])
    expect(detectKnownHarnesses([catalog('devin', 'devin')], () => false, { PATH: directory })).toEqual([])
  })
})
