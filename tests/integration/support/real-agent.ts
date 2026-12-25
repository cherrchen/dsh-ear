import { execFileSync } from 'node:child_process'

/** A binary on PATH alone must never opt a host regression into billable prompts. */
export function realAgentEnabled(command: 'devin' | 'agy' | 'opencode'): boolean {
  const selected = (process.env.EAR_REAL_AGENTS ?? '').split(',').map((name) => name.trim())
  if (!selected.includes(command)) return false
  try {
    execFileSync(command, ['--version'], { timeout: 15_000, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
