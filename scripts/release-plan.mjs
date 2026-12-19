/**
 * release-plan — what a release run still owes, decided from observable facts.
 *
 * `release.yml` drives two commands here:
 *
 * - `plan` (`--mode <push|recovery> --tag <vX.Y.Z>`) probes npm and GitHub for
 *   the live facts, runs {@link planRelease}, and prints the action plan as
 *   JSON for the workflow to consume;
 * - `verify-tarball <file> <integrity>` checks a downloaded registry archive
 *   against the registry's own `dist.integrity` before it is reused.
 *
 * The decision itself is pure so `pnpm test` can pin every mode/fact
 * combination without network access. Hard rules the plan encodes: a tag push
 * may make a FIRST publish, a `workflow_dispatch` recovery NEVER does, tags
 * and releases are never moved or rewritten, and the registry artifact — not
 * a rebuilt tarball — is what an already-published version ships.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { npmOutput } from './lib/npm-cli.mjs'

const USAGE = `Usage:
  node scripts/release-plan.mjs --mode <push|recovery> --tag <vX.Y.Z>
  node scripts/release-plan.mjs verify-tarball <tarball> <integrity>

Prints the release action plan as JSON (exit 1 when the plan is not ok).`

const PACKAGE_NAME = 'dsh-ear'
const TAG_PATTERN = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/

/**
 * Decide the remaining work for one release run.
 *
 * @param {object} input
 * @param {'push'|'recovery'} input.mode - `push` = tag push (may first-publish); `recovery` = workflow_dispatch (never first-publishes)
 * @param {string} input.tag - the release tag, e.g. `v0.1.0`
 * @param {string} input.version - the package version, e.g. `0.1.0`
 * @param {boolean} input.npmVersionExists - `dsh-ear@<version>` is already on the registry
 * @param {string} [input.npmIntegrity] - the registry's `dist.integrity` for that version (`sha512-…`)
 * @param {boolean} input.githubReleaseExists - a GitHub Release already exists for the tag
 * @param {readonly string[]} [input.githubReleaseAssets] - asset names on that release
 * @returns {{ok: boolean, errors: string[], mode: string, tag: string, version: string,
 *   npm: 'publish'|'reuse'|'none', release: 'create'|'upload-asset'|'none',
 *   tarball: 'pack'|'registry'|'none', tarballName: string, integrity?: string}}
 */
export function planRelease(input) {
  const { mode, tag, version } = input
  const errors = []
  if (mode !== 'push' && mode !== 'recovery') {
    errors.push(`unknown release mode "${mode}" (expected push or recovery)`)
  }
  const tarballName = `${PACKAGE_NAME}-${version}.tgz`
  const assets = input.githubReleaseAssets ?? []

  /** @type {'publish'|'reuse'|'none'} */
  let npm
  if (input.npmVersionExists === true) {
    // The version is already published: reuse the immutable registry artifact
    // in BOTH modes — a re-run must never publish the same version twice.
    npm = 'reuse'
  } else if (mode === 'recovery') {
    // Recovery completes a partially-failed release; it never makes a first
    // publish (that is what the tag push is for).
    npm = 'none'
    errors.push(
      `recovery never makes a first publish: ${PACKAGE_NAME}@${version} is not on npm yet — rerun the failed publish job on the original tag-push workflow run instead`,
    )
  } else {
    npm = 'publish'
  }

  /** @type {'create'|'upload-asset'|'none'} */
  let release
  if (input.githubReleaseExists !== true) {
    release = 'create'
  } else if (!assets.includes(tarballName)) {
    release = 'upload-asset'
  } else {
    release = 'none'
  }

  // The tarball is needed for `npm publish` (fresh pack) and for the GitHub
  // Release asset (registry download when the version is already published).
  /** @type {'pack'|'registry'|'none'} */
  let tarball
  if (npm === 'publish') {
    tarball = 'pack'
  } else if (npm === 'reuse' && release !== 'none') {
    tarball = 'registry'
    if (typeof input.npmIntegrity !== 'string' || input.npmIntegrity === '') {
      errors.push(`npm has ${PACKAGE_NAME}@${version} but reported no dist.integrity to verify against`)
    }
  } else {
    tarball = 'none'
  }

  const plan = {
    ok: errors.length === 0,
    errors,
    mode,
    tag,
    version,
    npm,
    release,
    tarball,
    tarballName,
  }
  if (npm === 'reuse' && typeof input.npmIntegrity === 'string' && input.npmIntegrity !== '') {
    plan.integrity = input.npmIntegrity
  }
  return plan
}

/**
 * Whether `tarballPath` hashes to the SRI `integrity` string (`<algo>-<base64>`,
 * e.g. the registry's `dist.integrity`). The digest algorithm comes from the
 * integrity itself, so `sha512-…` and friends all verify the same way.
 *
 * @param {string} tarballPath
 * @param {string} integrity
 * @returns {boolean}
 */
