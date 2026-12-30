/**
 * The DSH compatibility contract.
 *
 * Three properties are pinned here, because each of them is a way the contract
 * could quietly stop being a contract:
 *
 * 1. the allowlist is a list of EXACT versions, and the release this suite runs
 *    against is on it — a suite passing against an unverified release is the
 *    exact failure this whole mechanism exists to prevent;
 * 2. `package.json`'s `peerDependencies` say the same thing as the allowlist —
 *    npm metadata that over-promises is what started this work;
 * 3. incomplete, mixed and unsupported installations are each refused, loudly,
 *    with the offending versions named.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  apply as compatApply,
  assertSupportedInstallation,
  DshCompatUnsupportedError,
  ExternalAgentRuntimeCompatService,
} from '../src/compat.ts'
import {
  classifyInstallation,
  compatEnforcement,
  COMPAT_ENFORCEMENT_ENV,
  CORE_PACKAGES,
  HOST_SERVICE_PACKAGES,
  OPTIONAL_CORE_PACKAGES,
  readInstalledVersion,
  REQUIRED_CORE_PACKAGES,
  RUNTIME_OPTIONAL_PACKAGES,
  SUPPORTED_DSH_RELEASES,
  type VersionReader,
} from '../src/compat/dsh-version.ts'
import { PACKAGE_ROOT } from './support/package-root.ts'

/** A reader that reports one version for everything, then applies overrides. */
function reader(base: string | undefined, overrides: Record<string, string | undefined> = {}): VersionReader {
  return (name) => (name in overrides ? overrides[name] : base)
}

const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
}

describe('the supported release list', () => {
  it('is a non-empty list of exact versions, not ranges', () => {
    expect(SUPPORTED_DSH_RELEASES.length).toBeGreaterThan(0)
    for (const release of SUPPORTED_DSH_RELEASES) {
      expect(release, `${release} must be an exact version`).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/)
    }
  })

  it('has no duplicate entries', () => {
    expect([...new Set(SUPPORTED_DSH_RELEASES)]).toEqual([...SUPPORTED_DSH_RELEASES])
  })

  it('inspects every package this plugin couples to, required before optional', () => {
    expect(CORE_PACKAGES).toEqual([...REQUIRED_CORE_PACKAGES, ...OPTIONAL_CORE_PACKAGES])
    expect(new Set(CORE_PACKAGES).size).toBe(CORE_PACKAGES.length)
  })

  it('partitions the optional packages by who would load the resolved copy', () => {
    // Every optional package is either loaded by this plugin at run time (its
    // resolved copy testifies wherever it lives) or consumed only as a mounted
    // host service (only a copy outside this package's own root testifies).
    const partitioned = [...RUNTIME_OPTIONAL_PACKAGES, ...HOST_SERVICE_PACKAGES]
    expect([...partitioned].sort()).toEqual([...OPTIONAL_CORE_PACKAGES].sort())
    expect(new Set(partitioned).size).toBe(partitioned.length)
  })
})

/**
 * Whether this run is an upgrade probe.
 *
 * The two lanes ask different questions of the installed release, so exactly one
 * of the two cases below applies:
 *
 * - the normal lane asserts the installation IS supported, which is what makes
 *   the rest of the suite valid evidence for the allowlist;
 * - the upgrade lane runs against a candidate that is deliberately not on the
 *   allowlist yet, so it asserts only that warn mode let it through — and that
 *   even warn mode still refuses a tree that mixes releases.
 */
const upgradeLane = compatEnforcement() === 'warn'

describe('the release this suite runs against', () => {
  it.skipIf(upgradeLane)('is on the allowlist, with every core package agreeing on it', () => {
    const report = classifyInstallation()
    expect(report.message).toContain('dsh-ear')
    expect(report.verdict).toBe('supported')
    expect(report.release).toBeDefined()
    expect(SUPPORTED_DSH_RELEASES).toContain(report.release)
  })

  it.skipIf(!upgradeLane)('is a candidate the warn mode deliberately let through', () => {
    const report = classifyInstallation()
    expect(['unsupported', 'supported']).toContain(report.verdict)
    expect(() => assertSupportedInstallation(report, 'warn')).not.toThrow()
  })

  it('is the version the manifest pins for development', () => {
    const report = classifyInstallation()
    expect(report.release ?? manifest.devDependencies['@deepseek-ai/dsh']).toBe(
      manifest.devDependencies['@deepseek-ai/dsh'],
    )
  })

  it('resolves through the same peer copy the plugin will call at runtime', () => {
    for (const name of REQUIRED_CORE_PACKAGES) {
      expect(readInstalledVersion(name), `${name} must resolve`).toBeTypeOf('string')
    }
  })
})

