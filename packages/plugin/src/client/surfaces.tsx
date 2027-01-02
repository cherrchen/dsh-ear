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
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
// Type-only: the SlotMap merges for the slot keys this file registers against.
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { IConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  Button,
  IconApiOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconSettingsOutlineRegular,
  Menu,
  Modal,
  StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ExternalAgentRuntimeClient } from './rpc.ts'
import type { ConfigOption, ExternalAgentRuntimeProjection } from './wire.ts'
import { externalProjectionOf, runtimeStateKey } from './projection.ts'
import { describeError, groupConfigOptions, modeConfigOptions, stateDot } from './surface-utils.ts'
import { SubagentToggle } from './subagent-toggle.tsx'
import { TurnErrorRow } from './row-chrome.tsx'
import css from './surfaces.module.css'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** The session redirect's composer-draft carry-over reference. */
    externalAgentRuntime: unknown
  }
}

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
  /**
   * The host input hub (`ctx.conversation`): reached through the plugin's own
   * injected context — a Session binding's agent ctx does NOT inject it.
   */
  readonly conversation: IConversation
}

/** Native composer stop glyph. */
const STOP_ICON = (
  <svg viewBox="0 0 16 16" width={16} height={16} aria-hidden="true">
    <rect x={3} y={3} width={10} height={10} rx={3} fill="currentColor" />
  </svg>
)

/* ------------------------------------------------------------------------ */
/* ExternalConfigModal — runtime-owned config options.                        */
/* ------------------------------------------------------------------------ */

interface ExternalConfigModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly sessionId: SessionId
  readonly options: readonly ConfigOption[]
  /** Current native-subagent delegation state of the session (ADR-0015). */
  readonly nativeSubagentsEnabled: boolean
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
function ExternalConfigModal({
  open,
  onClose,
  sessionId,
  options,
  nativeSubagentsEnabled,
  client,
  t,
}: ExternalConfigModalProps) {
  const [pendingId, setPendingId] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [subagentsBusy, setSubagentsBusy] = useState(false)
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

  // The switch's checked state is the projection's: the access record the
  // host writes on success re-renders this modal. A refusal (busy session,
  // incomplete history, no resume) never flips it and surfaces as the error text.
  const toggleSubagents = async (): Promise<void> => {
    if (subagentsBusy) return
    setSubagentsBusy(true)
    setError(undefined)
    try {
      await client.setNativeSubagents(sessionId, !nativeSubagentsEnabled)
    } catch (cause) {
      setError(t('config.applyError', { message: describeError(cause) }))
    } finally {
      setSubagentsBusy(false)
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
      <SubagentToggle
        t={t}
        enabled={nativeSubagentsEnabled}
        disabled={subagentsBusy || pendingId !== undefined}
        onChange={() => void toggleSubagents()}
      />
      {error !== undefined && (
        <p className={css.error} role="alert">
          {error}
        </p>
      )}
    </Modal>
  )
}

/* ------------------------------------------------------------------------ */
/* Per-session delegation in the model menu and session header.              */
/* ------------------------------------------------------------------------ */

export type NativeSubagentsOptionProps = PropsRuntime<'conversation.input.model.options'> &
  InjectFace<ExternalAgentInjected> &
  PropsLocale<'external-agent'>

export const SUBAGENT_PANE = 'external-native-subagents'

export function NativeSubagentsOption({ useProjection, t, locked, openPane }: NativeSubagentsOptionProps) {
  const external = externalProjectionOf(useProjection('externalAgentRuntime'))
  if (!external) return null
  return (
    <button
      type="button"
      role="menuitem"
      className={css.subagentSummary}
      data-model-menu-pane={SUBAGENT_PANE}
      disabled={locked}
      onClick={() => openPane({ key: SUBAGENT_PANE, title: t('config.subagents') })}
    >
      <span>{t('config.subagents')}</span>
      <span>
        {t(external.nativeSubagents?.enabled ? 'config.nativeSubagents' : 'config.externalSubagents')}
      </span>
      <IconChevronRightOutlineRegular aria-hidden="true" size={12} />
    </button>
  )
}

export type NativeSubagentsPaneProps = PropsRuntime<'conversation.input.model.pane'> &
  InjectFace<ExternalAgentInjected> &
  PropsLocale<'external-agent'>

export function NativeSubagentsPane({
  sessionId,
  useProjection,
  client,
  t,
  locked,
  reportFailure,
}: NativeSubagentsPaneProps) {
  const external = externalProjectionOf(useProjection('externalAgentRuntime'))
  const [busy, setBusy] = useState(false)
  if (!external) return null
  const enabled = external.nativeSubagents?.enabled === true
  const toggle = async () => {
    setBusy(true)
    try {
      await client.setNativeSubagents(sessionId, !enabled)
    } catch (cause) {
      reportFailure(t('config.applyError', { message: describeError(cause) }))
    } finally {
      setBusy(false)
    }
  }
  return (
    <SubagentToggle
      t={t}
      enabled={enabled}
      disabled={locked || busy}
      autoFocus
      onChange={() => void toggle()}
    />
  )
}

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
        nativeSubagentsEnabled={external.nativeSubagents?.enabled === true}
        client={client}
        t={t}
      />
    </span>
  )
}

