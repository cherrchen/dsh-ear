/**
 * Slot surfaces for the external-agent client half.
 *
 * Everything here is a public slot contribution — no private APIs, no
 * fabricated native state:
 *
 * - `ExternalSessionBadge` (`conversation.session.header.actions`): the
 *   `External` provenance tag, the harness display name (resolved from the
 *   runtime registry once the session has started; the id is the fallback),
 *   the runtime state, and the gear that opens the runtime config modal.
 *   Renders nothing for native sessions.
 * - `ExternalConfigModal`: the runtime-owned config options (model/mode/
 *   effort as the harness reports them) grouped by category. Values come
 *   from the `externalAgentRuntime` session projection; writes go through
 *   the `externalAgentRuntime` Remote namespace.
 * - `ExternalRuntimeDock` (`conversation.input.dock`): for external sessions
 *   the inline notice that the native model picker maps onto the runtime's
 *   own configuration, plus the Settings button for the config modal. For a
 *   NATIVE session that just selected a virtual external-runtime model, the
 *   dock performs the promotion navigation: the host created the external
 *   session and recorded its id in the projection, so the client opens it and
 *   archives the promoted blank native session. Native sessions with no
 *   promotion render nothing.
 *
 * The independent "New external session" entries were removed in Phase B:
 * users create external sessions through the native "New chat" flow plus the
 * native model picker (see `runtime-settings.tsx` for runtime management).
 *
 * @module dsh-ear/client/surfaces
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
// Type-only: the SlotMap merges for the slot keys this file registers against.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  Button,
  IconApiOutlineRegular,
  IconSettingsOutlineRegular,
  Modal,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ExternalAgentRuntimeClient } from './rpc.ts'
import type { ConfigOption, ExternalAgentRuntimeProjection } from './wire.ts'
import { externalProjectionOf, runtimeStateKey } from './projection.ts'
import { describeError, groupConfigOptions, stateTone } from './surface-utils.ts'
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
            <label key={option.id} className={css.configRow}>
              <span className={css.configName}>
                {option.name}
                {option.description !== undefined && option.description !== '' && (
                  <span className={css.configHint}>{option.description}</span>
                )}
              </span>
              <select
                className={css.configSelect}
                value={option.currentValue}
                disabled={pendingId !== undefined}
                onChange={(event) => {
                  void apply(option, event.target.value)
                }}
              >
                {option.values.map((value) => (
                  <option key={value.value} value={value.value}>
                    {value.name}
                  </option>
                ))}
              </select>
            </label>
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
 * External-session badge for the session header: provenance tag, harness
 * display name, runtime state, and the config gear. The display name comes
 * from the runtime registry (a plain REST read, no side effects) and falls
 * back to the id while loading, after a failure, or in hosts without the
 * registry. Returns null for native sessions — the projection's `isExternal`
 * marker is the only authority.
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
  return (
    <span className={css.badge} data-external-session-badge>
      <Tag tone="info" className={css.tag}>
        {t('node.external')}
      </Tag>
      {displayName !== undefined && displayName !== '' && (
        <span className={css.agentId} data-external-agent-name={displayName}>
          {displayName}
        </span>
      )}
      {state !== undefined && (
        <Tag tone={stateTone(state)} className={css.tag}>
          {t(runtimeStateKey(state))}
        </Tag>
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
/* ExternalRuntimeDock — composer dock notice / promotion redirect.           */
/* ------------------------------------------------------------------------ */

export type ExternalRuntimeDockProps = PropsRuntime<'conversation.input.dock'> &
  InjectFace<ExternalAgentInjected> &
  PropsLocale<'external-agent'>

/**
 * Dock entry that stays reachable in every Session state. For external
 * Sessions it is the runtime config entry (the header badge hides while a
 * Session is blank, so this is the always-available control). For native
 * Sessions it performs the promotion navigation when the projection reports
 * a promoted external session; otherwise it renders nothing.
 */
export function ExternalRuntimeDock({
  sessionId,
  useProjection,
  client,
  workspace,
  t,
}: ExternalRuntimeDockProps) {
  const projection = useProjection('externalAgentRuntime')
  const external = externalProjectionOf(projection)
  const [configOpen, setConfigOpen] = useState(false)
  usePromotionRedirect(projection, sessionId, workspace)
  useHandoffRedirect(projection, workspace)
  if (external === undefined) return null
  const agent = external.agentDefinitionId ?? ''
  return (
    <div className={css.dockNotice} data-external-runtime-notice>
      <IconApiOutlineRegular size={14} />
      <span className={css.dockText}>{t('dock.notice', { agent })}</span>
      {external.handoffError !== undefined && <span className={css.error}>{external.handoffError}</span>}
      <Button
        variant="ghost"
        size="sm"
        className={css.dockSettings}
        icon={<IconSettingsOutlineRegular size={14} />}
        aria-label={t('header.openConfig')}
        title={t('header.config')}
        onClick={() => {
          setConfigOpen(true)
        }}
      >
        {t('dock.settings')}
      </Button>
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
    </div>
  )
}
