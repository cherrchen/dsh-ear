/**
 * External Harness management settings section (Phase B).
 *
 * Registers on the open `settings.section` list slot and provides the GUI
 * lifecycle for external harnesses: automatic detection of known harnesses on
 * the Host PATH, registration, editing, deletion, enable/disable, launch
 * configuration, connection check, and model discovery or manual declaration.
 * Every mutation goes through the `externalAgentRuntime` Remote namespace;
 * environment VALUES never come back from the Host (only key names), so an
 * edit dialog never echoes a secret and leaving the env field empty keeps the
 * persisted values.
 *
 * The form reuses DSH's own settings components (`SettingsForm`,
 * `SettingsValueField`, `SettingsSecretField`, `SegmentedControl`,
 * `Switch`) so the page looks and behaves like every other Settings page.
 *
 * `agents[]` entries from the cordis config appear read-only (`source:
 * 'config'`); GUI-managed entries are editable registry entries.
 *
 * @module dsh-ear/client/runtime-settings
 */

import { useCallback, useEffect, useId, useState } from 'react'
import type { ReactElement } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the settings shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  Button,
  IconGlobeOutlineMedium,
  SegmentedControl,
  SettingsForm,
  SettingsSecretField,
  SettingsValueField,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SettingsFormLabels, SettingsFormShell } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DetectedHarness, RuntimeConfigPatch, RuntimeConfigView } from './wire.ts'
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

/** Editable form state; `revision` is present when editing a registry entry. */
interface HarnessDraft {
  readonly revision?: number
  readonly selectedHarness: string
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly argsText: string
  readonly flavor: string
  readonly modelsText: string
  readonly passEnvText: string
  readonly envText: string
  /** Whether the persisted entry carries stored env VALUES (edit-mode badge only). */
  readonly hasEnv: boolean
  readonly envPolicy: 'inherit' | 'minimal'
  readonly enabled: boolean
}

