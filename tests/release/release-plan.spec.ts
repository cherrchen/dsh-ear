/**
 * Unit tests for `scripts/release-plan.mjs`: the release action plan for every
 * mode/fact combination (push vs recovery, npm present/missing, GitHub
 * release missing/partial/complete) and the registry-integrity check that
 * guards tarball reuse. No network — facts are injected.
 */

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectReleaseFacts, planRelease, verifyTarballIntegrity } from '../../scripts/release-plan.mjs'

const TAG = 'v1.2.3'
const VERSION = '1.2.3'
const INTEGRITY = 'sha512-c29tZSBkaWdlc3Q='

function input(patch: Record<string, unknown> = {}) {
  return {
    mode: 'push' as const,
    tag: TAG,
    version: VERSION,
    npmVersionExists: false,
    githubReleaseExists: false,
    githubReleaseAssets: [] as string[],
    ...patch,
  }
}

describe('planRelease', () => {
  it('publishes and creates the release on a clean tag push', () => {
    const plan = planRelease(input())
    expect(plan.ok).toBe(true)
    expect(plan.npm).toBe('publish')
    expect(plan.release).toBe('create')
    expect(plan.tarball).toBe('pack')
    expect(plan.tarballName).toBe('dsh-ear-1.2.3.tgz')
  })

  it('reuses the registry tarball when a push re-runs after npm publish', () => {
    const plan = planRelease(input({ npmVersionExists: true, npmIntegrity: INTEGRITY }))
    expect(plan.ok).toBe(true)
    expect(plan.npm).toBe('reuse')
    expect(plan.release).toBe('create')
    expect(plan.tarball).toBe('registry')
    expect(plan.integrity).toBe(INTEGRITY)
  })

  it('uploads only the missing asset when the release exists without the tarball', () => {
    const plan = planRelease(
      input({
        npmVersionExists: true,
        npmIntegrity: INTEGRITY,
        githubReleaseExists: true,
        githubReleaseAssets: ['release-notes.md'],
      }),
    )
    expect(plan.release).toBe('upload-asset')
    expect(plan.tarball).toBe('registry')
  })

  it('is a complete noop when npm and the release are both done', () => {
    const plan = planRelease(
      input({
        npmVersionExists: true,
        npmIntegrity: INTEGRITY,
        githubReleaseExists: true,
        githubReleaseAssets: ['dsh-ear-1.2.3.tgz'],
      }),
    )
    expect(plan.ok).toBe(true)
    expect(plan.npm).toBe('reuse')
    expect(plan.release).toBe('none')
    expect(plan.tarball).toBe('none')
  })

  it('still packs when npm lacks the version but the release somehow exists', () => {
    const plan = planRelease(input({ githubReleaseExists: true, githubReleaseAssets: ['other.txt'] }))
    expect(plan.npm).toBe('publish')
    expect(plan.release).toBe('upload-asset')
    expect(plan.tarball).toBe('pack')
  })

  it('recovers a published version: reuse registry tarball, create the release', () => {
    const plan = planRelease(input({ mode: 'recovery', npmVersionExists: true, npmIntegrity: INTEGRITY }))
    expect(plan.ok).toBe(true)
    expect(plan.npm).toBe('reuse')
    expect(plan.release).toBe('create')
    expect(plan.tarball).toBe('registry')
  })

  it('recovers by uploading the missing asset only', () => {
    const plan = planRelease(
      input({
        mode: 'recovery',
        npmVersionExists: true,
        npmIntegrity: INTEGRITY,
        githubReleaseExists: true,
        githubReleaseAssets: [],
      }),
    )
    expect(plan.npm).toBe('reuse')
    expect(plan.release).toBe('upload-asset')
    expect(plan.tarball).toBe('registry')
  })

  it('fails recovery when npm does not have the version — never a first publish', () => {
    const plan = planRelease(input({ mode: 'recovery' }))
    expect(plan.ok).toBe(false)
    expect(plan.npm).toBe('none')
    expect(plan.errors.join('\n')).toContain('first publish')
  })

  it('fails recovery without npm even when the GitHub release is also missing', () => {
    const plan = planRelease(input({ mode: 'recovery', githubReleaseExists: false }))
    expect(plan.ok).toBe(false)
    expect(plan.release).toBe('create')
  })

  it('requires dist.integrity before reusing a registry tarball', () => {
    const plan = planRelease(input({ npmVersionExists: true }))
    expect(plan.ok).toBe(false)
    expect(plan.errors.join('\n')).toContain('dist.integrity')
  })

  it('does not need integrity when nothing is left to do', () => {
    const plan = planRelease(
      input({
        npmVersionExists: true,
        githubReleaseExists: true,
        githubReleaseAssets: ['dsh-ear-1.2.3.tgz'],
      }),
    )
    expect(plan.ok).toBe(true)
    expect(plan.tarball).toBe('none')
  })

  it('rejects an unknown mode', () => {
    const plan = planRelease(input({ mode: 'sideways' }))
    expect(plan.ok).toBe(false)
    expect(plan.errors.join('\n')).toContain('unknown release mode')
  })

  it('names prerelease tarballs after the full version', () => {
    const plan = planRelease(input({ tag: 'v1.2.3-rc.1', version: '1.2.3-rc.1' }))
    expect(plan.tarballName).toBe('dsh-ear-1.2.3-rc.1.tgz')
  })
})

