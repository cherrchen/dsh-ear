/**
 * External Harness management settings section (Phase B).
 *
 * Registers on the open `settings.section` list slot and provides the GUI
 * lifecycle for external harnesses: automatic detection of known harnesses on
 * the Host PATH, registration, editing, deletion, enable/disable, launch
 * configuration, connection check, and model discovery.
 *
 * The page follows the native Models settings page: one card per runtime with
 * its enable switch and row actions, an inset editor card opened in place, a
 * green saved-value notice, the folded advanced settings, and a right-aligned
 * cancel/save footer. Models and reasoning levels are never typed by hand —
 * they come from the harness through `discoverRuntimeModels` (saved entry) or
 * `discoverDraftModels` (unsaved draft) and travel back with the save.
 *
 * Every mutation goes through the `externalAgentRuntime` Remote namespace;
 * environment VALUES never come back from the Host (only key names), so the
 * editor renders one write-only password field per variable and leaving a
 * field empty keeps the persisted value.
 *
 * `agents[]` entries from the cordis config appear read-only (`source:
 * 'config'`); GUI-managed entries are editable registry entries.
 *
 * @module dsh-ear/client/runtime-settings
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the settings shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  Button,
  IconGlobeOutlineMedium,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  DetectedHarness,
  HarnessReasoning,
  RuntimeConfigInput,
  RuntimeConfigPatch,
  RuntimeConfigView,
} from './wire.ts'
import type { ExternalAgentInjected } from './surfaces.tsx'
import { describeError } from './surface-utils.ts'
import css from './surfaces.module.css'

export type RuntimeSettingsSectionProps = PropsRuntime<'settings.section'> &
  InjectFace<ExternalAgentInjected> &
  PropsLocale<'external-agent'>

/**
 * Settings-navigation glyph for this section (matched to the section id by the
 * shell). A registered icon replaces the shell's fallback gear so the nav row
 * reads as a feature, not as a catch-all.
 * @param props - the shell's icon presentation props.
 * @returns the nav glyph.
 */
export function RuntimeSectionIcon({ size }: PropsRuntime<'settings.section.icon'>): ReactElement {
  return <IconGlobeOutlineMedium size={size} />
}

/** Runtime id accepted by the Host registry (mirrored for inline validation). */
const RUNTIME_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
/** Environment variable name accepted by `passEnv` / `env` keys. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Editable editor state; `revision` is present when editing a registry entry. */
interface HarnessDraft {
  readonly revision?: number
  readonly selectedHarness: string
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly argsText: string
  readonly flavor: string
  readonly envPolicy: 'inherit' | 'minimal'
  /** Whether new sessions of this runtime start with delegation granted (ADR-0015). */
  readonly nativeSubagents: boolean
  readonly passEnvText: string
  readonly envText: string
  /** Values typed into the per-variable password fields, keyed by variable name. */
  readonly envValues: Readonly<Record<string, string>>
  /** Persisted variable names (edit mode): their values stay on the Host. */
  readonly savedEnvKeys: readonly string[]
}

/** What the last model discovery reported, held until the draft is saved. */
interface ModelDiscovery {
  /** Model ids; `undefined` while nothing was discovered or loaded from the entry. */
  readonly models?: readonly string[]
  /** Reasoning levels the harness reported beside its model option. */
  readonly reasoning?: HarnessReasoning
  readonly notes: readonly string[]
}

function emptyDraft(): HarnessDraft {
  return {
    selectedHarness: '',
    id: '',
    displayName: '',
    command: '',
    argsText: '',
    flavor: '',
    envPolicy: 'minimal',
    nativeSubagents: false,
    passEnvText: '',
    envText: '',
    envValues: {},
    savedEnvKeys: [],
  }
}

/** Detected catalog entry matching one registered launch spec, if any. */
function matchDetected(view: RuntimeConfigView, detected: readonly DetectedHarness[]): string {
  const found = detected.find(
    (entry) =>
      entry.command === view.command &&
      entry.args.length === view.args.length &&
      entry.args.every((arg, index) => view.args[index] === arg),
  )
  return found?.id ?? ''
}

