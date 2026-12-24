<div align="center">

# DSH External Agent Runtime (dsh-ear)

[中文](./README.md) | English

</div>

## Overview

The **DSH External Agent Runtime Framework**: a hexagonal, protocol-agnostic runtime that hosts external agent harnesses such as Codex, Claude Code, Devin, and OpenCode inside DeepSeek Harness (DSH) over ACP. M0–M6 are implemented and verified against a real host, browser E2E, and the packed artifact: Runtime Core (session lifecycle / input dispatch / tool authority), the Generic ACP Adapter, the DSH Integration Adapter, the MCP tool bridge, native-UI projection, and delivery hardening. The real-agent verification boundary lives in the [compatibility matrix](./docs/reference/agent-compatibility-matrix.md); progress lives in the [roadmap ledger](./docs/roadmap/README.en.md).

- **Workspace topology**: `packages/contracts` (pure TS public types, zero runtime deps), `packages/core` (domain/application/ports, depends only on contracts), and `packages/testing` (test doubles) are private packages; `packages/adapter-acp` (Generic ACP Adapter), `packages/adapter-dsh` (DSH Integration Adapter, depends only on contracts+core), and `packages/tool-bridge-mcp` (session-scoped MCP endpoints: loopback HTTP + stdio proxy) are internal packages; `packages/plugin` (`dsh-ear`) is the only publishable package — the DSH composition root;
- **Host/browser split build**: tsdown emits the host ESM and the browser closure factory while tsc emits both declaration sets;
- **Compatibility code contract**: an exact-version allowlist (currently `0.3.0` rc.1–rc.5), `unsupported` / `mixed` / `incomplete` verdicts, and an upgrade lane;
- **Architecture boundary gate**: `pnpm arch:check` validates inter-package import rules and dependency declarations with the TypeScript compiler API;
- **Full verification chain**: format, lint, typecheck, arch:check, build, test(+coverage), composition smoke, pack gate, and docs check.

## Requirements

**As a plugin user**: one of the DSH versions below (exact match, not a range). `dsh plugin` handles installation; no local Node toolchain is needed.

| DSH line | Supported versions                                                   |
| -------- | -------------------------------------------------------------------- |
| `0.3.0`  | `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5` |

**For source development**: Node.js `^24.22.3 || >=26.13.1`, pnpm `11.25.0` (corepack recommended); the development DSH pin is `0.3.0-rc.5`.

## Quick start

```sh
git clone https://github.com/cherrchen/dsh-ear.git
cd dsh-ear
export CI=true
pnpm install
pnpm verify:all
```

`pnpm verify:all` runs lint, format:check, typecheck, arch:check, build, test:coverage, coverage:check, the composition smoke, the pack gate, the packed smoke, and the docs check in order. The first run needs npm registry access.

## Repository layout

```text
.
├── packages/
│   ├── contracts/    @dsh-ear/contracts — pure TS public types, zero runtime deps
│   ├── core/         @dsh-ear/core — domain/application/ports, depends only on contracts
│   ├── testing/      @dsh-ear/testing — test doubles
│   ├── adapter-acp/  @dsh-ear/adapter-acp — Generic ACP Adapter (ACP v1 transport/projection/sessions)
│   ├── adapter-dsh/  @dsh-ear/adapter-dsh — DSH Integration Adapter (ExternalAgent, create/resume transactions, fail-closed veto, approval bridge, session projection)
│   ├── tool-bridge-mcp/ @dsh-ear/tool-bridge-mcp — session-scoped MCP endpoints (loopback HTTP + stdio proxy, Bearer auth)
│   └── plugin/       dsh-ear — the only publishable package: the DSH composition root
│       ├── src/                  compat gate, host service half, client graph anchor, runtime composition root
│       ├── test/                 compat verdicts, patch invariants, client artifact shape, service composition
│       ├── scripts/              smoke, compat check, pack gate
│       └── cordis.patch.yml      composition patch (compat / service / client rows)
├── tests/architecture/            negative fixtures for the boundary checker plus a positive test on this repo
├── tests/integration/             real-DSH-host integration lane (opt-in: pnpm test:host)
├── tests/e2e/                     browser E2E lane (opt-in: pnpm test:e2e, Playwright + real web profile)
├── tests/protocol-replay/         ACP protocol replay snapshots (redacted recordings + secret-scan audit)
├── examples/tool-contributor/     third-party plugin example: contributes tools via the Tool Contribution API
├── scripts/                       arch:check, coverage:check, docs check, version/upgrade/release scripts
└── docs/                          roadmap, requirements, architecture, ADRs, plans, dev workflow, guides, reference, troubleshooting
```

Internal packages are consumed as TypeScript source via `workspace:*`; `packages/plugin`'s tsdown inlines `@dsh-ear/*` into the artifact while keeping `@deepseek-ai/*` and cordis external — the published tarball never references `@dsh-ear/*` (`pack:check` asserts this).

## Install and verify the composition

Install into a DSH runtime and inspect the composition:

```sh
dsh plugin --profile web add dsh-ear
dsh --profile web --dump-config | grep -A4 'dsh-ear'
```

Expected output:

```text
# == dsh-ear
- id: dsh-ear-compat
  name: 'dsh-ear/compat'
- id: dsh-ear-service
  name: 'dsh-ear/service'
- id: dsh-ear-client
  name: 'dsh-ear'
```