describe('host-service package inspection', () => {
  it("ignores a host-service package whose only resolution lands inside this package's own root", () => {
    // devDependencies place a private copy of every host-service package inside
    // this checkout; none of them may testify — the composition's copy is the
    // only one that can execute.
    for (const name of HOST_SERVICE_PACKAGES) {
      expect(
        readInstalledVersion(name),
        `${name} must not testify from inside the plugin tree`,
      ).toBeUndefined()
    }
  })

  it('loads the built service without resolving the optional LLM peer at import time', () => {
    // Use a separate loader so the host's own transitive dependencies still
    // resolve normally and no module cache can hide a static value import.
    const probe = `
      import { registerHooks } from 'node:module'
      import { pathToFileURL } from 'node:url'
      const root = pathToFileURL('lib/').href
      registerHooks({
        resolve(specifier, context, next) {
          if (context.parentURL?.startsWith(root) && specifier === '@deepseek-ai/dsh-llm') {
            throw new Error('The optional LLM peer must be loaded on demand')
          }
          return next(specifier, context)
        },
      })
      await import('./lib/service.js')
    `
    execFileSync(process.execPath, ['--input-type=module', '--eval', probe], { cwd: PACKAGE_ROOT })
  })

  it('checks the LLM adapter copy that virtual routes dynamically import', () => {
    expect(RUNTIME_OPTIONAL_PACKAGES).toEqual(['@deepseek-ai/dsh-llm'])
    expect(readInstalledVersion('@deepseek-ai/dsh-llm')).toBe(manifest.devDependencies['@deepseek-ai/dsh'])
  })
})

describe('peerDependencies and the allowlist agree', () => {
  it('declares exactly the allowlisted releases for every dsh peer', () => {
    const expected = SUPPORTED_DSH_RELEASES.join(' || ')
    for (const [name, range] of Object.entries(manifest.peerDependencies)) {
      if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
      expect(range, `peerDependencies["${name}"]`).toBe(expected)
    }
  })

  it('declares every required core package as a peer', () => {
    for (const name of REQUIRED_CORE_PACKAGES) {
      expect(manifest.peerDependencies, `${name} must be a peer`).toHaveProperty(name)
    }
  })
})

describe('an installation that cannot be judged', () => {
  it('is incomplete when a required package is absent, and names it', () => {
    const report = classifyInstallation(reader('0.3.0-rc.4', { '@deepseek-ai/dsh-tools': undefined }))
    expect(report.verdict).toBe('incomplete')
    expect(report.message).toContain('@deepseek-ai/dsh-tools')
  })

  it('stays supported when only an optional package is absent', () => {
    const release = SUPPORTED_DSH_RELEASES[0]
    const report = classifyInstallation(reader(release, { '@deepseek-ai/dsh-client-connection': undefined }))
    expect(report.verdict).toBe('supported')
    expect(report.release).toBe(release)
  })
})

describe('a mixed installation', () => {
  it('is refused when two required packages disagree, and both releases are named', () => {
    const report = classifyInstallation(reader('0.3.0-rc.4', { '@deepseek-ai/dsh-tools': '0.3.0-rc.3' }))
    expect(report.verdict).toBe('mixed')
    expect(report.message).toContain('0.3.0-rc.4')
    expect(report.message).toContain('0.3.0-rc.3')
  })

  it('is refused when an OPTIONAL package disagrees, not just a required one', () => {
    const report = classifyInstallation(
      reader('0.3.0-rc.4', { '@deepseek-ai/dsh-agent-instructions': '0.3.0-rc.3' }),
    )
    expect(report.verdict).toBe('mixed')
  })

  it('reports the inspected inventory so the odd package out is visible', () => {
    const report = classifyInstallation(reader('0.3.0-rc.4', { '@deepseek-ai/dsh-tools': '0.3.0-rc.3' }))
    expect(report.message).toContain('@deepseek-ai/dsh-tools 0.3.0-rc.3')
  })
})