export function verifyTarballIntegrity(tarballPath, integrity) {
  const separator = integrity.indexOf('-')
  if (separator <= 0) return false
  const algorithm = integrity.slice(0, separator)
  const expected = integrity.slice(separator + 1).trim()
  let actual
  try {
    actual = createHash(algorithm).update(readFileSync(tarballPath)).digest('base64')
  } catch {
    return false
  }
  return actual === expected
}

// ---------------------------------------------------------------------------
// Fact probes (CLI side; injectable for tests)
// ---------------------------------------------------------------------------

function ghOutput(args) {
  return execFileSync('gh', args, { encoding: 'utf8' })
}

function isHttp404(error) {
  const text = `${error?.stderr ?? ''}\n${error?.message ?? ''}`
  return /HTTP 404|404 Not Found|not found/i.test(text)
}

/**
 * The default fact probes: `npm view` for the version + `dist.integrity`,
 * `gh api` for the GitHub Release and its asset names.
 */
export const defaultReleaseProbes = {
  npmVersion(spec) {
    let raw
    try {
      raw = npmOutput(['view', spec, 'version', 'dist.integrity', '--json'])
    } catch (error) {
      if (/\bE404\b|HTTP 404|404/.test(String(error?.stderr ?? error?.message ?? ''))) {
        return { exists: false }
      }
      throw error
    }
    const parsed = JSON.parse(raw)
    const integrity = parsed['dist.integrity'] ?? parsed.dist?.integrity
    if (typeof parsed.version !== 'string') {
      throw new Error(`npm view ${spec}: unexpected output: ${raw.trim()}`)
    }
    return { exists: true, integrity: typeof integrity === 'string' ? integrity : undefined }
  },
  githubRelease(tag, repo) {
    try {
      const raw = ghOutput(['api', `repos/${repo}/releases/tags/${tag}`])
      const parsed = JSON.parse(raw)
      const assets = Array.isArray(parsed.assets) ? parsed.assets.map((asset) => asset.name) : []
      return { exists: true, assets }
    } catch (error) {
      if (isHttp404(error)) return { exists: false, assets: [] }
      throw error
    }
  },
}

/**
 * Gather every fact {@link planRelease} consumes.
 *
 * @param {object} input
 * @param {string} input.tag
 * @param {string} input.version
 * @param {string} input.repo - `owner/name`
 * @param {Partial<typeof defaultReleaseProbes>} [probes] - injectable for tests
 * @returns {Promise<{tag: string, version: string, npmVersionExists: boolean,
 *   npmIntegrity?: string, githubReleaseExists: boolean, githubReleaseAssets: string[]}>}
 *   the facts object for {@link planRelease}
 */
export async function collectReleaseFacts(input, probes = defaultReleaseProbes) {
  const spec = `${PACKAGE_NAME}@${input.version}`
  const npm = probes.npmVersion(spec)
  const release = probes.githubRelease(input.tag, input.repo)
  return {
    tag: input.tag,
    version: input.version,
    npmVersionExists: npm.exists === true,
    ...(npm.integrity !== undefined ? { npmIntegrity: npm.integrity } : {}),
    githubReleaseExists: release.exists === true,
    githubReleaseAssets: release.assets ?? [],
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parsePlanArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--mode' || arg === '--tag' || arg === '--repo') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${arg} requires a value\n\n${USAGE}`)
      }
      options[arg.slice(2)] = value
      i += 1
    } else {
      throw new Error(`Unknown argument: ${arg}\n\n${USAGE}`)
    }
  }
  if (options.mode === undefined || options.tag === undefined) throw new Error(USAGE)
  return options
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv[0] === 'verify-tarball') {
    const [file, integrity] = argv.slice(1)
    if (file === undefined || integrity === undefined) throw new Error(USAGE)
    if (!verifyTarballIntegrity(file, integrity)) {
      console.error(`[release-plan] ${file} does not match integrity ${integrity}`)
      process.exitCode = 1
      return
    }
    console.log(`[release-plan] ${file} matches ${integrity}`)
    return
  }

  const { mode, tag, repo } = parsePlanArgs(argv)
  if (!TAG_PATTERN.test(tag)) throw new Error(`tag must look like vX.Y.Z, got "${tag}"`)
  if (mode !== 'push' && mode !== 'recovery') {
    throw new Error(`--mode must be push or recovery, got "${mode}"`)
  }
  const repository = repo ?? process.env.GITHUB_REPOSITORY
  if (repository === undefined || repository === '') {
    throw new Error('no --repo given and GITHUB_REPOSITORY is not set')
  }
  const version = tag.slice(1)
  const facts = await collectReleaseFacts({ tag, version, repo: repository })
  const plan = planRelease({ mode, ...facts })
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
  if (!plan.ok) {
    for (const error of plan.errors) console.error(`[release-plan] ${error}`)
    process.exitCode = 1
  }
}

try {
  await main()
} catch (error) {
  console.error(String(error instanceof Error ? error.message : error))
  process.exitCode = 1
}
