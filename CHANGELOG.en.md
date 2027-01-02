<div align="center">

# Changelog

[中文](./CHANGELOG.md) | English

</div>

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- An external main agent can delegate to native DSH subagents. When enabled, the harness gets three tools to start, query and cancel them. The subagents use DSH's own model and permissions, and you can watch, stop and continue them on the native subagent page. Off by default; enable it per harness for new sessions, or per session in the session configuration dialog.
- Child sessions that a harness creates and exposes through ACP Subagents appear in the native subagent panel as read-only pages with their source, state and own output, including nested ones. A Stop button appears only when the harness advertises cancellation. Harnesses that expose no child sessions are unaffected.

### Changed

- Virtual models are refused as the deployment default at the write, instead of being saved and then restored.
- Tool, reasoning, plan, and subagent rows now look like the native ones: single-line collapsed rows, clickable file-path summaries, and subagent tasks with state badges in a details card.
- Stopping a turn no longer draws a bordered notice: a quiet "Stopped" tag continues the partial reply, and unfinished tool rows read stopped.
- Turn failures and limits show once — through the native turn row, with no duplicated error rows.

### Fixed

- Fixed a `domain 'dsh_ear' is closed` error when starting a new chat in a workspace with a blank session after reloading the plugin.
- The model picker no longer briefly reverts to the default model when switching from a native model to an external harness model.
- A failed switch rolls the model back once and shows the reason above the composer. Previously it was only logged.
- You can send messages again after switching back to a native model during a second attempt to open an external model from the same blank session.
- Child session announcements and output sent before session creation finishes are preserved. Reconnecting no longer duplicates existing child history.

## [0.0.4] - 2026-12-25

### Added

- Runtime Bridge negotiates session instructions in append mode with supporting harnesses. Resume checks the version and persists only the version marker.
- Execution boundaries and nonblocking `requestCancel` distinguish confirmed cancellation from an unknown outcome in snapshots and turn-end events. New tool executions are denied during cancellation.
- `prepareTools` can publish tools before the native connection opens. The reserved `manageCache` API currently returns `UNSUPPORTED`.
- Codex and Claude ACP entry points can be resolved from optional plugin dependencies. Launch definitions remain stable and are resolved again at startup. Added the `dsh-ear/contracts` type export.

### Changed

- The exact DSH support matrix now includes `0.3.0-rc.5`, which is also the development pin.
- Native model switching uses a unified session redirect to carry unsent drafts. Cross-harness switches preserve the source external session.

### Fixed

- Fixed races and draft loss during session promotion and switching. Failed target creation preserves the source session.
- Fixed execution state and tool authorization boundaries during cancellation, disconnect and resume so an unconfirmed end is never reported as confirmed.

## [0.0.3] - 2026-12-21

### Changed