`dsh-ear-compat` is the boot gate (it provides the `externalAgentRuntimeCompat` service), `dsh-ear-service` is the host half (it injects that service, so it never starts when the gate refuses), and `dsh-ear-client` is mounted at the bare package name — the only anchor the web client-module scan reads `dsh.client` declarations from.

After installing, register or auto-detect external harnesses in Settings → "External Harness" (or declare them statically under `config.agents` on the service row), then create sessions through the native "New chat" flow by picking `<harness>/<model>` in the native model picker — the full steps, per-agent verified config examples, and the verification checklist live in [Installation and configuration](./docs/guide/installation.md) and [Using external agents](./docs/guide/using-external-agents.md).

> [!TIP]
> When `dsh` is not on PATH (for example when running DSH from a source checkout), replace `dsh` with `pnpm dsh`.

## Development commands

```sh
pnpm compat:check       # allowlist / peers / dev pin / installed tree agree
pnpm lint               # oxlint
pnpm format:check       # prettier --check (pnpm format rewrites everything)
pnpm typecheck          # every workspace package + tests/ + scripts/
pnpm arch:check         # inter-package import boundaries, declared deps, cycle detection
pnpm build              # declarations + tsdown bundle (host ESM + browser client)
pnpm test               # vitest projects: each package's test/ + tests/architecture/ + tests/protocol-replay/
pnpm test:host          # real-DSH-host integration lane (opt-in; run pnpm build first)
pnpm test:e2e           # browser E2E lane (opt-in; Playwright + real web profile)
pnpm test:coverage      # same, plus coverage/coverage-summary.json
pnpm coverage:check     # non-regression gate against coverage-baseline.json
pnpm smoke              # smoke:compose, real dsh plugin add + --dump-config
pnpm pack:check         # tarball members, exports targets, patch-referenced modules, zero @dsh-ear refs
pnpm smoke:packed       # rerun the composition smoke against the packed artifact
pnpm docs:check         # documentation structure check
pnpm verify:all         # the full chain above except compat:check
```

`pnpm test` must run after `pnpm build`: `packages/plugin/test/client-bundle.spec.ts` asserts the **built artifact** `lib/client.js`; `lib/` is not committed, so a clean checkout has no bytes to assert.

## Contributing

1. Read [`AGENTS.md`](./AGENTS.md) (repository-wide rules) and the [development workflow](./docs/development/plugin-development-workflow.md) first.
2. Branch from `main`; commit messages follow conventional commits.
3. Before a PR, everything must pass locally: `pnpm verify:all`, `pnpm compat:check`, `pnpm docs:check`.
4. Behavior-affecting changes update the matching `docs/` pages in the same change; keep the READMEs bilingual; record trade-offs as ADRs.
5. Hard constraint: **never modify any package in the upstream repository (deepseek-harness)**.

## Known limitations

- When the plugin is not loaded (uninstalled or refused by the compat gate), the native factory can resume an external session — a known upstream gap; see the draft proposal in [upstream-proposals.md](./docs/reference/upstream-proposals.md). The security audit and residual risks live in [security-audit.md](./docs/development/security-audit.md).
- The native model picker no longer always refuses external sessions: picking a native model opens a new native session in the same workspace and navigates to it, while picking another harness's model opens a new external session for that harness; the current session stays in history and virtual models never become the deployment default. Models and reasoning levels are discovered from the harness and chosen in the native picker, and the harness remains the authority for its own model/mode configuration.
- Real-agent verification covers macOS arm64 only: Devin / OpenCode are VERIFIED at the ACP layer and for G4 tool calls, Antigravity is VERIFIED for launch/session (G4 BLOCKED by exhausted model quota); Codex / Claude Code / ZCode / Kimi / MiniMax / Gemini are unverified (not installed), and Windows / Linux are `NOT VERIFIED` across the board — per-item status in the [compatibility matrix](./docs/reference/agent-compatibility-matrix.md).
- The support matrix is an exact-version allowlist: when the host version is not listed, or core packages are mixed across versions, the gated service rows **do not start** and the composition degrades to "plugin not installed" ([ADR-0001](./docs/decisions/ADR-0001-dsh-compat-contract.md)).
- Upstream seams carry no semver promise: the upgrade lane only produces evidence about a candidate; promoting the matrix is a human decision.

## Documentation

- [Changelog](./CHANGELOG.md)
- [Roadmap and progress ledger](./docs/roadmap/README.md)
- [User guide](./docs/guide/README.md) ([installation & configuration](./docs/guide/installation.md) · [using external agents](./docs/guide/using-external-agents.md) · [tool contribution](./docs/guide/tool-contribution.md) · [plugin developer](./docs/guide/plugin-developer.md); Chinese)
- [Public API reference](./docs/reference/public-api.md) (Chinese) · [agent compatibility matrix](./docs/reference/agent-compatibility-matrix.md) (Chinese) · [security audit](./docs/development/security-audit.md) (Chinese)
- [Product definition](./docs/requirements/product-definition.md)
- [DSH plugin bundle reference](./docs/reference/dsh-plugin-bundle.md)
- [Architecture Decision Records](./docs/decisions/README.md)
- [Plans](./docs/plans/README.md)
- [Development workflow](./docs/development/plugin-development-workflow.md)
- [Troubleshooting](./docs/troubleshooting/README.md)

Repository-wide rules for coding agents live in [`AGENTS.md`](./AGENTS.md).

## License

[MIT](./LICENSE)