/* ------------------------------------------------------------------------ */
/* HarnessChildBadge — read-only header for harness-owned child sessions.     */
/* ------------------------------------------------------------------------ */

type ChildActivity = NonNullable<ExternalAgentRuntimeProjection['harnessChild']>['activity']

function childActivityKey(activity: ChildActivity): Parameters<T>[0] {
  switch (activity) {
    case 'running':
      return 'child.activity.running'
    case 'requires-action':
      return 'child.activity.requiresAction'
    case 'idle':
      return 'child.activity.idle'
    case 'unconfirmed':
      return 'child.activity.unconfirmed'
    case 'disconnected':
      return 'child.activity.disconnected'
    default:
      return 'child.activity.unknown'
  }
}

function childActivityDot(activity: ChildActivity): StateDotState {
  switch (activity) {
    case 'running':
      return 'ongoing'
    case 'requires-action':
      return 'warning'
    case 'idle':
      return 'done'
    default:
      return 'idle'
  }
}

/**
 * Header surface for harness-owned child sessions (ADR-0016): harness
 * display name, the 子智能体/read-only source label, an activity label, an
 * inline error when the child reported one, and a Stop button ONLY while the
 * harness advertised cancel. Returns null for every other session — the
 * projection's `harnessChild` marker is the only authority, and `isExternal`
 * stays false for these sessions by contract.
 */
