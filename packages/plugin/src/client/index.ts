/**
 * Browser half of the plugin.
 *
 * Three contribution families, all through public seams:
 *
 * - **Chat nodes** — {@link EXTERNAL_NODE_DEFINITIONS} fold this plugin's
 *   ignorable session records into conversation nodes; each kind renders
 *   through the keyed `conversation.chat.node` slot with its own view.
 *   History replay and live updates share the same definitions, so a
 *   reconnected client rebuilds the identical timeline with no custom cache.
 * - **Slot surfaces** — the header badge + runtime config modal, the
 *   composer mode picker for harness-owned modes, the ordinarily invisible
 *   composer dock (promotion/handoff navigation and compact handoff errors),
 *   and the Settings "External runtimes" section (register/edit/delete/
 *   enable/probe/discover). Every entry injects the same registrant face:
 *   the typed Remote client, the workspace navigation capability (soft —
 *   absent compositions degrade honestly), and the Session Controller.
 *
 * External sessions are created through the NATIVE "New chat" flow and the
 * native model picker: selecting `<runtime>/<model>` promotes the blank
 * native Session to an external session on the Host. The independent "New
 * external session" entries were removed in Phase B.
 * - **Locale** — one `external-agent` namespace (zh canonical, en mirror)
 *   registered for the lifetime of the plugin fiber.
 *
 * The model menu adds a DSH subagent switch via its options slot: virtual
 * `<runtime>/<model>` routes and reasoning effort already ride its native
 * seat. Harness-owned modes have no native equivalent, so they occupy
 * `conversation.input.left`; while that chip exists the permission/plan
 * modes element is hidden by structure-dependent CSS documented in
 * `docs/reference/dsh-client-ui-seams.md`.
 *
 * @module dsh-ear/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
// Type-only: the CLIENT faces that publish ctx.slots / ctx.locale /
// ctx.connection / ctx.sessions / ctx.uiConversation on the browser context,
// plus the SlotMap merges (chat node keys, session header, composer dock,
// hero options, sidebar footer) the surface props rely on.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
// Type-only: the settings shell's SlotMap merge (the 'settings.section' entry).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'

import { EXTERNAL_NODE_DEFINITIONS } from './nodes.ts'
import { en, zh } from './locales.ts'
import { createExternalAgentClient } from './rpc.ts'
import type { ExternalAgentInjected } from './surfaces.tsx'
import {
  ExternalSessionMessageView,
  ExternalMessageView,
  ExternalNoticeView,
  ExternalPlanView,
  ExternalReasoningView,
  ExternalToolView,
} from './views.tsx'
import {
  NativeSubagentsOption,
  NativeSubagentsPane,
  SUBAGENT_PANE,
  ExternalModeSelect,
  ExternalRuntimeDock,
  ExternalSessionBadge,
  HarnessChildBadge,
} from './surfaces.tsx'
import { RuntimeSectionIcon, RuntimeSettingsSection } from './runtime-settings.tsx'

export { CHANNEL } from '../contract.ts'

/** Locale namespace owned by this plugin's dictionaries and slot copy. */
const NS = 'external-agent'

/**
 * The client-side services the browser half consumes: `slots` for every
 * contribution, `locale` for its copy, `connection` for the `/api` channel
 * to the host half, `sessions` for Session state and default-cwd resolution,
 * and `uiConversation` for the node-definition registry. `uiWorkspace` is
 * deliberately NOT injected — it is read through `ctx.get` so compositions
 * without the workspace UI still mount the chat nodes and degrade the
 * create dialog to an honest notice.
 */
export const inject = ['slots', 'locale', 'connection', 'sessions', 'uiConversation', 'conversation']

/**
 * Register the browser half's contributions.
 * @param ctx - the client context.
 */
export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionHandle
  const sessions = ctx.sessions as ISessions
  const workspace = ctx.get('uiWorkspace') as UiWorkspace | undefined
  const client = createExternalAgentClient(connection.rpc)
  const face: ExternalAgentInjected = { client, workspace, sessions, conversation: ctx.conversation }

  /* Locale dictionaries for the plugin's lifetime. */
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'external-agent: dictionaries')

  /* Conversation node definitions — the fold that turns this plugin's
   * session records into chat nodes. Each registration's disposer is owned
   * by this fiber, so unloading the plugin removes every definition. */
  for (const definition of EXTERNAL_NODE_DEFINITIONS) {
    ctx.effect(
      () => ctx.uiConversation.events.register(definition),
      `external-agent: node ${definition.kind}`,
    )
  }

  /* Chat renderers — one keyed `conversation.chat.node` entry per kind the
   * definitions emit. `slots.inject` waits for the slot declaration, so the
   * contribution appears exactly when the chat surface exists. */
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      { name: 'conversation.chat.node', key: 'external-session-message', locale: NS },
      ExternalSessionMessageView,
    ),
  )
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      { name: 'conversation.chat.node', key: 'external-message', locale: NS },
      ExternalMessageView,
    ),
  )
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      { name: 'conversation.chat.node', key: 'external-reasoning', locale: NS },
      ExternalReasoningView,
    ),
  )
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      { name: 'conversation.chat.node', key: 'external-tool', locale: NS },
      ExternalToolView,
    ),
  )
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      { name: 'conversation.chat.node', key: 'external-plan', locale: NS },
      ExternalPlanView,
    ),
  )
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      { name: 'conversation.chat.node', key: 'external-notice', locale: NS },
      ExternalNoticeView,
    ),
  )

  /* Session-header badge + runtime config modal (session scope). */
  ctx.slots.inject('conversation.session.header.actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.actions',
        id: 'external-agent',
        order: 30,
        locale: NS,
        inject: () => face,
      },
      ExternalSessionBadge,
    ),
  )
  ctx.slots.inject('conversation.session.header.actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.actions',
        id: 'external-agent-child',
        order: 31,
        locale: NS,
        inject: () => face,
      },
      HarnessChildBadge,
    ),
  )

  ctx.slots.inject('conversation.input.model.options', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.model.options',
        id: SUBAGENT_PANE,
        order: -10, // Before agent-team (default order 0).
        locale: NS,
        inject: () => face,
      },
      NativeSubagentsOption,
    ),
  )

  ctx.slots.inject('conversation.input.model.pane', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.model.pane',
        key: SUBAGENT_PANE,
        locale: NS,
        inject: () => face,
      },
      NativeSubagentsPane,
    ),
  )

  /* Composer mode picker: harness-owned modes replace the native-only
   * permission/plan chips for external sessions. */
  ctx.slots.inject('conversation.input.left', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.left',
        id: 'external-agent-mode',
        order: -1000,
        locale: NS,
        inject: () => face,
      },
      ExternalModeSelect,
    ),
  )

  /* Composer dock: navigation effects plus compact handoff errors. */
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'external-agent',
        order: 20,
        locale: NS,
        inject: () => face,
      },
      ExternalRuntimeDock,
    ),
  )

  /* Settings section: GUI lifecycle for external runtimes. */
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'external-runtimes',
        order: 40,
        // The nav label is a thunk so it follows the active locale without
        // re-registering; the shell renders the section title from it.
        label: () => ctx.locale.bind(NS)('runtimes.nav'),
        locale: NS,
        inject: () => face,
      },
      RuntimeSettingsSection,
    ),
  )
  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      { name: 'settings.section.icon', id: 'external-runtimes', order: 40 },
      RuntimeSectionIcon,
    ),
  )
}