- **Breaking change**: The DSH support matrix is now the exact versions `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, and `0.3.0-rc.4`; `0.2.2-rc.5` has been removed. A host still on DSH 0.2.x rejects the upgraded plugin at the compatibility gate; upgrade DSH to `0.3.0` first or keep using the previous plugin release. Persisted external-session logs need no migration.
- **Breaking change**: Developing from source now requires Node.js `^24.22.3 || >=26.13.1`, with a Cordis baseline of `~4.2.0`; the DSH development pin is `0.3.0-rc.4`.

### Fixed

- Host shutdown no longer hangs when it lands in the lazy re-attach window and an input has been queued but its turn has never started. Shutdown no longer waits for a `turn.ended` that cannot occur; the unstarted turn closes as `aborted` with reason `disposed`.
- Under DSH 0.3.0, queued input whose claim belongs to an unopened `step` is returned to the queue when a crashed session is restored, instead of being lost.

## [0.0.2] - 2026-12-19

### Added

- **Native session integration**: models of enabled harnesses appear as `<harness>/<model>` in the native model picker. Picking one in a blank native session creates and navigates to an external session; native composer, queueing, stop, history replay, and host-restart resume keep DSH session semantics, and virtual labels never overwrite the deployment default model.
- **GUI harness registry**: Settings → "External Harness" can detect known harnesses (Devin, OpenCode, Antigravity, Gemini CLI, Claude Code, Codex), add/edit/delete/enable/disable entries, probe connections, and configure advanced environment settings. GUI entries persist on the host, and environment variable values never enter the browser.
- **Model and reasoning discovery**: registration can read model catalogs and reasoning levels from the harness's ACP `model` / `thought_level` config options. Reasoning levels appear in the native picker's Effort row, and changing the model or effort within the same harness writes back to that harness.
- **Cross-boundary model handoff**: picking a native model or another harness's model inside an external session opens the appropriate new session and navigates to it; the current external session remains in history.
- **Native session UI**: external sessions use a harness badge, runtime status dot, configuration entry, composer mode chip, and native-style reasoning/plan/tool/command nodes; enum options in the configuration dialog use DSH-native Button + Menu controls.

### Changed

- **Breaking change**: Harness process environments now default to `minimal`: they no longer implicitly inherit the full host environment. A harness receives only system base variables, the values of variables explicitly named in `passEnv`, and `env` values. Deployments that relied on implicit host variables must add them to `passEnv` or explicitly set `envPolicy: inherit`.
- The "External Harness" settings page now follows the native DSH settings interface: models and reasoning levels are read-only, while environment policy, pass-through variables, and `KEY=VALUE` entries live under advanced settings; rows keep enable/edit/delete actions, and the header provides Refresh and Add.
- Deleting a harness is no longer blocked by existing sessions. Deletion removes only the launch definition and virtual model routing; existing sessions continue for the current host run, cannot resume after a host restart, and keep their history.
- The timeline now follows the native process-row language more closely: collapsed plan rows show `Plan · n/m` and expand into a details card; collapsed command rows stay single-line with an ellipsis while the full command appears in a terminal or IN/OUT card; collapsed reasoning summaries use an ellipsis.

### Removed

- **Breaking change**: The standalone "New external session" GUI entry has been removed; external sessions are now created through the native "New chat" flow and native model picker. The `createExternalSession` Remote method remains for compatibility and automation.

### Fixed

- When the transport connection closes during a create/resume attach, the session is no longer published as idle; the plugin closes the orphaned harness session and fails closed instead of queueing input into a dead connection.
- The model catalog limit increased to 1000, covering the 185 model values reported by a real Devin harness; oversized catalogs and invalid model ids are now reported separately.
- Environment edits merge by variable name, so adding or updating one variable no longer drops other saved values.
- Plugin shutdown now waits for in-flight create/resume transactions and clears default-model restoration timers, reducing host restart and shutdown races.
- Clicking the native "New Session" action while a blank external session exists no longer exposes `scope key is already bound`; the host correctly creates a new native blank session.
- The native mode label in the session header no longer shows the `dsh-ear/external` subpath; the external-session badge shows the harness display name.

## [0.0.1] - 2026-12-12

### Added

- **First release of DSH External Agent Runtime (`dsh-ear`)**: a runtime framework and publishable plugin package that hosts external agent harnesses such as Codex, Claude Code, Devin, and OpenCode inside DeepSeek Harness (DSH) over ACP.
  - **Runtime Core** (`@dsh-ear/core`): protocol-agnostic session lifecycle, input dispatch, cancel/resume, and tool authority (`@dsh-ear/contracts` public types, `@dsh-ear/testing` test doubles).
  - **Generic ACP Adapter** (`@dsh-ear/adapter-acp`): ACP v1 transport, session/config/permission projection.
  - **DSH Integration Adapter** (`@dsh-ear/adapter-dsh`): external sessions published as native agents, fail-closed `agent/created` veto, an unregistered preset sentinel (second fail-closed layer for the plugin-absent window), the approval bridge (mapped onto the native ApprovalPanel, allow-once/reject-once only), and the `externalAgentRuntime` session projection.
  - **MCP tool bridge** (`@dsh-ear/tool-bridge-mcp`): session-scoped endpoints — loopback Streamable HTTP + stdio proxy, Bearer-authenticated.
  - **Publishable package `dsh-ear`** (`packages/plugin`): the compatibility gate (`externalAgentRuntimeCompat`), the host service row (`ctx.externalAgentRuntime`), the browser client-graph anchor (native-UI reuse: chat nodes, badge/config dialog/approval entry), and the `externalAgentRuntime` Remote namespace.
  - **Engineering & verification**: exact-version allowlist (currently `0.2.2-rc.5`), `unsupported`/`mixed`/`incomplete` verdicts, the upgrade lane, protocol-replay and real-agent validation (Devin / OpenCode / Antigravity fixture-level VERIFIED), the real-host integration lane, Playwright browser E2E, packed-artifact smoke, architecture boundary gates, and coverage floors.
- The repository evolved from a generic scaffold: the publishable package is `dsh-ear`, the repository is `github.com/cherrchen/dsh-ear`, the enforcement variable is `DSH_EAR_COMPAT`, and the record namespace is `plugin:dsh-ear/*`.

### Fixed

- The plugin now starts on a fresh installation without any configured agents.
- The browser agent picker now receives only display metadata. Launch arguments, environment variables and runtime options stay on the host.
- Concurrent restores share one agent. Permanent restore failures release idle waiters, and failed tool publication closes the new endpoint.

[Unreleased]: https://github.com/cherrchen/dsh-ear/compare/v0.0.4...HEAD
[0.0.4]: https://github.com/cherrchen/dsh-ear/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/cherrchen/dsh-ear/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/cherrchen/dsh-ear/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/cherrchen/dsh-ear/releases/tag/v0.0.1
