/**
 * Unit tests for MCP server mapping, config-option projection, launch env/cwd
 * resolution and the process transport's lifecycle guarantees.
 */

import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandId } from '@dsh-ear/contracts'
import type { AgentDefinition, AgentDefinitionId, RuntimeId } from '@dsh-ear/contracts'
import { toMcpServers } from '../../src/protocol/mcp-servers.ts'
import {
  ACP_MODE_OPTION_ID,
  hasSessionConfiguration,
  modeConfigOption,
  sessionConfigOptions,
  toConfigOptions,
} from '../../src/projection/config-options.ts'
import {
  STDERR_TAIL_BYTES,
  buildLaunchEnv,
  resolveProcessCwd,
  spawnAcpProcess,
} from '../../src/transport/acp-process.ts'

function definition(patch: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: brandId<AgentDefinitionId>('agent-x'),
    displayName: 'X',
    runtimeId: brandId<RuntimeId>('acp'),
    launch: { command: 'cmd', args: ['a'] },
    ...patch,
  }
}

describe('toMcpServers', () => {
  it('maps stdio, http and sse endpoints', () => {
    const servers = toMcpServers([
      {
        kind: 'mcp',
        transport: 'stdio',
        name: 'local',
        command: '/bin/mcp',
        args: ['--serve'],
        env: { KEY: 'v', OTHER: 'w' },
      },
      {
        kind: 'mcp',
        transport: 'http',
        name: 'remote',
        url: 'https://mcp.example/x',
        headers: { Authorization: 'Bearer t' },
      },
      {
        kind: 'mcp',
        transport: 'sse',
        name: 'events',
        url: 'https://mcp.example/sse',
        headers: {},
      },
    ])
    expect(servers).toEqual([
      {
        name: 'local',
        command: '/bin/mcp',
        args: ['--serve'],
        env: [
          { name: 'KEY', value: 'v' },
          { name: 'OTHER', value: 'w' },
        ],
      },
      {
        type: 'http',
        name: 'remote',
        url: 'https://mcp.example/x',
        headers: [{ name: 'Authorization', value: 'Bearer t' }],
      },
      { type: 'sse', name: 'events', url: 'https://mcp.example/sse', headers: [] },
    ])
  })

  it('empty endpoints yield an empty array (zero injection)', () => {
    expect(toMcpServers([])).toEqual([])
  })
})

describe('config options', () => {
  it('maps select (incl. groups), boolean and the synthetic mode option', () => {
    const options = toConfigOptions([
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'a',
        options: [
          { value: 'a', name: 'A' },
          {
            group: 'g1',
            name: 'Group',
            options: [{ value: 'b', name: 'B', description: 'bee' }],
          },
        ],
      },
      { id: 'verbose', name: 'Verbose', type: 'boolean', currentValue: true },
    ])
    expect(options).toEqual([
      {
        id: 'model',
        name: 'Model',
        currentValue: 'a',
        values: [
          { value: 'a', name: 'A' },
          { value: 'b', name: 'B', description: 'bee' },
        ],
      },
      {
        id: 'verbose',
        name: 'Verbose',
        currentValue: 'true',
        values: [
          { value: 'true', name: 'true' },
          { value: 'false', name: 'false' },
        ],
      },
    ])
  })

  it('maps legacy modes to one acp.mode option', () => {
    const modes = modeConfigOption({
      currentModeId: 'plan',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan', description: 'planning' },
      ],
    })
    expect(modes).toEqual([
      {
        id: ACP_MODE_OPTION_ID,
        name: 'Mode',
        category: 'mode',
        currentValue: 'plan',
        values: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan', description: 'planning' },
        ],
      },
    ])
    expect(modeConfigOption(null)).toEqual([])
  })

  it('merges config options and modes; detects configuration presence', () => {
    const merged = sessionConfigOptions(null, {
      currentModeId: 'm',
      availableModes: [{ id: 'm', name: 'M' }],
    })
    expect(merged.map((o) => o.id)).toEqual([ACP_MODE_OPTION_ID])
    expect(hasSessionConfiguration([], null)).toBe(false)
    expect(
      hasSessionConfiguration(null, { currentModeId: 'm', availableModes: [{ id: 'm', name: 'M' }] }),
    ).toBe(true)
    expect(hasSessionConfiguration([{ id: 'x' } as never], null)).toBe(true)
  })
})

/** Set one process variable for the duration of a test callback. */
function withEnv(name: string, value: string, run: () => void): void {
  const before = process.env[name]
  process.env[name] = value
  try {
    run()
  } finally {
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  }
}

