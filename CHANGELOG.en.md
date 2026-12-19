<div align="center">

# Changelog

[中文](./CHANGELOG.md) | English

</div>

This file records the user-visible changes of every **released** version.

- Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).
- Installation, supported upstream runtimes, and known limitations are in the [README](./README.en.md).
- Per-release implementation evidence, numbering, and release state live in the [roadmap progress ledger](./docs/roadmap/README.en.md#progress-ledger); GitHub Release bodies are generated from commit history by `scripts/release-notes.mjs` and are the complete raw list beyond this file.

## [0.0.2] - 2026-12-19

### Breaking Changes

- Harness process environments now default to `minimal`: they no longer implicitly inherit the full host environment. A harness receives only system base variables, the values of variables explicitly named in `passEnv`, and `env` values. Deployments that relied on implicit host variables must add them to `passEnv` or explicitly set `envPolicy: inherit`.
- The standalone "New external session" GUI entry has been removed; external sessions are now created through the native "New chat" flow and native model picker. The `createExternalSession` Remote method remains for compatibility and automation.

### Added

- **Native session integration**: models of enabled harnesses appear as `<harness>/<model>` in the native model picker. Picking one in a blank native session creates and navigates to an external session; native composer, queueing, stop, history replay, and host-restart resume keep DSH session semantics, and virtual labels never overwrite the deployment default model.
- **GUI harness registry**: Settings → "External Harness" can detect known harnesses (Devin, OpenCode, Antigravity, Gemini CLI, Claude Code, Codex), add/edit/delete/enable/disable entries, probe connections, and configure advanced environment settings. GUI entries persist on the host, and environment variable values never enter the browser.
- **Model and reasoning discovery**: registration can read model catalogs and reasoning levels from the harness's ACP `model` / `thought_level` config options. Reasoning levels appear in the native picker's Effort row, and changing the model or effort within the same harness writes back to that harness.
- **Cross-boundary model handoff**: picking a native model or another harness's model inside an external session opens the appropriate new session and navigates to it; the current external session remains in history.
- **Native session UI**: external sessions use a harness badge, runtime status dot, configuration entry, composer mode chip, and native-style reasoning/plan/tool/command nodes; enum options in the configuration dialog use DSH-native Button + Menu controls.

### Changed

- The "External Harness" settings page now follows the native DSH settings interface: models and reasoning levels are read-only, while environment policy, pass-through variables, and `KEY=VALUE` entries live under advanced settings; rows keep enable/edit/delete actions, and the header provides Refresh and Add.
- Deleting a harness is no longer blocked by existing sessions. Deletion removes only the launch definition and virtual model routing; existing sessions continue for the current host run, cannot resume after a host restart, and keep their history.
- The timeline now follows the native process-row language more closely: collapsed plan rows show `Plan · n/m` and expand into a details card; collapsed command rows stay single-line with an ellipsis while the full command appears in a terminal or IN/OUT card; collapsed reasoning summaries use an ellipsis.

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

[0.0.2]: https://github.com/cherrchen/dsh-ear/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/cherrchen/dsh-ear/releases/tag/v0.0.1