function draftOf(view: RuntimeConfigView, detected: readonly DetectedHarness[]): HarnessDraft {
  return {
    ...(view.revision === undefined ? {} : { revision: view.revision }),
    selectedHarness: matchDetected(view, detected),
    id: view.id,
    displayName: view.displayName,
    command: view.command,
    argsText: view.args.join(', '),
    flavor: view.flavor ?? '',
    envPolicy: view.envPolicy,
    nativeSubagents: view.nativeSubagents,
    passEnvText: view.passEnv.join(', '),
    envText: '',
    envValues: {},
    savedEnvKeys: view.envKeys,
  }
}

/** The discovery state an editor opens with: the entry's stored catalog, if any. */
function discoveryOf(view: RuntimeConfigView | undefined): ModelDiscovery {
  if (view === undefined) return { notes: [] }
  return {
    models: view.models,
    ...(view.reasoning === undefined ? {} : { reasoning: view.reasoning }),
    notes: [],
  }
}

/** Split a comma/newline separated list, dropping empties. */
function itemsOf(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/** Parse `KEY=VALUE` pairs; malformed pairs are reported, not silently dropped. */
function parsedEnvText(text: string): { env: Record<string, string>; error?: string } {
  const env: Record<string, string> = {}
  for (const line of text.split(/[,\n]/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const separator = trimmed.indexOf('=')
    if (separator <= 0) return { env, error: trimmed }
    env[trimmed.slice(0, separator).trim()] = trimmed.slice(separator + 1)
  }
  return { env }
}

/** Values a save submits: typed advanced pairs plus typed per-variable values. */
function envValuesOf(draft: HarnessDraft): Record<string, string> {
  const env: Record<string, string> = { ...parsedEnvText(draft.envText).env }
  for (const [key, value] of Object.entries(draft.envValues)) {
    if (value.length > 0) env[key] = value
  }
  return env
}

/** The unsaved launch spec `discoverDraftModels` probes. */
function draftLaunchOf(draft: HarnessDraft) {
  const env = envValuesOf(draft)
  const passEnv = itemsOf(draft.passEnvText)
  const flavor = draft.flavor.trim()
  return {
    command: draft.command.trim(),
    args: itemsOf(draft.argsText),
    envPolicy: draft.envPolicy,
    passEnv,
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(flavor === '' ? {} : { flavor }),
  }
}

/** The partial update an edit submits; omitted fields keep their Host value. */
function patchOf(draft: HarnessDraft, discovery: ModelDiscovery): RuntimeConfigPatch {
  const env = envValuesOf(draft)
  const flavor = draft.flavor.trim()
  return {
    id: draft.id.trim(),
    displayName: draft.displayName.trim(),
    command: draft.command.trim(),
    args: itemsOf(draft.argsText),
    envPolicy: draft.envPolicy,
    nativeSubagents: draft.nativeSubagents,
    passEnv: itemsOf(draft.passEnvText),
    ...(flavor === '' ? {} : { flavor }),
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(discovery.models === undefined ? {} : { models: discovery.models }),
    ...(discovery.reasoning === undefined ? {} : { reasoning: discovery.reasoning }),
  }
}

/** The create payload: every launch field plus the discovered catalog. */
function inputOf(draft: HarnessDraft, discovery: ModelDiscovery): RuntimeConfigInput {
  const patch = patchOf(draft, discovery)
  return {
    id: patch.id,
    displayName: patch.displayName ?? '',
    command: patch.command ?? '',
    args: patch.args ?? [],
    envPolicy: patch.envPolicy ?? 'minimal',
    nativeSubagents: patch.nativeSubagents ?? false,
    passEnv: patch.passEnv ?? [],
    ...(patch.flavor === undefined ? {} : { flavor: patch.flavor }),
    ...(patch.env === undefined ? {} : { env: patch.env }),
    ...(patch.models === undefined ? {} : { models: patch.models }),
    ...(patch.reasoning === undefined ? {} : { reasoning: patch.reasoning }),
  }
}

/**
 * Settings section: every configured harness with its lifecycle controls and
 * the editing card, following the native Models settings page.
 * @param props - the runtime client, injected services, and localized copy.
 * @returns the settings section.
 */
export function RuntimeSettingsSection({ client, t }: RuntimeSettingsSectionProps) {
  const fieldId = useId()
  const [runtimes, setRuntimes] = useState<readonly RuntimeConfigView[] | undefined>(undefined)
  const [detected, setDetected] = useState<readonly DetectedHarness[]>([])
  const [detectionFailed, setDetectionFailed] = useState(false)
  const [listError, setListError] = useState<string | undefined>(undefined)
  const [draft, setDraft] = useState<HarnessDraft | undefined>(undefined)
  const [editingExisting, setEditingExisting] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [discovery, setDiscovery] = useState<ModelDiscovery>({ notes: [] })
  const [discoverError, setDiscoverError] = useState<string | undefined>(undefined)
  const [editorError, setEditorError] = useState<string | undefined>(undefined)
  const [saveAttempted, setSaveAttempted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [discovering, setDiscovering] = useState(false)
  const [probeById, setProbeById] = useState<Readonly<Record<string, string>>>({})
  /** Identifies the newest discovery run; a stale answer must never land in another draft. */
  const discoveryRun = useRef(0)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setRuntimes(await client.listRuntimes())
      setListError(undefined)
    } catch (cause) {
      setListError(t('runtimes.loadError', { message: describeError(cause) }))
    }
  }, [client, t])

  const detect = useCallback(async (): Promise<void> => {
    try {
      setDetected(await client.detectKnownHarnesses())
      setDetectionFailed(false)
    } catch {
      // Detection is a convenience: manual registration stays available.
      setDetected([])
      setDetectionFailed(true)
    }
  }, [client])

  useEffect(() => {
    void refresh()
    void detect()
  }, [refresh, detect])

  /** Run one row action, then reload the roster. */
  const mutate = async (task: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setListError(undefined)
    try {
      await task()
      await refresh()
      await detect()
    } catch (cause) {
      setListError(t('runtimes.actionError', { message: describeError(cause) }))
    } finally {
      setBusy(false)
    }
  }

  const openCreate = (): void => {
    setDraft(emptyDraft())
    setEditingExisting(false)
    // A fresh draft has nothing discovered yet; the previous editor's catalog
    // must not leak into the create card.
    setDiscovery({ notes: [] })
    resetEditor()
  }

  const openEdit = (view: RuntimeConfigView): void => {
    setDraft(draftOf(view, detected))
    setEditingExisting(true)
    setDiscovery(discoveryOf(view))
    resetEditor()
  }

  /** Reset the transient editor state shared by both editor kinds. */
  function resetEditor(): void {
    // A discovery still in flight belongs to the draft being discarded.
    discoveryRun.current += 1
    setDiscovering(false)
    setAdvancedOpen(false)
    setDiscoverError(undefined)
    setEditorError(undefined)
    setSaveAttempted(false)
  }

  const closeEditor = (): void => {
    setDraft(undefined)
    setEditingExisting(false)
    setDiscovery({ notes: [] })
    resetEditor()
  }

  const chooseHarness = (value: string): void => {
    // The discovered catalog belongs to the previous launch spec.
    setDiscovery({ notes: [] })
    setDiscoverError(undefined)
    setDraft((previous) => {
      if (previous === undefined) return previous
      const found = detected.find((entry) => entry.id === value)
      if (found === undefined) return { ...previous, selectedHarness: '' }
      const envValues: Record<string, string> = { ...previous.envValues }
      for (const key of found.envKeys ?? []) {
        if (!(key in envValues)) envValues[key] = ''
      }
      return {
        ...previous,
        selectedHarness: found.id,
        id: editingExisting ? previous.id : found.id,
        displayName: found.displayName,
        command: found.command,
        argsText: found.args.join(', '),
        flavor: found.flavor ?? '',
        envValues,
      }
    })
  }

  const setEnvValue = (key: string, value: string): void => {
    setDraft((previous) =>
      previous === undefined ? previous : { ...previous, envValues: { ...previous.envValues, [key]: value } },
    )
  }

  const editDraft = (update: (previous: HarnessDraft) => HarnessDraft): void => {
    setDraft((previous) => (previous === undefined ? previous : update(previous)))
  }

  const toggle = (view: RuntimeConfigView): void => {
    if (!view.editable) return
    void mutate(async () => {
      await client.setRuntimeEnabled(view.id, !view.enabled)
    })
  }

  const remove = (view: RuntimeConfigView): void => {
    void mutate(async () => {
      await client.deleteRuntime(view.id, view.revision)
      // The row that owned the open editor is gone; its draft must go with it.
      if (editingExisting && draft?.id === view.id) closeEditor()
    })
  }

  const probe = (id: string): void => {
    void mutate(async () => {
      const result = await client.probeRuntime(id)
      const detail =
        result.reachable === false
          ? t('runtimes.probeUnreachable', { problems: result.problems.join('; ') })
          : t('runtimes.probeReachable', {
              auth: result.auth,
              version: result.agentInfo?.version ?? result.agentInfo?.name ?? t('runtimes.unknownVersion'),
            })
      setProbeById((previous) => ({ ...previous, [id]: detail }))
    })
  }

  /** Fetch the harness's own catalog for the current draft (never persisted here). */
  const fetchModels = async (current: HarnessDraft, editing: boolean): Promise<void> => {
    if (discovering || busy) return
    discoveryRun.current += 1
    const run = discoveryRun.current
    setDiscovering(true)
    setDiscoverError(undefined)
    try {
      const result =
        editing && current.revision !== undefined
          ? await client.discoverRuntimeModels(current.id)
          : await client.discoverDraftModels(draftLaunchOf(current))
      if (discoveryRun.current !== run) return
      setDiscovery({
        models: result.models,
        ...(result.reasoning === undefined ? {} : { reasoning: result.reasoning }),
        notes: result.notes,
      })
    } catch (cause) {
      if (discoveryRun.current === run) {
        setDiscoverError(t('runtimes.discoverError', { message: describeError(cause) }))
      }
    } finally {
      if (discoveryRun.current === run) setDiscovering(false)
    }
  }

  /** Persist the draft, then reload the roster; failures stay inside the card. */
  const saveDraft = async (current: HarnessDraft, editing: boolean): Promise<void> => {
    if (busy || discovering) return
    setEditorError(undefined)
    setBusy(true)
    try {
      if (editing && current.revision !== undefined) {
        await client.updateRuntime({ ...patchOf(current, discovery), expectedRevision: current.revision })
      } else {
        await client.createRuntime(inputOf(current, discovery))
      }
      closeEditor()
      await refresh()
      await detect()
    } catch (cause) {
      setEditorError(t('runtimes.saveError', { message: describeError(cause) }))
    } finally {
      setBusy(false)
    }
  }

  const renderEditor = (current: HarnessDraft, editing: boolean): ReactElement => {
    const preset =
      current.selectedHarness === ''
        ? undefined
        : detected.find((entry) => entry.id === current.selectedHarness)
    const envKeys = [...new Set([...(preset?.envKeys ?? []), ...current.savedEnvKeys])]
    const parsedEnv = parsedEnvText(current.envText)
    const passEnv = itemsOf(current.passEnvText)
    const invalidPassEnv = passEnv.find((name) => !ENV_NAME.test(name))
    const idInvalid = current.id.trim().length > 0 && !RUNTIME_ID.test(current.id.trim())
    const idMissing = current.id.trim().length === 0
    const nameMissing = current.displayName.trim().length === 0
    const commandMissing = current.command.trim().length === 0
    const canDiscover = editing ? current.revision !== undefined : current.command.trim().length > 0
    const hasSavedEnv = editing && current.savedEnvKeys.length > 0
    const probeDetail = probeById[current.id]
    return (
      <div className={css.runtimeEditor} data-runtime-editor>
        <div className={css.runtimeEditorHeader}>
          <span className={css.runtimeEditorTitle}>
            {current.displayName.trim() === '' ? t('runtimes.createTitle') : current.displayName.trim()}
          </span>
          {current.id.trim() !== '' && <span className={css.runtimeEditorRoute}>{current.id.trim()}</span>}
        </div>

        {detected.length > 0 ? (
          <div className={css.runtimeField}>
            <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-harness`}>
              {t('runtimes.selectHarness')}
            </label>
            <select
              id={`${fieldId}-harness`}
              className={`${css.runtimeInput} ${css.runtimeSelect}`}
              value={current.selectedHarness}
              disabled={busy}
              onChange={(event) => {
                chooseHarness(event.target.value)
              }}
            >
              <option value="">{t('runtimes.harnessCustom')}</option>
              {detected.map((entry) => (
                <option
                  key={entry.id}
                  value={entry.id}
                  disabled={entry.registered && entry.id !== current.id}
                >
                  {entry.displayName} — {entry.path}
                </option>
              ))}
            </select>
            <span className={css.hint}>{t('runtimes.selectHarnessHint')}</span>
          </div>
        ) : (
          <p className={css.hint}>
            {detectionFailed ? t('runtimes.detectFailed') : t('runtimes.noDetected')}
          </p>
        )}

        {envKeys.length > 0 && (
          <div className={css.runtimeEnvGroup}>
            <span className={css.runtimeFieldLabel}>{t('runtimes.envKeysTitle')}</span>
            {envKeys.map((key) => (
              <div key={key} className={css.runtimeField}>
                <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-env-${key}`}>
                  {key}
                </label>
                <input
                  id={`${fieldId}-env-${key}`}
                  className={css.runtimeInput}
                  type="password"
                  autoComplete="off"
                  value={current.envValues[key] ?? ''}
                  placeholder={t('runtimes.envValuePlaceholder')}
                  disabled={busy}
                  onChange={(event) => {
                    setEnvValue(key, event.target.value)
                  }}
                />
                {editing &&
                  current.savedEnvKeys.includes(key) &&
                  (current.envValues[key] ?? '').length === 0 && (
                    <span className={css.runtimeSavedHint}>{t('runtimes.useSavedValue')}</span>
                  )}
              </div>
            ))}
            <span className={css.hint}>{t('runtimes.envKeysHint')}</span>
          </div>
        )}

        <div className={css.runtimeField}>
          <span className={css.runtimeFieldLabel}>{t('runtimes.modelsTitle')}</span>
          <div className={css.runtimeModelActions}>
            <Button
              variant="outline"
              size="sm"
              disabled={busy || discovering || !canDiscover}
              onClick={() => {
                void fetchModels(current, editing)
              }}
            >
              {discovering ? t('runtimes.discovering') : t('runtimes.discover')}
            </Button>
          </div>
          {discovery.models === undefined ? (
            <span className={css.hint}>{t('runtimes.modelsNotFetched')}</span>
          ) : discovery.models.length === 0 ? (
            <span className={css.hint}>{t('runtimes.modelsEmpty')}</span>
          ) : (
            <div className={css.runtimeModels}>
              {discovery.models.map((model) => (
                <code key={model} className={css.runtimeModel}>
                  {model}
                </code>
              ))}
            </div>
          )}
          {discovery.models !== undefined && (
            <span className={css.runtimeReasoning}>
              {discovery.reasoning === undefined
                ? t('runtimes.reasoningNone')
                : t('runtimes.reasoningLevels', {
                    levels: discovery.reasoning.efforts.map((effort) => effort.name).join('/'),
                  })}
            </span>
          )}
          {discovery.notes.map((note) => (
            <span key={note} className={css.hint}>
              {note}
            </span>
          ))}
          {discoverError !== undefined && (
            <span className={css.error} role="alert">
              {discoverError}
            </span>
          )}
        </div>

        {hasSavedEnv && <p className={css.runtimeSavedNotice}>{t('runtimes.envSavedNotice')}</p>}

        <div className={css.runtimeAdvanced}>
          <button
            type="button"
            className={css.runtimeAdvancedToggle}
            aria-expanded={advancedOpen}
            onClick={() => {
              setAdvancedOpen((open) => !open)
            }}
          >
            {t('runtimes.advanced')}
          </button>
          {advancedOpen && (
            <div className={css.runtimeAdvancedBody}>
              <div className={css.runtimeField}>
                <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-id`}>
                  {t('runtimes.fieldId')}
                </label>
                <input
                  id={`${fieldId}-id`}
                  className={css.runtimeInput}
                  type="text"
                  value={current.id}
                  readOnly={editing}
                  disabled={busy}
                  placeholder={t('runtimes.placeholderId')}
                  aria-invalid={idInvalid}
                  onChange={(event) => {
                    editDraft((previous) => ({ ...previous, id: event.target.value }))
                  }}
                />
                <span className={css.hint}>{t('runtimes.fieldIdHint')}</span>
                {idInvalid && <span className={css.error}>{t('runtimes.idInvalid')}</span>}
                {saveAttempted && idMissing && (
                  <span className={css.error}>{t('runtimes.fieldRequired')}</span>
                )}
              </div>
              <div className={css.runtimeField}>
                <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-name`}>
                  {t('runtimes.fieldDisplayName')}
                </label>
                <input
                  id={`${fieldId}-name`}
                  className={css.runtimeInput}
                  type="text"
                  value={current.displayName}
                  disabled={busy}
                  placeholder={t('runtimes.placeholderDisplayName')}
                  aria-invalid={nameMissing}
                  onChange={(event) => {
                    editDraft((previous) => ({ ...previous, displayName: event.target.value }))
                  }}
                />
                {saveAttempted && nameMissing && (
                  <span className={css.error}>{t('runtimes.fieldRequired')}</span>
                )}
              </div>
              <div className={css.runtimeField}>
                <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-command`}>
                  {t('runtimes.fieldCommand')}
                </label>
                <input
                  id={`${fieldId}-command`}
                  className={css.runtimeInput}
                  type="text"
                  value={current.command}
                  disabled={busy}
                  placeholder={t('runtimes.placeholderCommand')}
                  aria-invalid={commandMissing}
                  onChange={(event) => {
                    editDraft((previous) => ({ ...previous, command: event.target.value }))
                  }}
                />
                {saveAttempted && commandMissing && (
                  <span className={css.error}>{t('runtimes.fieldRequired')}</span>
                )}
              </div>
              <div className={css.runtimeField}>
                <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-args`}>
                  {t('runtimes.fieldArgs')}
                </label>
                <input
                  id={`${fieldId}-args`}
                  className={css.runtimeInput}
                  type="text"
                  value={current.argsText}
                  disabled={busy}
                  placeholder={t('runtimes.placeholderArgs')}
                  onChange={(event) => {
                    editDraft((previous) => ({ ...previous, argsText: event.target.value }))
                  }}
                />
                <span className={css.hint}>{t('runtimes.fieldArgsHint')}</span>
              </div>
              <div className={css.runtimeField}>
                <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-flavor`}>
                  {t('runtimes.fieldFlavor')}
                </label>
                <input
                  id={`${fieldId}-flavor`}
                  className={css.runtimeInput}
                  type="text"
                  value={current.flavor}
                  disabled={busy}
                  onChange={(event) => {
                    editDraft((previous) => ({ ...previous, flavor: event.target.value }))
                  }}
                />
                <span className={css.hint}>{t('runtimes.fieldFlavorHint')}</span>
              </div>
              <div className={css.runtimeField}>
                <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-policy`}>
                  {t('runtimes.fieldEnvPolicy')}
                </label>
                <select
                  id={`${fieldId}-policy`}
                  className={`${css.runtimeInput} ${css.runtimeSelect}`}
                  value={current.envPolicy}
                  disabled={busy}
                  onChange={(event) => {
                    const envPolicy = event.target.value === 'inherit' ? 'inherit' : 'minimal'
                    editDraft((previous) => ({ ...previous, envPolicy }))
                  }}
                >
                  <option value="minimal">{t('runtimes.envPolicyMinimal')}</option>
                  <option value="inherit">{t('runtimes.envPolicyInherit')}</option>
                </select>
                <span className={css.hint}>{t('runtimes.envPolicyHint')}</span>
              </div>
              <div className={css.runtimeField}>
                <span className={css.runtimeFieldLabel}>{t('runtimes.fieldNativeSubagents')}</span>
                <div className={css.subagentOption}>
                  <span>{t('config.nativeSubagents')}</span>
                  <Switch
                    label={t('runtimes.fieldNativeSubagents')}
                    checked={!current.nativeSubagents}
                    disabled={busy}
                    onChange={() =>
                      editDraft((previous) => ({ ...previous, nativeSubagents: !previous.nativeSubagents }))
                    }
                  />
                  <span>{t('config.externalSubagents')}</span>
                </div>
                <span className={css.hint}>{t('runtimes.nativeSubagentsHint')}</span>
              </div>
              <div className={css.runtimeField}>
                <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-pass-env`}>
                  {t('runtimes.fieldPassEnv')}
                </label>
                <input
                  id={`${fieldId}-pass-env`}
                  className={css.runtimeInput}
                  type="text"
                  value={current.passEnvText}
                  disabled={busy}
                  placeholder={t('runtimes.placeholderPassEnv')}
                  onChange={(event) => {
                    editDraft((previous) => ({ ...previous, passEnvText: event.target.value }))
                  }}
                />
                <span className={css.hint}>{t('runtimes.passEnvHint')}</span>
                {invalidPassEnv !== undefined && (
                  <span className={css.error}>{t('runtimes.envNameInvalid', { name: invalidPassEnv })}</span>
                )}
              </div>
              <div className={css.runtimeField}>
                <label className={css.runtimeFieldLabel} htmlFor={`${fieldId}-env`}>
                  {t('runtimes.fieldEnv')}
                </label>
                <textarea
                  id={`${fieldId}-env`}
                  className={css.runtimeInput}
                  value={current.envText}
                  disabled={busy}
                  placeholder={t('runtimes.placeholderEnv')}
                  onChange={(event) => {
                    editDraft((previous) => ({ ...previous, envText: event.target.value }))
                  }}
                />
                <span className={css.hint}>{t('runtimes.envHint')}</span>
                {parsedEnv.error !== undefined && (
                  <span className={css.error}>{t('runtimes.envInvalid', { line: parsedEnv.error })}</span>
                )}
              </div>
              {editing && (
                <div className={css.runtimeField}>
                  <div className={css.runtimeModelActions}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        probe(current.id)
                      }}
                    >
                      {t('runtimes.probe')}
                    </Button>
                  </div>
                  {probeDetail !== undefined && <span className={css.hint}>{probeDetail}</span>}
                </div>
              )}
            </div>
          )}
        </div>

        {editorError !== undefined && (
          <p className={css.error} role="alert">
            {editorError}
          </p>
        )}

        <div className={css.runtimeEditorActions}>
          <Button variant="outline" size="md" disabled={busy} onClick={closeEditor}>
            {t('runtimes.cancel')}
          </Button>
          <Button
            variant="primary"
            size="md"
            disabled={busy || discovering}
            onClick={() => {
              const invalid =
                idMissing ||
                nameMissing ||
                commandMissing ||
                idInvalid ||
                parsedEnv.error !== undefined ||
                invalidPassEnv !== undefined
              if (invalid) {
                setSaveAttempted(true)
                return
              }
              void saveDraft(current, editing)
            }}
          >
            {busy ? t('runtimes.saving') : t('runtimes.save')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <section className={css.runtimes} data-runtime-settings>
      <header className={css.runtimesHeader}>
        <div className={css.runtimesHeaderText}>
          <h2 className={css.runtimesTitle}>{t('runtimes.title')}</h2>
          <p className={css.runtimesIntro}>{t('runtimes.description')}</p>
        </div>
        <div className={css.runtimesHeaderAction}>
          <Button
            variant="outline"
            size="sm"
            icon={<IconRefreshOutlineRegular size={13} />}
            disabled={busy}
            onClick={() => {
              void detect()
            }}
          >
            {t('runtimes.detect')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon={<IconPlusOutlineRegular size={13} />}
            disabled={busy}
            onClick={openCreate}
          >
            {t('runtimes.add')}
          </Button>
        </div>
      </header>

      {detectionFailed && <p className={css.hint}>{t('runtimes.detectFailed')}</p>}

      {listError !== undefined && (
        <p className={css.error} role="alert">
          {listError}
        </p>
      )}
      {runtimes !== undefined && runtimes.length === 0 && <p className={css.hint}>{t('runtimes.empty')}</p>}

      <ul className={css.runtimeList}>
        {(runtimes ?? []).map((view) => (
          <li key={view.id} className={css.runtimeCard} data-runtime-row={view.id}>
            <div className={css.runtimeRowHead}>
              <span className={css.runtimeIdentity}>
                <span className={css.runtimeName}>{view.displayName}</span>
                {view.displayName !== view.id && <span className={css.runtimeId}>{view.id}</span>}
                {view.source === 'config' && (
                  <span className={css.runtimeTag}>{t('runtimes.sourceConfig')}</span>
                )}
              </span>
              <span className={css.runtimeRowActions}>
                <Switch
                  className={css.runtimeEnableSwitch}
                  checked={view.enabled}
                  disabled={busy || !view.editable}
                  label={t('runtimes.toggleEnabled', { name: view.displayName })}
                  onChange={() => {
                    toggle(view)
                  }}
                />
                {view.editable && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || (editingExisting && draft?.id === view.id)}
                      onClick={() => {
                        openEdit(view)
                      }}
                    >
                      {t('runtimes.edit')}
                    </Button>
                    <button
                      type="button"
                      className={css.runtimeDangerButton}
                      disabled={busy}
                      onClick={() => {
                        remove(view)
                      }}
                    >
                      {t('runtimes.delete')}
                    </button>
                  </>
                )}
              </span>
            </div>
            {draft !== undefined && editingExisting && draft.id === view.id && renderEditor(draft, true)}
          </li>
        ))}
        {draft !== undefined && !editingExisting && (
          <li className={css.runtimeCard} data-runtime-new>
            {renderEditor(draft, false)}
          </li>
        )}
      </ul>
    </section>
  )
}
