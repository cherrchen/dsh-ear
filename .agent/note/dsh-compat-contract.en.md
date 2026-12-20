<div align="center">

# Agent Note: The DSH Compatibility Contract

[中文](./dsh-compat-contract.md) | English

</div>

This repository turned "which upstream releases this plugin supports" into a code contract. This note records the pitfalls a future Agent is most likely to hit.

## Single source of truth

`SUPPORTED_DSH_RELEASES` in `packages/plugin/src/compat/dsh-version.ts`. It, every `@deepseek-ai/dsh*` entry in `peerDependencies` (an `a || b` exact-version or), the `devDependencies` development pin, and the actually installed tree in `node_modules` must **agree in all four places**; `pnpm compat:check` (`packages/plugin/scripts/check-dsh-compat.mjs`) fails on any drift, and CI runs it before lint.

## How the gate affects tests

`dsh-ear-compat` is the first row in `packages/plugin/cordis.patch.yml`; the `dsh-ear-service` row carries `inject: ['externalAgentRuntimeCompat']`. Cordis will not start a row whose injected service is missing — so on a refused verdict the service row does not exist and the composition degrades to "plugin not installed". In a spec, `await mountCompat(ctx)` (`packages/plugin/test/support/compat.ts`) must run before mounting a gated row, otherwise you get the misleading `ctx.get('…') is undefined` — that is the gate working, not a bug.

## Adapter-layer rules

- Version differences live only in `packages/plugin/src/compat/`; business code makes no version checks.
- Probe **structure**, never version strings: which export exists, whether the return is thenable, which method name is present.
- Optional packages come in two classes: `RUNTIME_OPTIONAL_PACKAGES` (packages this plugin actually `import()`s at run time — a copy inside the checkout's private tree still testifies) and `HOST_SERVICE_PACKAGES` (consumed only as host-mounted services/types — only a copy outside that tree testifies; under the workspace the dev copies resolve into the root `node_modules/.pnpm` store, and the boundary is the repo root found by walking up to `pnpm-workspace.yaml`). Letting a host-service package testify wrongly makes a `link:` install read this repo's own devDependencies as the host's release and verdict a coherent host as `mixed`.
- Optional peers are consumed through dynamic `import()` only, never a static value import; "package absent" and "package present but failed to evaluate" are different diagnoses and must not be collapsed.

## Lessons of the 0.3.0 migration (2026-12-20, ADR-0013)

- **The Session lifecycle seam moved wholesale**: `SessionPreparation` / `appendPluginRecord` / `pluginRecordOf` live in `@deepseek-ai/dsh-session-store`; `sessions.prepare` is now `prepare(data, { mode })`, with `data` from `ctx.sessionData.create/open` (`@deepseek-ai/dsh-session-data`). Write ownership, stored-log reading, and crash repair (appending the interrupted closers) are all internal to `sessionData.open(write)` — never call `interruptedTurnClosers` yourself; `data.flush()` must happen before `sessions.enter` (after entry the persistence backend consumes live events directly, and flushing duplicates them).
- **Inbox claims settle at `step/start`**: a session that writes `turn/start` without `step/start` re-drives its queued input after crash recovery, and the claim of an unopened step closed by repair must be restored explicitly (`restoreInterruptedClaims`) or the input is swallowed. When touching inbox/turn logic, mirror the upstream `dsh-agent` inbox projection semantics.
- **`this.ctx` inside a Remote method can be the caller's shadow**: Typert call-derived Contexts shadow the injection surface (the upstream comment always said so; the 0.3.0 composition actually hits it as `gateway/internal`). Methods that reach host services must use the **construction-time** context (this repo's pattern: `private readonly hostCtx`), never `this.ctx`.
- **`dsh-session-store` / `dsh-session-data` are required packages since 0.3.0** (`REQUIRED_CORE_PACKAGES`): absence verdicts `incomplete`; both must move with the peers and the dev pin in every promotion.
- **The persistence backend moves the other way, down to optional**: since 0.3.0 the service injects `sessionData` rather than `sessionPersistence` — a composition without a backend is a legal memory-only mode (creation works, resume fails closed), so `dsh-session-persistence` moves from `REQUIRED_CORE_PACKAGES` into the optional/host-service lists. When classifying a package, look at **how it is consumed** (injected/queried host service vs structurally indispensable), never at the previous classification.
- **Cold-read list projection values are cache-backed and stale-tolerant**: the zero-I/O cold read in `sessionQuery.list` serves exactly the last checkpoint row the `session-projection-cache` happened to persist — every write path (including the three mandatory write points: creation, `turn/end`, disposal) is fail-soft, and a missing row falls back to `blank ?? false`. The same log can therefore list as `blank` true or false depending on host timing; that is not a regression. Tests asserting projection semantics must go through the **exact read path** (`sc.projections` / observation, which folds the log itself with the cache as a mere fold shortcut), never the cold-list row; live sessions' list rows fold the in-memory log exactly and are unaffected.
- **The browser launch-token entry moved to the `webserver/entry-url` collector**: `connection.authenticatedUrl` is retired in 0.3.0; the launch URL is contributed through that event by `dsh-host-authentication-token` (label `dsh web`), and opening `<origin>/?token=…` lets the index route trade the token for the signed session cookie and redirect. Any test or script that must enter the web app "like a browser" mints the URL through this collector (see `appUrl` in `tests/e2e/support.ts`) — do not look for a `connection` service.
- **`turn.ended` is guaranteed only for a turn that actually started**: an input that is queued but never starts — in the lazy re-attach window the driver submits before the attach completes, the core runtime answers `disposition: 'queued'` (no `turnId`) and drains only after the attach — is discarded outright by the dispose-time `cancel({ clearQueue: true })` and **never emits `turn.ended`**; waiting for it unconditionally in a dispose path deadlocks the teardown (the host process never exits, e2e force-kills at 600s). The correct split: wait when the receipt carries a `turnId` (started) or the runtime state is `running` — upstream `finishTurn` is the single emission point for every started turn, covering cancel, completion, failure and process exit — otherwise escape with `cancelled` and close the phantom `turn/start` (written optimistically at submit time) as aborted, which is exactly what happened to the input. Companion semantics: the runtime state `starting` means **attach in flight** (session-level), not a turn starting — do not read it literally; a turn's abort cause belongs to the host turn and must be recorded while the host turn is open, never gated on the runtime state. The test-side companion lesson: when the reopened history already renders the same text, `.last()` matches the old node instantly and the assertion passes vacuously, so the shutdown always races the lazy re-attach — wait for the nth rendering that only the new turn produces (`.nth(1)`). Known residual edge (unfixed): a non-dispose user cancel landing in the same attach window that discards the runtime queue leaves the driver waiting for a turn end that likewise never arrives — the fix direction is the same (escape, plus cancel must reach every non-terminal state), but widening cancel semantics is a broad change reserved for a dedicated follow-up.