describe('an unsupported release', () => {
  it('is refused even when every package agrees on it', () => {
    const report = classifyInstallation(reader('0.2.2-rc.5'))
    expect(report.verdict).toBe('unsupported')
    expect(report.release).toBe('0.2.2-rc.5')
  })

  it('names the installed release, the allowlist, and where to recover', () => {
    const report = classifyInstallation(reader('0.2.2-rc.5'))
    expect(report.message).toContain('0.2.2-rc.5')
    expect(report.message).toContain('0.3.0-rc.1')
    expect(report.message).toContain('unsupported-dsh-release')
  })

  it('is refused for a release BELOW the allowlist too, not just above it', () => {
    expect(classifyInstallation(reader('0.2.2-alpha.1')).verdict).toBe('unsupported')
  })
})

describe('the gate policy', () => {
  it('lets a supported installation through without a warning', () => {
    const report = classifyInstallation(reader(SUPPORTED_DSH_RELEASES[0]))
    expect(assertSupportedInstallation(report, 'enforce')).toBeUndefined()
  })

  it('refuses an unsupported installation under enforce, carrying the report', () => {
    const report = classifyInstallation(reader('0.2.2-rc.5'))
    expect(() => assertSupportedInstallation(report, 'enforce')).toThrowError(DshCompatUnsupportedError)
    try {
      assertSupportedInstallation(report, 'enforce')
      expect.unreachable('the gate must throw')
    } catch (error) {
      expect((error as DshCompatUnsupportedError).report.verdict).toBe('unsupported')
    }
  })

  it('refuses a mixed installation under enforce', () => {
    const report = classifyInstallation(reader('0.3.0-rc.4', { '@deepseek-ai/dsh-tools': '0.3.0-rc.3' }))
    expect(() => assertSupportedInstallation(report, 'enforce')).toThrow(DshCompatUnsupportedError)
  })

  it('still refuses a mixed installation under warn', () => {
    const report = classifyInstallation(reader('0.3.0-rc.4', { '@deepseek-ai/dsh-tools': '0.3.0-rc.3' }))
    expect(() => assertSupportedInstallation(report, 'warn')).toThrow(DshCompatUnsupportedError)
  })

  it('still refuses an incomplete installation under warn', () => {
    const report = classifyInstallation(reader('0.3.0-rc.4', { '@deepseek-ai/dsh-tools': undefined }))
    expect(() => assertSupportedInstallation(report, 'warn')).toThrow(DshCompatUnsupportedError)
  })

  it('lets an unsupported-but-coherent release through under warn, with a marked warning', () => {
    const report = classifyInstallation(reader('0.2.2-rc.5'))
    const warning = assertSupportedInstallation(report, 'warn')
    expect(warning).toContain(`${COMPAT_ENFORCEMENT_ENV}=warn`)
    expect(warning).toContain('0.3.0-rc.1')
  })
})

describe('the compat row itself', () => {
  /** The smallest context `apply` and the `Service` base class touch. */
  function createCompatContext() {
    const provided: { name: string; value: unknown }[] = []
    const warned: string[] = []
    const mounted: { plugin: unknown; config: unknown }[] = []
    const ctx = {
      reflect: {
        provide(name: string, value: unknown) {
          provided.push({ name, value })
          return () => {}
        },
      },
      logger: {
        warn(message: string) {
          warned.push(message)
        },
      },
      plugin(plugin: unknown, config?: unknown) {
        mounted.push({ plugin, config })
        return { dispose: async () => {} }
      },
    }
    return { ctx: ctx as unknown as Context, provided, warned, mounted }
  }

  it('apply() judges the real installation and mounts the service row with the report', () => {
    const fake = createCompatContext()
    compatApply(fake.ctx)

    expect(fake.mounted).toHaveLength(1)
    expect(fake.mounted[0]?.plugin).toBe(ExternalAgentRuntimeCompatService)
    const report = fake.mounted[0]?.config as ReturnType<typeof classifyInstallation>
    expect(report.verdict).toBeDefined()
    expect(report.message.length).toBeGreaterThan(0)
    // `warn` mode is the only lane where a warning can exist; either way the
    // row still mounts — the gate decides before cordis starts the dependents.
    if (report.verdict !== 'supported') {
      expect(fake.warned).toHaveLength(1)
    } else {
      expect(fake.warned).toHaveLength(0)
    }
  })

  it('the mounted service exposes the verdict it was constructed with', () => {
    const report = classifyInstallation()
    const fake = createCompatContext()
    const service = new ExternalAgentRuntimeCompatService(fake.ctx, report)

    expect(service.report).toBe(report)
    expect(service.release).toBe(report.release)
    expect(service.supported).toBe(report.verdict === 'supported')
    // The Service base registered the instance under its cordis name.
    expect(fake.provided).toEqual([{ name: 'externalAgentRuntimeCompat', value: service }])
  })
})
