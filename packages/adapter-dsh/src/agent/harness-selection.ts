/**
 * Apply a virtual model selection (model id plus reasoning effort) to a live
 * external harness session.
 *
 * The harness owns the vocabulary: the model id must be one of its `model`
 * configuration option values and the effort one of its `thought_level`
 * values. ACP reports those options per session and some harnesses populate
 * them asynchronously (Devin lists models after the session exists), so this
 * module waits briefly before giving up. Nothing is fabricated: an option the
 * harness never advertises is skipped, and a rejected write is the caller's
 * failure to report.
 *
 * @module @dsh-ear/adapter-dsh/agent/harness-selection
 */

import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { RuntimeError, type ConfigOption } from '@dsh-ear/contracts'

/** Structural slice of the runtime session handle this module needs. */
export interface HarnessConfigRuntime {
  /** Options the harness currently advertises. */
  configOptions(): readonly ConfigOption[]
  /** Write one option and resolve to the refreshed list. */
  setConfigOption(optionId: string, value: string, signal?: AbortSignal): Promise<readonly ConfigOption[]>
}

/** Default wait budget for options a harness reports asynchronously. */
export const DEFAULT_OPTION_WAIT_MS = 1_500

/** Poll interval while waiting for an option. */
const OPTION_POLL_MS = 50

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * The harness's model configuration option, when advertised.
 * @param options - current config options.
 * @returns the model option or undefined.
 */
export function modelOptionOf(options: readonly ConfigOption[]): ConfigOption | undefined {
  return options.find((option) => option.category === 'model' || option.id === 'model')
}

/**
 * The harness's reasoning-level configuration option, when advertised.
 * @param options - current config options.
 * @returns the `thought_level` option or undefined.
 */
export function effortOptionOf(options: readonly ConfigOption[]): ConfigOption | undefined {
  return options.find((option) => option.category === 'thought_level' || option.id === 'thought_level')
}

/** Remember advertised controls across reconnects. A fixed-model harness
 * need never advertise them, but a disappeared control is not confirmation. */
export class HarnessSelectionSupport {
  private model = false
  private effort = false

  observe(options: readonly ConfigOption[]): void {
    this.model ||= modelOptionOf(options) !== undefined
    this.effort ||= effortOptionOf(options) !== undefined
  }

  matches(options: readonly ConfigOption[], selection: ModelSelection): boolean {
    return (
      (!this.model || modelOptionOf(options)?.currentValue === selection.model) &&
      (!this.effort ||
        selection.reasoningEffort === undefined ||
        effortOptionOf(options)?.currentValue === selection.reasoningEffort)
    )
  }

  confirm(options: readonly ConfigOption[], selection: ModelSelection): void {
    this.observe(options)
    if (!this.matches(options, selection))
      throw new RuntimeError('INVALID_STATE', 'Harness did not confirm the selected model or effort')
  }
}

/** One option with a non-empty value list, or undefined while the harness has not listed values yet. */
function populatedOption(
  options: readonly ConfigOption[],
  pick: (options: readonly ConfigOption[]) => ConfigOption | undefined,
): ConfigOption | undefined {
  const found = pick(options)
  return found !== undefined && found.values.length > 0 ? found : undefined
}

async function waitForOption(
  runtime: HarnessConfigRuntime,
  pick: (options: readonly ConfigOption[]) => ConfigOption | undefined,
  waitMs: number,
  signal?: AbortSignal,
): Promise<ConfigOption | undefined> {
  const deadline = Date.now() + waitMs
  for (;;) {
    signal?.throwIfAborted()
    const found = populatedOption(runtime.configOptions(), pick)
    if (found !== undefined) return found
    if (Date.now() >= deadline) return undefined
    await delay(OPTION_POLL_MS)
  }
}

/** Outcome of applying one selection to a harness session. */
export type HarnessSelectionMatch =
  /** The harness was behind and the model/effort options were written. */
  | 'applied'
  /** The harness already reported the requested model and effort. */
  | 'already'
  /** The harness advertises no options yet (detached or unsupported); retry on submit. */
  | 'unavailable'

/**
 * Apply one selection to the harness: the model option first, then the
 * reasoning level (some harnesses re-advertise efforts per model, so the
 * level is written after the model switch settles).
 * @param runtime - live harness session handle.
 * @param selection - virtual model selection to apply.
 * @param options - wait budget for asynchronously reported options.
 * @returns whether the harness was written, already matched, or advertises nothing.
 */
export async function applyHarnessSelection(
  runtime: HarnessConfigRuntime,
  selection: ModelSelection,
  options: {
    readonly waitMs?: number
    readonly signal?: AbortSignal
    readonly support?: HarnessSelectionSupport
  } = {},
): Promise<HarnessSelectionMatch> {
  const waitMs = options.waitMs ?? DEFAULT_OPTION_WAIT_MS
  const support = options.support ?? new HarnessSelectionSupport()
  const initial = runtime.configOptions()
  if (initial.length === 0) {
    support.confirm(initial, selection)
    return 'unavailable'
  }
  support.observe(initial)
  let applied = false
  const modelOption = await waitForOption(runtime, modelOptionOf, waitMs, options.signal)
  options.signal?.throwIfAborted()
  if (modelOption !== undefined) {
    const refreshed = runtime.configOptions().find((option) => option.id === modelOption.id) ?? modelOption
    if (refreshed.currentValue !== selection.model) {
      support.observe([modelOption])
      support.observe(await runtime.setConfigOption(modelOption.id, selection.model, options.signal))
      applied = true
    }
  }
  const effort = selection.reasoningEffort
  if (effort !== undefined) {
    const effortOption = await waitForOption(runtime, effortOptionOf, waitMs, options.signal)
    options.signal?.throwIfAborted()
    if (effortOption !== undefined) {
      const wanted = String(effort)
      const refreshed =
        runtime.configOptions().find((option) => option.id === effortOption.id) ?? effortOption
      if (refreshed.currentValue !== wanted) {
        support.observe([effortOption])
        await runtime.setConfigOption(effortOption.id, wanted, options.signal)
        applied = true
      }
    }
  }
  options.signal?.throwIfAborted()
  support.confirm(runtime.configOptions(), selection)
  return applied ? 'applied' : 'already'
}
