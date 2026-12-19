/**
 * Slot surfaces for the external-agent client half.
 *
 * Everything here is a public slot contribution — no private APIs, no
 * fabricated native state:
 *
 * - `ExternalSessionBadge` (`conversation.session.header.actions`): the
 *   harness display name (resolved from the runtime registry once the
 *   session has started; the id is the fallback), a runtime-state dot, and
 *   the gear that opens the runtime config modal. Renders nothing for
 *   native sessions.
 * - `ExternalConfigModal`: the runtime-owned config options grouped by
 *   category. Values come from the `externalAgentRuntime` session
 *   projection; writes go through the `externalAgentRuntime` Remote
 *   namespace. The header gear is its only composer-visible entry.
 * - `ExternalModeSelect` (`conversation.input.left`): the harness-owned mode
 *   picker for external sessions. Native permission/plan chips are hidden
 *   only while this element exists; native sessions render neither.
 * - `ExternalRuntimeDock` (`conversation.input.dock`): no visible chrome in
 *   the ordinary path. For a NATIVE session that just selected a virtual
 *   external-runtime model it performs the promotion navigation; for an
 *   external session it performs handoff navigation and reports a handoff
 *   failure inline.
 *
 * The independent "New external session" entries were removed in Phase B:
 * users create external sessions through the native "New chat" flow plus the
 * native model picker (see `runtime-settings.tsx` for runtime management).
 *
 * @module dsh-ear/client/surfaces
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
// Type-only: the SlotMap merges for the slot keys this file registers against.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  Button,
  IconApiOutlineRegular,
  IconChevronDownOutlineRegular,
  IconSettingsOutlineRegular,
  Menu,
  Modal,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ExternalAgentRuntimeClient } from './rpc.ts'
import type { ConfigOption, ExternalAgentRuntimeProjection } from './wire.ts'
import { externalProjectionOf, runtimeStateKey } from './projection.ts'
import { describeError, groupConfigOptions, modeConfigOptions, stateDot } from './surface-utils.ts'
import css from './surfaces.module.css'

/** Translate function of this plugin's locale namespace. */
type T = TranslateNS<'external-agent'>

/**
 * Registrant business face shared by every surface entry: the typed Remote
 * client, the workspace navigation capability (absent in compositions
 * without the workspace UI), and the Session Controller for default cwd
 * resolution. Session-scoped and root-scoped inject factories both return
 * this same face — none of it is session-bound.
 */
export interface ExternalAgentInjected {
  readonly client: ExternalAgentRuntimeClient
  readonly workspace: UiWorkspace | undefined
  readonly sessions: ISessions
}

/* ------------------------------------------------------------------------ */
/* ExternalConfigModal — runtime-owned config options.                        */
/* ------------------------------------------------------------------------ */

interface ExternalConfigModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly sessionId: SessionId
  readonly options: readonly ConfigOption[]
  readonly client: ExternalAgentRuntimeClient
  readonly t: T
}

/**
 * One config value as a native menu anchored to a native outline button.
 * ACP options arrive as an enumerated value list, so the control behaves like
 * a select without exposing the platform's own `<select>` chrome.
 */