## The upgrade lane

`upgrade.yml` runs the full matrix weekly on a candidate release under `DSH_EAR_COMPAT=warn`:

- **The upgrade lane is its only legitimate caller.** Production deployments, user-facing docs, and making a red check go away are not.
- `warn` relaxes `unsupported` only; `mixed` and `incomplete` remain fail-closed.
- A green run is evidence a candidate _could_ be supported, never the authorization. Promotion means a human edits `SUPPORTED_DSH_RELEASES` + `peerDependencies` and lands it as a reviewed change.

Local reproduction: `node scripts/upgrade-dsh.mjs <version>` (repin) → `pnpm install --no-frozen-lockfile --config.minimumReleaseAge=0` → `DSH_EAR_COMPAT=warn pnpm verify:all` → restore with `git checkout -- package.json pnpm-workspace.yaml pnpm-lock.yaml`. **Careful**: the restore command reverts those three files to HEAD entirely — commit or stash any uncommitted manifest changes before running an upgrade probe.

## Quiet pitfalls

- **`pnpm verify:all` excludes `compat:check` on purpose**: the upgrade lane must run the full matrix on an unlisted release. CI runs it separately before lint; check contract integrity locally with `pnpm compat:check`.
- **`pnpm test` depends on `pnpm build`**: `packages/plugin/test/client-bundle.spec.ts` asserts the built `packages/plugin/lib/client.js` bytes; `lib/` is not in git, so a clean checkout must build first.
- **Cordis follows the dsh pin**: `upgrade-dsh.mjs` repoints the cordis dev pin to the exact floor the candidate `dsh` declares — two cordis copies in one tree break module-local Symbol identity and silently break tool scheduling.
- **The client anchor row mounts the bare package name**: `dsh-ear-client`'s `name` is `dsh-ear` (not a subpath) — the upstream client graph reads `dsh.client` only from bare-name rows. See [troubleshooting](../../docs/troubleshooting/client-bundle-not-in-boot-graph.md).
- **Restricted dependencies are registered separately**: upstream exports whose usage policy is restricted (currently only `appendPluginRecord`; see ADR-0007 and the ADR-0002 restricted-dependency list) may be called only inside the registered single module; the upgrade smoke must cover that path, and the fallback lives in the list.