export function HarnessChildBadge({ sessionId, useProjection, client, t }: ExternalSessionBadgeProps) {
  const projection = useProjection('externalAgentRuntime')
  const child = (projection as ExternalAgentRuntimeProjection | undefined)?.harnessChild
  const agentId = child?.agentDefinitionId
  const [harnessName, setHarnessName] = useState<string | undefined>(undefined)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (agentId === undefined || agentId === '' || typeof client.listRuntimes !== 'function') return
    let cancelled = false
    void client
      .listRuntimes()
      .then((views) => {
        if (!cancelled) setHarnessName(views.find((view) => view.id === agentId)?.displayName)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [agentId, client])
  if (child === undefined) return null
  const displayName = harnessName !== undefined && harnessName !== '' ? harnessName : child.agentDefinitionId
  const label = child.title ?? child.description
  const stop = (): void => {
    if (stopping) return
    setStopping(true)
    setError(undefined)
    void client
      .cancelChildSession(sessionId)
      .catch((cause) => {
        setError(t('child.stopError', { message: describeError(cause) }))
      })
      .finally(() => {
        setStopping(false)
      })
  }
  return (
    <span className={css.badge} data-harness-child-badge>
      {displayName !== undefined && displayName !== '' && (
        <span className={css.agentId} data-external-agent-name={displayName}>
          {displayName}
        </span>
      )}
      <span className={css.hint} data-harness-child-source>
        {t('child.source')} · {t('child.readonly')}
        {label !== undefined && label !== '' ? ` · ${label}` : ''}
      </span>
      <span className={`${css.hint} ${css.childActivity}`} data-harness-child-activity={child.activity}>
        <StateDot state={childActivityDot(child.activity)} size={10} />
        {t(childActivityKey(child.activity))}
      </span>
      {child.error !== undefined && (
        <span className={css.error} data-harness-child-error title={child.error.message}>
          {child.error.message}
        </span>
      )}
      {error !== undefined && (
        <span className={css.error} data-harness-child-stop-error>
          {error}
        </span>
      )}
      {child.cancellable && child.activity !== 'disconnected' && (
        <Button
          variant="ghost"
          size="sm"
          icon={STOP_ICON}
          disabled={stopping}
          onClick={stop}
          data-harness-child-stop
        >
          {t('child.stop')}
        </Button>
      )}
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
/* Session redirect — a promoted native Session or a handed-off external one  */
/* opens its replacement, carrying an unsent composer draft before the        */
/* navigation publishes the target.                                          */
/* ------------------------------------------------------------------------ */

/**
 * The projection's redirect target for the mounted source Session: the
 * `promotedSessionId` of a native Session the host promoted, or the
 * `handoffSessionId` an external Session recorded when the user picked a
 * model outside the harness.
 */
function redirectTargetOf(projection: ExternalAgentRuntimeProjection | undefined): string | undefined {
  if (projection === undefined) return undefined
  if (projection.isExternal === true) return projection.handoffSessionId
  return projection.promotedSessionId
}

/**
 * One shared redirect effect for promotion and handoff.
 *
 * The first REAL projection only primes the tracker — a redirect id already
 * recorded on it is history, not a navigation request — so reopening an old
 * Session never re-navigates. On a new target the composer draft moves onto
 * the target binding BEFORE `workspace.openSession` publishes it: an unsafe
 * draft (attachments, occurrences, a non-plain phase) stays in the source
 * with a localized notice, a failed carry leaves navigation and archiving
 * undone, and only a native blank source whose draft carried cleanly (or
 * had none) is archived — an external source stays in history either way.
 */
function useSessionRedirect(
  client: ExternalAgentRuntimeClient,
  projection: ExternalAgentRuntimeProjection | undefined,
  sessionId: SessionId,
  workspace: UiWorkspace | undefined,
  sessions: ISessions | undefined,
  conversation: IConversation | undefined,
  t: T,
): void {
  const connection = useRef(client)
  connection.current = client
  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace
  const tracker = useRef<{ source: SessionId; primed: boolean; redirected: string | undefined }>({
    source: sessionId,
    primed: false,
    redirected: undefined,
  })
  // The acknowledgement is due only once the source view has actually left:
  // navigate() records it here and the sessionId-scoped effect below flushes
  // it from its cleanup, so a dependency re-run (locale, services) neither
  // sends it early nor drops it.
  const pendingAck = useRef<{ target: string; archive: boolean } | undefined>(undefined)
  const external = projection?.isExternal === true
  const target = redirectTargetOf(projection)
  const ready = projection !== undefined
  const draftKept = t('redirect.draftKept')
  const transferFailed = t('redirect.transferFailed')
  useEffect(() => {
    return () => {
      const pending = pendingAck.current
      if (pending === undefined) return
      pendingAck.current = undefined
      void connection.current
        .acknowledgePromotion(sessionId, pending.target)
        .catch(() => {})
        .then(() => {
          // Archiving follows the acknowledgement either way: the source is
          // history once the view left it, even if the host already settled.
          if (pending.archive) void workspaceRef.current?.archiveSession(sessionId).catch(() => {})
        })
    }
  }, [sessionId])
  useEffect(() => {
    const state = tracker.current
    if (state.source !== sessionId) {
      state.source = sessionId
      state.primed = false
      state.redirected = undefined
    }
    if (!ready) return
    if (!state.primed) {
      state.primed = true
      state.redirected = target
      // Primed on a projection that already carries the target: this is a
      // reopened source, not a navigation request — but its admission guard
      // may still be armed, so the acknowledgement is due without leaving.
      if (!external && target !== undefined && target !== '') {
        void connection.current.acknowledgePromotion(sessionId, target).catch(() => {})
      }
      return
    }
    if (target === undefined || target === '' || workspace === undefined || sessions === undefined) return
    if (state.redirected === target) return
    const controller = new AbortController()
    const navigate = (archive: boolean) => {
      // Recorded first: opening the target may unmount this view synchronously.
      if (!external) pendingAck.current = { target, archive }
      workspace.openSession(target as SessionId)
      state.redirected = target
    }
    void sessions
      .using(
        target as SessionId,
        { source: 'externalAgentRuntime', signal: controller.signal },
        async (reference: SessionReference) => {
          const binding = await reference.ready
          if (controller.signal.aborted) return
          if (binding.session.getSnapshot().openState !== 'open') {
            throw new Error(`session "${target}" did not reach the open state`)
          }
          const source = sessions.binding(sessionId)
          if (source === undefined || conversation === undefined) {
            navigate(false)
            return
          }
          const input = conversation.input.for(source.ctx)
          const composer = input.state.getSnapshot()
          let archive = false
          if (
            composer.phase !== 'plain' ||
            composer.occurrences.length > 0 ||
            composer.attachmentIds.length > 0
          ) {
            // Scoped draft data cannot transfer; keep the source and say so.
            input.notify('info', draftKept)
          } else if (composer.draft !== undefined && composer.draft !== '') {
            const result = conversation.input.requestDraftInitialization(binding, {
              prompt: composer.draft,
              whenDraftExists: 'keep',
            })
            archive = result === 'applied' && !external
          } else {
            archive = !external
          }
          // Commit only here: an attempt aborted before this point stays
          // retriable on the next projection change for the same target.
          navigate(archive)
        },
      )
      .catch(() => {
        if (controller.signal.aborted) return
        const source = sessions.binding(sessionId)
        if (source !== undefined && conversation !== undefined) {
          conversation.input.for(source.ctx).notify('error', transferFailed)
        }
      })
    return () => controller.abort()
  }, [ready, external, target, sessionId, workspace, sessions, conversation, draftKept, transferFailed])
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
export function ExternalRuntimeDock({
  client,
  sessionId,
  useProjection,
  workspace,
  sessions,
  conversation,
  t,
}: ExternalRuntimeDockProps) {
  const projection = useProjection('externalAgentRuntime')
  const external = externalProjectionOf(projection)
  useSessionRedirect(client, projection, sessionId, workspace, sessions, conversation, t)
  // External sessions surface handoff failures, native ones the promotion or
  // cross-boundary refusal they were rolled back with.
  const failure = external !== undefined ? external.handoffError : projection?.promotionError
  if (failure === undefined) return null
  return (
    <TurnErrorRow
      tone="error"
      message={failure}
      role="alert"
      dataAttributes={{ 'data-external-runtime-error': '' }}
    />
  )
}