function ConfigOptionRow({
  option,
  disabled,
  onApply,
}: {
  readonly option: ConfigOption
  readonly disabled: boolean
  readonly onApply: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const controlId = useId()
  const shown = open && !disabled
  const current = option.values.find((value) => value.value === option.currentValue)
  const currentLabel = current?.name ?? option.currentValue
  const items: readonly MenuEntry[] = useMemo(
    () =>
      option.values.map((value) => ({
        id: value.value,
        label: value.name,
      })),
    [option.values],
  )
  const nameId = `${controlId}-name`
  const valueId = `${controlId}-value`

  const choose = (value: string): void => {
    trigger.current?.focus({ preventScroll: true })
    setOpen(false)
    onApply(value)
  }

  return (
    <div className={css.configRow}>
      <span className={css.configName}>
        <span id={nameId}>{option.name}</span>
        {option.description !== undefined && option.description !== '' && (
          <span className={css.configHint}>{option.description}</span>
        )}
      </span>
      <Menu
        className={css.configSelectMenu}
        open={shown}
        items={items}
        selectedId={option.currentValue}
        onSelect={choose}
        onClose={() => {
          setOpen(false)
        }}
        align="end"
        portal
        autoFocus
        minWidthFromAnchor
        returnFocus={() => trigger.current}
        anchor={
          <Button
            ref={trigger}
            variant="outline"
            size="sm"
            className={css.configSelectTrigger}
            aria-haspopup="menu"
            aria-expanded={shown}
            aria-labelledby={`${nameId} ${valueId}`}
            disabled={disabled}
            onClick={() => {
              setOpen((value) => !value)
            }}
          >
            <span id={valueId} className={css.configSelectValue}>
              {currentLabel}
            </span>
            <span
              className={`${css.configSelectChevron}${shown ? ` ${css.configSelectChevronOpen}` : ''}`}
              aria-hidden
            >
              <IconChevronDownOutlineRegular size={12} />
            </span>
          </Button>
        }
      />
    </div>
  )
}

/**
 * Runtime config editor. The option list is the session projection's — the
 * host folds `config.updated` records into it, so every successful write
 * re-renders this modal with the harness's own refreshed values.
 */
function ExternalConfigModal({ open, onClose, sessionId, options, client, t }: ExternalConfigModalProps) {
  const [pendingId, setPendingId] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const groups = useMemo(() => groupConfigOptions(options), [options])

  const apply = async (option: ConfigOption, value: string): Promise<void> => {
    if (value === option.currentValue || pendingId !== undefined) return
    setPendingId(option.id)
    setError(undefined)
    try {
      await client.setConfigOption(sessionId, option.id, value)
    } catch (cause) {
      setError(t('config.applyError', { message: describeError(cause) }))
    } finally {
      setPendingId(undefined)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title={t('config.title')} closeLabel={t('config.close')}>
      {groups.length === 0 && <p className={css.muted}>{t('config.empty')}</p>}
      {groups.map((group) => (
        <section key={group.key} className={css.configGroup}>
          <h3 className={css.configGroupTitle}>{t(group.key)}</h3>
          {group.options.map((option) => (
            <ConfigOptionRow
              key={option.id}
              option={option}
              disabled={pendingId !== undefined}
              onApply={(value) => {
                void apply(option, value)
              }}
            />
          ))}
        </section>
      ))}
      {error !== undefined && (
        <p className={css.error} role="alert">
          {error}
        </p>
      )}
    </Modal>
  )
}

/* ------------------------------------------------------------------------ */
/* ExternalSessionBadge — header actions entry.                               */
/* ------------------------------------------------------------------------ */

export type ExternalSessionBadgeProps = PropsRuntime<'conversation.session.header.actions'> &
  InjectFace<ExternalAgentInjected> &
  PropsLocale<'external-agent'>

/**
 * External-session badge for the session header: harness display name,
 * runtime-state dot, and the config gear. The display name comes from the
 * runtime registry (a plain REST read, no side effects) and falls back to
 * the id while loading, after a failure, or in hosts without the registry.
 * Returns null for native sessions — the projection's `isExternal` marker is
 * the only authority.
 */
export function ExternalSessionBadge({ sessionId, useProjection, client, t }: ExternalSessionBadgeProps) {
  const projection = useProjection('externalAgentRuntime')
  const external = externalProjectionOf(projection)
  const agentId = external?.agentDefinitionId
  const [harnessName, setHarnessName] = useState<string | undefined>(undefined)
  const [configOpen, setConfigOpen] = useState(false)
  useEffect(() => {
    if (agentId === undefined || agentId === '') {
      setHarnessName(undefined)
      return
    }
    if (typeof client.listRuntimes !== 'function') return
    let cancelled = false
    void client
      .listRuntimes()
      .then((views) => {
        if (cancelled) return
        setHarnessName(views.find((view) => view.id === agentId)?.displayName)
      })
      .catch(() => {
        // Display-only enrichment: the id remains the honest fallback.
      })
    return () => {
      cancelled = true
    }
  }, [agentId, client])
  if (external === undefined) return null
  const state = external.runtimeState
  const displayName =
    harnessName !== undefined && harnessName !== '' ? harnessName : external.agentDefinitionId
  const stateText = state === undefined ? undefined : t(runtimeStateKey(state))
  return (
    <span className={css.badge} data-external-session-badge>
      {displayName !== undefined && displayName !== '' && (
        <span className={css.agentId} data-external-agent-name={displayName}>
          {displayName}
        </span>
      )}
      {state !== undefined && stateText !== undefined && (
        <span role="img" aria-label={stateText} title={stateText} data-runtime-state={state}>
          <StateDot state={stateDot(state)} />
        </span>
      )}
      <Button
        variant="ghost"
        size="sm"
        icon={<IconSettingsOutlineRegular size={14} />}
        aria-label={t('header.openConfig')}
        title={t('header.config')}
        onClick={() => {
          setConfigOpen(true)
        }}
      />
      <ExternalConfigModal
        open={configOpen}
        onClose={() => {
          setConfigOpen(false)
        }}
        sessionId={sessionId}
        options={external.configOptions}
        client={client}
        t={t}
      />
    </span>
  )
}

/* ------------------------------------------------------------------------ */
/* ExternalModeSelect — harness-owned mode chips in the composer.             */
/* ------------------------------------------------------------------------ */

export type ExternalModeSelectProps = PropsRuntime<'conversation.input.left'> &
  InjectFace<ExternalAgentInjected> &
  PropsLocale<'external-agent'>

interface ExternalModeChipProps {
  readonly sessionId: SessionId
  readonly option: ConfigOption
  readonly client: ExternalAgentRuntimeClient
  readonly t: T
}

/** One harness mode option as a compact composer chip. */
function ExternalModeChip({ sessionId, option, client, t }: ExternalModeChipProps) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const current = option.values.find((value) => value.value === option.currentValue)
  const currentLabel = current?.name ?? option.currentValue
  const items: readonly MenuEntry[] = useMemo(
    () =>
      option.values.map((value) => ({
        id: value.value,
        label: value.name,
      })),
    [option.values],
  )

  const choose = (value: string): void => {
    setOpen(false)
    if (value === option.currentValue || pending) return
    setPending(true)
    setError(undefined)
    void client
      .setConfigOption(sessionId, option.id, value)
      .catch((cause) => {
        setError(t('config.applyError', { message: describeError(cause) }))
      })
      .finally(() => {
        setPending(false)
      })
  }

  return (
    <span className={css.modeSelectHost} data-external-mode-select>
      <Menu
        className={css.modeSelect}
        open={open}
        items={items}
        selectedId={option.currentValue}
        onSelect={choose}
        onClose={() => {
          setOpen(false)
        }}
        side="top"
        portal
        anchor={
          <button
            type="button"
            className={css.modeTrigger}
            aria-label={t('mode.aria', { name: currentLabel })}
            title={error ?? (option.description === '' ? undefined : option.description)}
            data-error={error === undefined ? undefined : ''}
            disabled={pending}
            onClick={() => {
              setOpen((value) => !value)
            }}
          >
            <span className={css.modeTriggerIcon} aria-hidden>
              <IconApiOutlineRegular size={14} />
            </span>
            <span className={css.modeTriggerLabel}>{currentLabel}</span>
            <span className={`${css.modeChevron}${open ? ` ${css.modeChevronOpen}` : ''}`} aria-hidden>
              <IconChevronDownOutlineRegular />
            </span>
          </button>
        }
      />
    </span>
  )
}

/**
 * Harness-owned mode picker for external sessions. Legacy ACP modes appear
 * only when the harness does not also report a real mode-category config
 * option; model and reasoning effort stay in their native/model-picker and
 * header-modal surfaces. Returns null for native sessions.
 */
export function ExternalModeSelect({ sessionId, useProjection, client, t }: ExternalModeSelectProps) {
  const projection = useProjection('externalAgentRuntime')
  const external = externalProjectionOf(projection)
  if (external === undefined) return null
  const options = modeConfigOptions(external.configOptions)
  if (options.length === 0) return null
  return (
    <>
      {options.map((option) => (
        <ExternalModeChip key={option.id} sessionId={sessionId} option={option} client={client} t={t} />
      ))}
    </>
  )
}

/* ------------------------------------------------------------------------ */
/* Promotion navigation — a promoted native session opens its replacement.    */
/* ------------------------------------------------------------------------ */

/**
 * A promoted native Session's projection carries the external session id the
 * host created for it. This effect opens that session and archives the blank
 * native one — the user's selection continues in the external session, and the
 * native new-chat flow never has to know the runtime existed.
 */
function usePromotionRedirect(
  projection: ExternalAgentRuntimeProjection | undefined,
  sessionId: SessionId,
  workspace: UiWorkspace | undefined,
): void {
  const redirected = useRef<string | undefined>(undefined)
  const promoted =
    projection !== undefined && projection.isExternal !== true ? projection.promotedSessionId : undefined
  useEffect(() => {
    if (promoted === undefined || promoted === '' || workspace === undefined) return
    if (redirected.current === promoted) return
    redirected.current = promoted
    workspace.openSession(promoted as SessionId)
    // The promoted native Session is a blank leftover; archive it so the
    // sidebar shows one conversation, not an empty shell. Best effort: a
    // refusal (e.g. no Workspace) leaves the navigation intact.
    void workspace.archiveSession(sessionId).catch(() => {})
  }, [promoted, sessionId, workspace])
}

/* ------------------------------------------------------------------------ */
/* Handoff navigation — an external session opens the session it handed off to. */
/* ------------------------------------------------------------------------ */

/**
 * An external Session's projection carries the id of the Session the plugin
 * opened when the user picked a model outside the harness (a native model or
 * another harness). This effect opens it once; the external Session stays in
 * history, so nothing is archived here.
 * @param projection - the session's external-runtime projection.
 * @param workspace - workspace navigation capability, when composed.
 */
function useHandoffRedirect(
  projection: ExternalAgentRuntimeProjection | undefined,
  workspace: UiWorkspace | undefined,
): void {
  const redirected = useRef<string | undefined>(undefined)
  const target =
    projection !== undefined && projection.isExternal === true ? projection.handoffSessionId : undefined
  useEffect(() => {
    if (target === undefined || target === '' || workspace === undefined) return
    if (redirected.current === target) return
    redirected.current = target
    workspace.openSession(target as SessionId)
  }, [target, workspace])
}

/* ------------------------------------------------------------------------ */
/* ExternalRuntimeDock — redirects plus the compact handoff failure line.     */
/* ------------------------------------------------------------------------ */

export type ExternalRuntimeDockProps = PropsRuntime<'conversation.input.dock'> &
  InjectFace<ExternalAgentInjected> &
  PropsLocale<'external-agent'>

/**
 * Ordinarily invisible dock entry. It stays registered in every Session
 * state because promotion and handoff navigation are effects owned here;
 * the only visible output is a compact handoff failure line.
 */
export function ExternalRuntimeDock({ sessionId, useProjection, workspace }: ExternalRuntimeDockProps) {
  const projection = useProjection('externalAgentRuntime')
  const external = externalProjectionOf(projection)
  usePromotionRedirect(projection, sessionId, workspace)
  useHandoffRedirect(projection, workspace)
  if (external?.handoffError === undefined) return null
  return (
    <div className={css.error} role="alert" data-external-runtime-error>
      {external.handoffError}
    </div>
  )
}
