/**
 * Known ACP harnesses this distribution can offer in the Harness registry.
 *
 * Catalog entries are launch suggestions, not verification: detection only
 * checks that the executable exists on the Host PATH (it never runs it), and
 * the user still confirms the registration. Only harnesses with a documented
 * ACP entry point belong here; models stay undeclared until discovery or the
 * user declares them.
 *
 * The type is declared locally (not imported from a workspace package) so the
 * packed declaration stays free of `@dsh-ear/*` imports (pack:check).
 *
 * @module dsh-ear/known-harnesses
 */

/** One known harness: id, display text, and the command that starts ACP mode. */
export interface KnownHarness {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly models?: readonly string[]
}

/**
 * Harnesses the Settings registration form offers when their executable is
 * present on the Host.
 */
export const KNOWN_HARNESSES: readonly KnownHarness[] = [
  {
    id: 'devin',
    displayName: 'Devin',
    command: 'devin',
    args: ['acp'],
  },
  {
    id: 'opencode',
    displayName: 'opencode',
    command: 'opencode',
    args: ['acp'],
  },
  {
    id: 'agy',
    displayName: 'Antigravity',
    command: 'agy',
    args: ['acp'],
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    command: 'gemini',
    args: ['--experimental-acp'],
  },
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    command: 'claude-code-acp',
    args: [],
  },
  {
    id: 'codex',
    displayName: 'Codex',
    command: 'codex-acp',
    args: [],
  },
]