describe('launch env and cwd', () => {
  it('defaults to the minimal policy: base variables and launch.env, never Host secrets', () => {
    withEnv('EAR_HOST_SECRET', 'do-not-pass', () => {
      withEnv('LC_EAR_TEST', 'locale', () => {
        const env = buildLaunchEnv(definition({ launch: { command: 'c', args: [], env: { EXTRA: 'yes' } } }))
        expect(env['EAR_HOST_SECRET']).toBeUndefined()
        expect(env['EXTRA']).toBe('yes')
        expect(env['PATH']).toBe(process.env['PATH'])
        expect(env['LC_EAR_TEST']).toBe('locale')
      })
    })
  })

  it('passes only the named Host variables under the minimal policy', () => {
    withEnv('EAR_PASSED', 'passed-value', () => {
      withEnv('EAR_NOT_PASSED', 'hidden', () => {
        const env = buildLaunchEnv(
          definition({
            launch: { command: 'c', args: [], passEnv: ['EAR_PASSED', 'EAR_MISSING'] },
          }),
        )
        expect(env['EAR_PASSED']).toBe('passed-value')
        expect(env['EAR_NOT_PASSED']).toBeUndefined()
        expect(env['EAR_MISSING']).toBeUndefined()
      })
    })
  })

  it('inherits the whole Host environment only when explicitly requested', () => {
    withEnv('EAR_INHERITED', 'inherited', () => {
      const env = buildLaunchEnv(definition({ launch: { command: 'c', args: [], envPolicy: 'inherit' } }))
      expect(env['EAR_INHERITED']).toBe('inherited')
    })
  })

  it('lets launch.env override policy-provided values last', () => {
    withEnv('EAR_OVERRIDDEN', 'host', () => {
      const env = buildLaunchEnv(
        definition({
          launch: {
            command: 'c',
            args: [],
            passEnv: ['EAR_OVERRIDDEN'],
            env: { EAR_OVERRIDDEN: 'configured' },
          },
        }),
      )
      expect(env['EAR_OVERRIDDEN']).toBe('configured')
    })
  })

  it('process cwd defaults to homedir; runtimeOptions.processCwd overrides', () => {
    const def = definition()
    expect(resolveProcessCwd(def)).toBeTruthy()
    const custom = definition({ runtimeOptions: { processCwd: '/tmp/ear-cwd' } })
    expect(resolveProcessCwd(custom)).toBe('/tmp/ear-cwd')
  })
})

describe('spawnAcpProcess', () => {
  it('reports spawn errors (ENOENT) through exited', async () => {
    const proc = spawnAcpProcess(
      definition({ launch: { command: '/nonexistent/ear-no-such-bin', args: [] } }),
      { shutdownGraceMs: 500 },
    )
    const exit = await proc.exited
    expect(exit.spawnError).toBeDefined()
    expect(exit.code).toBeNull()
    await proc.close(500)
  }, 15_000)

  it('bounds the stderr tail', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ear-stderr-'))
    try {
      const script = join(dir, 'noise.mjs')
      writeFileSync(
        script,
        `process.stderr.write('x'.repeat(${STDERR_TAIL_BYTES * 2})); setInterval(()=>{},1000)`,
      )
      const proc = spawnAcpProcess(definition({ launch: { command: process.execPath, args: [script] } }), {
        shutdownGraceMs: 500,
      })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const tail = proc.stderrTail()
      expect(tail.length).toBeLessThanOrEqual(STDERR_TAIL_BYTES)
      expect(tail.length).toBeGreaterThan(0)
      await proc.close(500)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it('SIGKILLs a process that ignores SIGTERM, including its children', async () => {
    if (process.platform === 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'ear-kill-'))
    try {
      const pidFile = join(dir, 'gc.pid')
      const script = join(dir, 'stubborn.mjs')
      writeFileSync(
        script,
        `import {spawn} from 'node:child_process';
         process.on('SIGTERM', () => {});
         const gc = spawn(process.execPath, ['-e',
           'process.on("SIGTERM",()=>{});require("node:fs").writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)',
           ${JSON.stringify(pidFile)}
         ], {stdio:'ignore'});
         gc.unref();
         setInterval(() => {}, 1000);`,
      )
      const proc = spawnAcpProcess(definition({ launch: { command: process.execPath, args: [script] } }), {
        shutdownGraceMs: 200,
      })
      // The grandchild publishes its own PID only after both SIGTERM handlers are installed.
      const deadline = Date.now() + 5_000
      let gcPid = 0
      while (Date.now() < deadline) {
        try {
          gcPid = Number(readFileSync(pidFile, 'utf8'))
          if (gcPid > 0) break
        } catch {
          // not written yet
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(gcPid).toBeGreaterThan(0)
      await proc.close(200)
      const exit = await proc.exited
      expect(exit.signal).toBe('SIGKILL')
      // Both the process and its grandchild must be gone.
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(() => process.kill(proc.pid!, 0)).toThrow()
      expect(() => process.kill(-proc.pid!, 0)).toThrow()
      expect(() => process.kill(gcPid, 0)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)
})
