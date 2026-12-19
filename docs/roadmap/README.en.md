<div align="center">

# Roadmap & Progress Ledger

[中文](./README.md) | English

</div>

This directory is the **Single Source of Truth** for cross-version roadmaps, milestone status, version numbering conventions, and release state.

- Implementation plans for individual tasks (`active/` while in progress → moved to `completed/` once finished) live in [`docs/plans/`](../plans/README.md); cross-version roadmaps or progress ledgers must never be maintained there.
- User-visible changes for each released version live in [`CHANGELOG.md`](../../CHANGELOG.md) (English counterpart: [`CHANGELOG.en.md`](../../CHANGELOG.en.md)).
- Requirements live in [Product definition](../requirements/product-definition.md), bundle mechanics in [DSH plugin bundle reference](../reference/dsh-plugin-bundle.md), and the compatibility contract in [ADR-0001](../decisions/ADR-0001-dsh-compat-contract.md).

## Progress Ledger

| Stage              | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                  | Status                     | Release              | Plan                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------- |
| Initialization     | Bundle skeleton (`compat`/`service`/`client-anchor` three rows), compatibility contract, host/client build, tests, composition smoke, pack gate, lefthook, CI/release/upgrade/diag workflows, `docs/` system, bilingual README/CHANGELOG, derived-project rename checklist                                                                                                                                                             | Completed (2026-10-20)     | Released in `v0.0.1` | [2026-10-20-dsh-plugin-scaffold.md](../plans/completed/2026-10-20-dsh-plugin-scaffold.md)                       |
| Derivation         | Downstream adopters replace placeholder behavior (`src/service.ts`, `src/client/index.ts`) and rename identifiers per README                                                                                                                                                                                                                                                                                                           | Out of scope for this repo | —                    | —                                                                                                               |
| Runtime            | DSH External Agent Runtime (`dsh-ear`): monorepo restructure, public contracts & ports, Runtime Core (session lifecycle / input dispatch / tool authority), Test Adapter, Generic ACP Adapter, DSH Integration Adapter, contract & security tests; milestones M0–M6                                                                                                                                                                    | MVP complete               | Released in `v0.0.1` | [2026-12-11-external-agent-runtime-initial.md](../plans/completed/2026-12-11-external-agent-runtime-initial.md) |
| Native integration | Phase A stabilization (release recovery, host-restart flake, concurrency/resource tests, ADR-0010 environment policy accepted: minimal by default) + Phase B native session integration: virtual model routing, blank native-session promotion, model/reasoning discovery, cross-boundary model handoff, the GUI harness registry (native settings UI, known-harness detection), entry consolidation, and legacy-session compatibility | Completed (2026-12-19)     | Released in `v0.0.2` | [2026-12-13-native-session-integration.md](../plans/completed/2026-12-13-native-session-integration.md)         |

See the [review and release plan](../plans/completed/2026-12-12-release-review.md).

## Numbering & Milestone Discipline

- **Scaffold repository state**: This repository has transitioned from scaffold to the DSH External Agent Runtime Framework product repository; milestones M0–M6 are tracked in the [implementation plan](../plans/completed/2026-12-11-external-agent-runtime-initial.md), and release state lives in this table.
- **Resetting in derived projects**: When deriving a real plugin from this scaffold, reset this ledger and numbering convention to match your product roadmap, and create per-task plans in `docs/plans/active/YYYY-MM-DD-*.md` (moving them to `docs/plans/completed/` once done).
- **Release synchronization**: Releases are tag-triggered (`pnpm release <kind> --tag`). Before tagging, update the release state in this table from "Unreleased" to "Released in `vX.Y.Z`" alongside `CHANGELOG.md` / `CHANGELOG.en.md` (see the [release workflow](../development/release-workflow.md)).
