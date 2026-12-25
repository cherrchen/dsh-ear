import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { detectKnownHarnesses } from '@dsh-ear/adapter-dsh'
import { distributionCatalog, resolveHarnessLaunch } from '../src/distribution.ts'

describe('host distribution resolution', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adapter with spaces-')))
  const resolveManifest = createRequire(join(root, 'service.js')).resolve
  const absent = () => undefined
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  function fixture(bin: string) {
    const name = `@agentclientprotocol/${bin}`
    const dir = join(root, 'node_modules', name)
    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name,
        exports: { './package.json': './package.json' },
        bin: { [bin]: bin === 'codex-acp' ? './dist/index.js' : 'dist/index.js' },
      }),
    )
    const script = join(dir, 'dist/index.js')
    writeFileSync(script, 'throw Error("never evaluate an adapter during detection")')
    return script
  }

  it.each([
    ['codex-acp', 'codex'],
    ['claude-agent-acp', 'claude-code'],
  ] as const)('uses the plugin-local %s without importing it', (command, id) => {
    const script = fixture(command)
    const catalog = distributionCatalog(resolveManifest, absent)
    const found = detectKnownHarnesses(catalog, () => false, { PATH: '' }).find((entry) => entry.id === id)
    expect(found).toMatchObject({
      // The catalog stays on the stable preset command and args; the resolved
      // script is display metadata, re-resolved at launch time.
      command,
      args: [],
      path: script,
      source: 'local',
      available: true,
      auth: 'unknown',
    })
    const launch = { command, args: ['--foo', '$bar; echo'], passEnv: ['KEY'] }
    expect(resolveHarnessLaunch(launch, resolveManifest)).toEqual({
      ...launch,
      command: process.execPath,
      args: [script, ...launch.args],
    })
  })

  describe('Desktop', () => {
    afterEach(() => vi.unstubAllGlobals())

    function desktop() {
      vi.stubGlobal('process', {
        ...process,
        versions: { ...process.versions, electron: 'test' },
        execPath: join(root, 'Desktop'),
        resourcesPath: root,
      })
    }

    it.each(['claude-agent-acp', 'codex-acp'])('detects and runs local %s without PATH', (command) => {
      const node = process.execPath
      const script = fixture(command)
      desktop()
      const bundled = join(
        root,
        'runtime',
        'primary-runtime',
        'dependencies',
        'node',
        'bin',
        process.platform === 'win32' ? 'node.exe' : 'node',
      )
      const lookup = (name: string) => (name === bundled ? node : undefined)
      const detected = detectKnownHarnesses(distributionCatalog(resolveManifest, lookup), () => false, {
        PATH: '',
      })
      expect(detected).toMatchObject([{ command, path: script, source: 'local' }])
      writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
      const args = ['a b', '$bar; echo']
      const launch = resolveHarnessLaunch({ command, args }, resolveManifest, lookup)
      expect(launch.command).toBe(node)
      expect(execFileSync(launch.command, launch.args, { encoding: 'utf8' })).toBe(JSON.stringify(args))
    })

    it('uses PATH Node or falls back to a standalone adapter if Node is missing', () => {
      const command = 'codex-acp'
      const file = fixture(command)
      desktop()
      const launch = { command, args: [] }
      const pathNode = (name: string) =>
        name === (process.platform === 'win32' ? 'node.exe' : 'node') ? 'system-node' : undefined
      expect(resolveHarnessLaunch(launch, resolveManifest, pathNode)).toEqual({
        command: 'system-node',
        args: [file],
      })
      const standalone = (name: string) => (name === command ? '/standalone' : undefined)
      expect(
        distributionCatalog(resolveManifest, standalone).find((row) => row.id === 'codex'),
      ).toMatchObject({ source: 'path', path: '/standalone' })
      expect(resolveHarnessLaunch(launch, resolveManifest, standalone)).toBe(launch)
      expect(distributionCatalog(resolveManifest, absent).find((row) => row.id === 'codex')?.available).toBe(
        false,
      )
    })
  })

  it('isolates broken installs and falls back to legacy Claude on PATH', () => {
    rmSync(fixture('codex-acp'))
    const path = (command: string) => (command === 'claude-code-acp' ? process.execPath : undefined)
    const catalog = distributionCatalog(resolveManifest, path)
    expect(catalog.find((entry) => entry.id === 'codex')).toMatchObject({
      source: 'missing',
      available: false,
      auth: 'unknown',
    })
    expect(catalog.find((entry) => entry.id === 'claude-code')).toMatchObject({
      source: 'path',
      command: 'claude-code-acp',
      available: true,
      auth: 'unknown',
    })
    expect(resolveHarnessLaunch({ command: 'claude-agent-acp', args: [] }, resolveManifest, path)).toEqual({
      command: 'claude-code-acp',
      args: [],
    })
  })

  it('prefers local over PATH and keeps an existing legacy name if no package is available', () => {
    const command = 'claude-code-acp'
    const script = fixture('claude-agent-acp')
    const lookup = () => process.execPath
    const launch = { command, args: [] }
    expect(resolveHarnessLaunch(launch, resolveManifest, lookup)).toEqual({
      command: process.execPath,
      args: [script],
    })
    rmSync(script)
    expect(resolveHarnessLaunch(launch, resolveManifest, lookup)).toBe(launch)
  })

  it('does not trust an unexpected bin path and isolates corrupt manifests', () => {
    const script = fixture('codex-acp')
    const broken = fixture('claude-agent-acp')
    writeFileSync(
      join(script, '../../package.json'),
      JSON.stringify({
        name: '@agentclientprotocol/codex-acp',
        bin: { 'codex-acp': '../elsewhere.js' },
      }),
    )
    writeFileSync(join(broken, '../../package.json'), 'broken')
    const catalog = distributionCatalog(resolveManifest, () => process.execPath)
    expect(catalog.every((entry) => entry.source === 'path')).toBe(true)
  })

  it('does not rewrite paths or custom commands, even if a local package exists', () => {
    fixture('codex-acp')
    for (const command of ['/opt/bin/codex-acp', './codex-acp', 'C:\\cli\\codex-acp', 'codex', 'node']) {
      const launch = { command, args: ['codex-acp'] }
      expect(resolveHarnessLaunch(launch, resolveManifest)).toBe(launch)
    }
  })

  it('uses documented ACP commands, not desktop applications or raw RPC', () => {
    const catalog = distributionCatalog(resolveManifest, absent)
    expect(Object.fromEntries(catalog.map((row) => [row.id, [row.command, ...row.args]]))).toMatchObject({
      gemini: ['gemini', '--acp'],
      kimi: ['kimi', 'acp'],
      minimax: ['mcode', 'acp'],
      omp: ['omp', 'acp'],
      pi: ['pi-acp'],
      zcode: ['zcode-acp-server'],
    })
  })
})