describe('verifyTarballIntegrity', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function tarball(content: string): { path: string; integrity: string } {
    const dir = mkdtempSync(join(tmpdir(), 'release-plan-'))
    dirs.push(dir)
    const path = join(dir, 'dsh-ear-1.2.3.tgz')
    writeFileSync(path, content)
    const digest = createHash('sha512').update(content).digest('base64')
    return { path, integrity: `sha512-${digest}` }
  }

  it('accepts a tarball matching the registry sha512 integrity', () => {
    const { path, integrity } = tarball('packed-bytes')
    expect(verifyTarballIntegrity(path, integrity)).toBe(true)
  })

  it('rejects a tampered tarball', () => {
    const { path, integrity } = tarball('packed-bytes')
    writeFileSync(path, 'tampered')
    expect(verifyTarballIntegrity(path, integrity)).toBe(false)
  })

  it('rejects a mismatched digest and malformed integrity', () => {
    const { path } = tarball('packed-bytes')
    const wrong = `sha512-${createHash('sha512').update('other-bytes').digest('base64')}`
    expect(verifyTarballIntegrity(path, wrong)).toBe(false)
    expect(verifyTarballIntegrity(path, 'not-an-integrity')).toBe(false)
    expect(verifyTarballIntegrity(path, '')).toBe(false)
  })

  it('verifies other hash algorithms the registry could report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-plan-'))
    dirs.push(dir)
    const path = join(dir, 'x.tgz')
    writeFileSync(path, 'bytes')
    const sha256 = `sha256-${createHash('sha256').update('bytes').digest('base64')}`
    expect(verifyTarballIntegrity(path, sha256)).toBe(true)
  })

  it('returns false for a missing file or unknown algorithm', () => {
    expect(verifyTarballIntegrity('/nonexistent/x.tgz', 'sha512-AAAA')).toBe(false)
    const { path } = tarball('x')
    expect(verifyTarballIntegrity(path, 'md4-AAAA')).toBe(false)
  })
})

describe('collectReleaseFacts', () => {
  const probes = (overrides: Record<string, unknown> = {}) => ({
    npmVersion: () => ({ exists: false }),
    githubRelease: () => ({ exists: false, assets: [] }),
    ...overrides,
  })

  it('maps npm presence and integrity into the facts', async () => {
    const facts = await collectReleaseFacts(
      { tag: TAG, version: VERSION, repo: 'o/r' },
      probes({
        npmVersion: (spec: string) => {
          expect(spec).toBe('dsh-ear@1.2.3')
          return { exists: true, integrity: INTEGRITY }
        },
      }),
    )
    expect(facts.npmVersionExists).toBe(true)
    expect(facts.npmIntegrity).toBe(INTEGRITY)
    expect(facts.githubReleaseExists).toBe(false)
    expect(facts.githubReleaseAssets).toEqual([])
  })

  it('maps release assets and tolerates a missing integrity', async () => {
    const facts = await collectReleaseFacts(
      { tag: TAG, version: VERSION, repo: 'o/r' },
      probes({
        npmVersion: () => ({ exists: true }),
        githubRelease: () => ({ exists: true, assets: ['a.tgz', 'notes.md'] }),
      }),
    )
    expect(facts.npmIntegrity).toBeUndefined()
    expect(facts.githubReleaseExists).toBe(true)
    expect(facts.githubReleaseAssets).toEqual(['a.tgz', 'notes.md'])
  })
})
