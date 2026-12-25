// Exercise the pinned npm bins without opening a session or inheriting credentials.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

const requirePlugin = createRequire(new URL('../packages/plugin/package.json', import.meta.url))
const pins = requirePlugin('./package.json').optionalDependencies

for (const bin of ['codex-acp', 'claude-agent-acp']) {
  const name = '@agentclientprotocol/' + bin
  test(`${name}@${pins[name]} initialize on ${process.platform}/${process.arch}`, async () => {
    const manifest = requirePlugin.resolve(name + '/package.json')
    const pkg = requirePlugin(manifest)
    assert.equal(pkg.name, name)
    assert.equal(pkg.version, pins[name])
    assert.match(pkg.bin[bin], /^(?:\.\/)?dist\/index\.js$/)
    const home = mkdtempSync(join(tmpdir(), 'ear-init-'))
    const env = {
      HOME: home,
      USERPROFILE: home,
      TMP: home,
      TEMP: home,
      TMPDIR: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      PATH: dirname(process.execPath),
    }
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
    const child = spawn(process.execPath, [join(dirname(manifest), pkg.bin[bin])], {
      cwd: home,
      env,
      stdio: ['pipe', 'pipe', 'inherit'],
      timeout: 20000,
      killSignal: 'SIGKILL',
    })
    const closed = once(child, 'close')
    const lines = createInterface({ input: child.stdout })
    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {} },
        }) + '\n',
      )
      for await (const line of lines) {
        const reply = JSON.parse(line)
        if (reply.id !== 1) continue
        assert.equal(reply.jsonrpc, '2.0')
        assert.equal(reply.result?.protocolVersion, 1)
        const capability = reply.result.agentCapabilities.sessionCapabilities.systemPrompt
        assert.ok(capability && typeof capability === 'object' && !Array.isArray(capability))
        console.log(bin, 'systemPrompt', capability)
        return
      }
      assert.fail('Adapter exited or timed out before initialize response')
    } finally {
      child.kill('SIGKILL')
      await closed
      rmSync(home, { recursive: true, force: true })
    }
  })
}