function emptyDraft(): HarnessDraft {
  return {
    selectedHarness: '',
    id: '',
    displayName: '',
    command: '',
    argsText: '',
    flavor: '',
    modelsText: '',
    passEnvText: '',
    envText: '',
    hasEnv: false,
    envPolicy: 'minimal',
    enabled: true,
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
    modelsText: view.models.join(', '),
    passEnvText: view.passEnv.join(', '),
    // Environment values never cross the Host boundary, so an edit starts blank
    // and an empty field keeps the stored values.
    envText: '',
    hasEnv: view.envKeys.length > 0,
    envPolicy: view.envPolicy,
    enabled: view.enabled,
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
function envOf(text: string): { env: Record<string, string>; error?: string } {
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

/** Fields whose staged text differs from the baseline, for the form's dirty state. */
function draftSignature(draft: HarnessDraft, editing: boolean): string {
  return JSON.stringify([
    editing ? draft.id : '',
    editing ? '' : draft.id,
    draft.displayName,
    draft.command,
    draft.argsText,
    draft.flavor,
    draft.modelsText,
    draft.passEnvText,
    draft.envPolicy,
    draft.enabled,
    draft.envText.trim().length === 0 ? '' : draft.envText,
  ])
}

/** Payload a save writes; only env text that was actually typed replaces values. */
function payloadOf(draft: HarnessDraft): RuntimeConfigPatch {
  const parsed = envOf(draft.envText)
  const payload: RuntimeConfigPatch = {
    id: draft.id.trim(),
    displayName: draft.displayName.trim(),
    command: draft.command.trim(),
    args: itemsOf(draft.argsText),
    models: itemsOf(draft.modelsText),
    passEnv: itemsOf(draft.passEnvText),
    envPolicy: draft.envPolicy,
    enabled: draft.enabled,
    ...(draft.flavor.trim() === '' ? {} : { flavor: draft.flavor.trim() }),
  }
  return draft.envText.trim() === '' ? payload : { ...payload, env: parsed.env }
}

/**
 * Settings section: every configured harness with its lifecycle controls,
 * the detection-backed registration form, and the runtime declarations.
 * @param props - the runtime client, injected services, and localized copy.
 * @returns the settings section.
 */
export function RuntimeSettingsSection({ client, t }: RuntimeSettingsSectionProps) {
  const fieldId = useId()
  const [runtimes, setRuntimes] = useState<readonly RuntimeConfigView[] | undefined>(undefined)
  const [detected, setDetected] = useState<readonly DetectedHarness[]>([])
  const [detectionFailed, setDetectionFailed] = useState(false)
  const [draft, setDraft] = useState<HarnessDraft | undefined>(undefined)
  const [baseline, setBaseline] = useState<HarnessDraft | undefined>(undefined)
  const [editingExisting, setEditingExisting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [probeById, setProbeById] = useState<Record<string, string>>({})
  const [discoveryNotes, setDiscoveryNotes] = useState<readonly string[]>([])

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setRuntimes(await client.listRuntimes())
      setError(undefined)
    } catch (cause) {
      setError(t('runtimes.loadError', { message: describeError(cause) }))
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

  const run = async (task: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      await task()
      await refresh()
      await detect()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const probe = (view: RuntimeConfigView): void => {
    void run(async () => {
      const result = await client.probeRuntime(view.id)
      const detail =
        result.reachable === false
          ? t('runtimes.probeUnreachable', { problems: result.problems.join('; ') })
          : t('runtimes.probeReachable', {
              auth: result.auth,
              version: result.agentInfo?.version ?? result.agentInfo?.name ?? '?',
            })
      setProbeById((previous) => ({ ...previous, [view.id]: detail }))
    })
  }

  const discover = (view: RuntimeConfigView): void => {
    void run(async () => {
      const result = await client.discoverRuntimeModels(view.id)
      setDiscoveryNotes(result.notes)
      setProbeById((previous) => ({
        ...previous,
        [view.id]:
          result.models.length === 0
            ? t('runtimes.discoverEmpty')
            : t('runtimes.discoverDone', { models: result.models.join(', ') }),
      }))
    })
  }

  const toggle = (view: RuntimeConfigView): void => {
    void run(async () => {
      await client.setRuntimeEnabled(view.id, !view.enabled)
    })
  }

  const remove = (view: RuntimeConfigView): void => {
    void run(async () => {
      await client.deleteRuntime(view.id, view.revision)
    })
  }

  const openCreate = (): void => {
    setDraft(emptyDraft())
    setBaseline(undefined)
    setEditingExisting(false)
    setDiscoveryNotes([])
  }

  const openEdit = (view: RuntimeConfigView): void => {
    const current = draftOf(view, detected)
    setDraft(current)
    setBaseline(current)
    setEditingExisting(true)
    setDiscoveryNotes([])
  }

  const closeEditor = (): void => {
    setDraft(undefined)
    setBaseline(undefined)
  }

  const chooseHarness = (value: string): void => {
    setDraft((previous) => {
      if (previous === undefined) return previous
      const found = detected.find((entry) => entry.id === value)
      if (found === undefined) return { ...previous, selectedHarness: '' }
      return {
        ...previous,
        selectedHarness: found.id,
        id: editingExisting ? previous.id : found.id,
        displayName: found.displayName,
        command: found.command,
        argsText: found.args.join(', '),
      }
    })
  }

  const save = (): void => {
    if (draft === undefined) return
    void run(async () => {
      const payload = payloadOf(draft)
      if (editingExisting && draft.revision !== undefined) {
        await client.updateRuntime({ ...payload, expectedRevision: draft.revision })
      } else {
        await client.createRuntime({
          id: payload.id,
          displayName: payload.displayName ?? '',
          command: payload.command ?? '',
          ...(payload.args === undefined ? {} : { args: payload.args }),
          ...(payload.envPolicy === undefined ? {} : { envPolicy: payload.envPolicy }),
          ...(payload.passEnv === undefined ? {} : { passEnv: payload.passEnv }),
          ...(payload.env === undefined ? {} : { env: payload.env }),
          ...(payload.flavor === undefined ? {} : { flavor: payload.flavor }),
          ...(payload.enabled === undefined ? {} : { enabled: payload.enabled }),
          ...(payload.models === undefined ? {} : { models: payload.models }),
        })
      }
      closeEditor()
    })
  }

  const passEnv = draft === undefined ? [] : itemsOf(draft.passEnvText)
  const parsedEnv = draft === undefined ? { env: {} } : envOf(draft.envText)
  const idInvalid = draft !== undefined && !RUNTIME_ID.test(draft.id.trim())
  const displayNameInvalid = draft !== undefined && draft.displayName.trim().length === 0
  const commandInvalid = draft !== undefined && draft.command.trim().length === 0
  const passEnvInvalid = passEnv.some((name) => !ENV_NAME.test(name))
  const envInvalid = parsedEnv.error !== undefined
  const invalid = idInvalid || displayNameInvalid || commandInvalid || passEnvInvalid || envInvalid
  const dirty =
    draft !== undefined &&
    draftSignature(draft, editingExisting) !==
      (baseline === undefined ? draftSignature(emptyDraft(), false) : draftSignature(baseline, true))

  const formLabels: SettingsFormLabels = {
    unavailable: t('runtimes.formUnavailable'),
    readOnly: t('runtimes.formReadOnly'),
    saveFailed: t('runtimes.saveFailed'),
    save: t('runtimes.save'),
    saving: t('runtimes.saving'),
  }
  const formState: SettingsFormShell = {
    available: true,
    writable: true,
    dirty,
    invalid: invalid || busy,
    saving: busy,
    failed: false,
  }
  const fieldProps = {
    disabled: busy,
    overridden: false,
    overriddenLabel: t('runtimes.fieldOverridden'),
    resetLabel: t('runtimes.fieldReset'),
    invalidLabel: t('runtimes.fieldInvalid'),
    onReset: () => {},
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
            disabled={busy}
            onClick={() => {
              void detect()
            }}
          >
            {t('runtimes.detect')}
          </Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={openCreate}>
            {t('runtimes.add')}
          </Button>
        </div>
      </header>

      {detectionFailed && <p className={css.hint}>{t('runtimes.detectFailed')}</p>}

      {error !== undefined && (
        <p className={css.error} role="alert">
          {error}
        </p>
      )}
      {runtimes !== undefined && runtimes.length === 0 && <p className={css.hint}>{t('runtimes.empty')}</p>}

      <ul className={css.runtimeList}>
        {(runtimes ?? []).map((view) => (
          <li key={view.id} className={css.runtimeRow} data-runtime-row={view.id}>
            <div className={css.runtimeIdentity}>
              <strong className={css.runtimeName}>{view.displayName}</strong>
              <code className={css.runtimeId}>{view.id}</code>
              <Tag tone={view.source === 'config' ? 'neutral' : 'info'}>
                {view.source === 'config' ? t('runtimes.sourceConfig') : t('runtimes.sourceRegistry')}
              </Tag>
              {view.editable ? (
                <Switch
                  checked={view.enabled}
                  disabled={busy}
                  label={t('runtimes.toggleEnabled', { name: view.displayName })}
                  onChange={() => {
                    toggle(view)
                  }}
                />
              ) : (
                <Tag tone={view.enabled ? 'success' : 'quiet'}>
                  {view.enabled ? t('runtimes.enabled') : t('runtimes.disabled')}
                </Tag>
              )}
            </div>
            <div className={css.runtimeMeta}>
              <span>{t('runtimes.command', { command: [view.command, ...view.args].join(' ') })}</span>
              <span>
                {view.models.length === 0
                  ? t('runtimes.noModels')
                  : t('runtimes.models', { models: view.models.join(', ') })}
              </span>
              <span>
                {t(view.envPolicy === 'inherit' ? 'runtimes.envInherit' : 'runtimes.envMinimal')}
                {view.passEnv.length > 0 && ` (${view.passEnv.join(', ')})`}
              </span>
              {view.envKeys.length > 0 && (
                <span>{t('runtimes.envKeys', { keys: view.envKeys.join(', ') })}</span>
              )}
              {probeById[view.id] !== undefined && (
                <span className={css.runtimeProbe}>{probeById[view.id]}</span>
              )}
            </div>
            <div className={css.runtimeActions}>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  probe(view)
                }}
              >
                {t('runtimes.probe')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !view.enabled}
                onClick={() => {
                  discover(view)
                }}
              >
                {t('runtimes.discover')}
              </Button>
              {view.editable && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      openEdit(view)
                    }}
                  >
                    {t('runtimes.edit')}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      remove(view)
                    }}
                  >
                    {t('runtimes.delete')}
                  </Button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>

      {discoveryNotes.length > 0 && (
        <ul className={css.runtimeNotes}>
          {discoveryNotes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}

      {draft !== undefined && (
        <div className={css.runtimeEditor} data-runtime-editor>
          <header className={css.runtimeEditorHead}>
            <h3 className={css.runtimesTitle}>
              {editingExisting ? t('runtimes.editTitle', { id: draft.id }) : t('runtimes.createTitle')}
            </h3>
            <Button variant="ghost" size="sm" disabled={busy} onClick={closeEditor}>
              {t('runtimes.cancel')}
            </Button>
          </header>
          <SettingsForm labels={formLabels} state={formState} onSave={save} onDiscard={closeEditor}>
            {detected.length > 0 ? (
              <label className={css.runtimeField}>
                <span className={css.runtimeFieldLabel}>{t('runtimes.selectHarness')}</span>
                <select
                  className={css.runtimeSelect}
                  value={draft.selectedHarness}
                  disabled={busy}
                  aria-label={t('runtimes.selectHarness')}
                  onChange={(event) => {
                    chooseHarness(event.target.value)
                  }}
                >
                  <option value="">{t('runtimes.harnessCustom')}</option>
                  {detected.map((entry) => (
                    <option
                      key={entry.id}
                      value={entry.id}
                      disabled={entry.registered && entry.id !== draft.id}
                    >
                      {entry.displayName} — {entry.path}
                    </option>
                  ))}
                </select>
                <span className={css.hint}>{t('runtimes.selectHarnessHint')}</span>
              </label>
            ) : (
              <p className={css.hint}>
                {detectionFailed ? t('runtimes.detectFailed') : t('runtimes.noDetected')}
              </p>
            )}

            <SettingsValueField
              {...fieldProps}
              id={`${fieldId}-id`}
              label={t('runtimes.fieldId')}
              hint={t('runtimes.fieldIdHint')}
              text={draft.id}
              invalid={idInvalid}
              disabled={busy || editingExisting}
              onEdit={(text) => {
                setDraft({ ...draft, id: text })
              }}
              placeholder="devin"
            />
            <SettingsValueField
              {...fieldProps}
              id={`${fieldId}-name`}
              label={t('runtimes.fieldDisplayName')}
              text={draft.displayName}
              invalid={displayNameInvalid}
              onEdit={(text) => {
                setDraft({ ...draft, displayName: text })
              }}
              placeholder="Devin"
            />
            <SettingsValueField
              {...fieldProps}
              id={`${fieldId}-command`}
              label={t('runtimes.fieldCommand')}
              text={draft.command}
              invalid={commandInvalid}
              onEdit={(text) => {
                setDraft({ ...draft, command: text })
              }}
              placeholder="devin"
            />
            <SettingsValueField
              {...fieldProps}
              id={`${fieldId}-args`}
              label={t('runtimes.fieldArgs')}
              hint={t('runtimes.fieldArgsHint')}
              text={draft.argsText}
              invalid={false}
              onEdit={(text) => {
                setDraft({ ...draft, argsText: text })
              }}
              placeholder="acp"
            />
            <SettingsValueField
              {...fieldProps}
              id={`${fieldId}-flavor`}
              label={t('runtimes.fieldFlavor')}
              hint={t('runtimes.fieldFlavorHint')}
              text={draft.flavor}
              invalid={false}
              onEdit={(text) => {
                setDraft({ ...draft, flavor: text })
              }}
              placeholder="devin"
            />
            <SettingsValueField
              {...fieldProps}
              id={`${fieldId}-models`}
              label={t('runtimes.fieldModels')}
              hint={t('runtimes.fieldModelsHint')}
              text={draft.modelsText}
              invalid={false}
              onEdit={(text) => {
                setDraft({ ...draft, modelsText: text })
              }}
              placeholder="swe-2, swe-1.6"
            />
            <div className={css.runtimeField}>
              <span className={css.runtimeFieldLabel}>{t('runtimes.fieldEnvPolicy')}</span>
              <SegmentedControl
                id={`${fieldId}-policy`}
                value={draft.envPolicy}
                options={[
                  { value: 'minimal', label: t('runtimes.envPolicyMinimal') },
                  { value: 'inherit', label: t('runtimes.envPolicyInherit') },
                ]}
                label={t('runtimes.fieldEnvPolicy')}
                disabled={busy}
                onChange={(value) => {
                  setDraft({ ...draft, envPolicy: value })
                }}
              />
              <span className={css.hint}>{t('runtimes.envPolicyHint')}</span>
            </div>
            <SettingsValueField
              {...fieldProps}
              id={`${fieldId}-pass-env`}
              label={t('runtimes.fieldPassEnv')}
              hint={t('runtimes.passEnvHint')}
              text={draft.passEnvText}
              invalid={passEnvInvalid}
              onEdit={(text) => {
                setDraft({ ...draft, passEnvText: text })
              }}
              placeholder="HTTPS_PROXY, OPENAI_API_KEY"
            />
            <SettingsSecretField
              id={`${fieldId}-env`}
              label={t('runtimes.fieldEnv')}
              hint={t('runtimes.envHint')}
              text={draft.envText}
              disabled={busy}
              configured={draft.hasEnv}
              stateLabel={t('runtimes.envConfigured')}
              onEdit={(text) => {
                setDraft({ ...draft, envText: text })
              }}
            />
            {envInvalid && (
              <p className={css.error}>{t('runtimes.envInvalid', { line: parsedEnv.error ?? '' })}</p>
            )}
            <div className={css.runtimeToggle}>
              <span>{t('runtimes.fieldEnabled')}</span>
              <Switch
                checked={draft.enabled}
                disabled={busy}
                label={t('runtimes.fieldEnabled')}
                onChange={(checked) => {
                  setDraft({ ...draft, enabled: checked })
                }}
              />
            </div>
          </SettingsForm>
        </div>
      )}
    </section>
  )
}
