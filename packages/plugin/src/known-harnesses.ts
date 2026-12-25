/**
 * Known ACP harnesses this distribution can offer in the Harness registry.
 *
 * Catalog entries are launch presets, not verification: detection only checks
 * local adapter files and the Host PATH (it never runs them), and the user
 * still confirms the registration. A preset also carries the environment
 * variables the harness normally reads its credentials from, so the
 * registration form can ask for exactly those values instead of making the
 * user recall variable names. Models and reasoning levels are discovered from
 * the harness at registration time; they are never declared here.
 *
 * Only harnesses with a documented ACP entry point belong here.
 *
 * The type is declared locally (not imported from a workspace package) so the
 * packed declaration stays free of `@dsh-ear/*` imports (pack:check).
 *
 * @module dsh-ear/known-harnesses
 */

/** One known harness: id, display text, launch spec, and credential variables. */
export interface KnownHarness {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  /** Optional ACP compatibility flavor understood by the runtime adapter. */
  readonly flavor?: string
  /**
   * Environment variable names this harness reads credentials from. The
   * registration form offers one write-only field per name; empty means the
   * harness manages its own login.
   */
  readonly envKeys?: readonly string[]
}

/**
 * Harnesses the Settings registration form offers when their executable is
 * present on the Host. `envKeys` lists only variables the harness's own CLI
 * documents; harnesses that authenticate through their own login keep none.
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
    args: ['--acp'],
    envKeys: ['GEMINI_API_KEY'],
  },
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    command: 'claude-agent-acp',
    args: [],
    envKeys: ['ANTHROPIC_API_KEY'],
  },
  {
    id: 'codex',
    displayName: 'Codex',
    command: 'codex-acp',
    args: [],
    envKeys: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  },
  { id: 'kimi', displayName: 'Kimi CLI', command: 'kimi', args: ['acp'] },
  { id: 'minimax', displayName: 'MiniMax Code', command: 'mcode', args: ['acp'] },
  { id: 'omp', displayName: 'Oh My Pi', command: 'omp', args: ['acp'] },
  { id: 'pi', displayName: 'Pi (community adapter)', command: 'pi-acp', args: [] },
  { id: 'zcode', displayName: 'ZCode (community adapter)', command: 'zcode-acp-server', args: [] },
]
