<div align="center">

# Architecture Decision Records

[中文](./README.md) | English

</div>

## What Belongs Here

Architecture Decision Records (ADRs), capturing important architecture and engineering decisions:

- Context;
- Decision;
- Alternatives;
- Consequences.

## What Does Not Belong Here

- Discussions or proposals that have not become decisions;
- Day-to-day development plans (goes to `../plans/`).

## Current State

- [ADR-0001-dsh-compat-contract.md](./ADR-0001-dsh-compat-contract.md) — DSH compatibility as a code contract: an exact-version allowlist, the `dsh-ear-compat` startup gate, mixed installations failing loudly, the `packages/plugin/src/compat/` adapter layer, and an upgrade lane that never widens the matrix by itself (Accepted).
- [ADR-0002-upstream-coupling-policy.md](./ADR-0002-upstream-coupling-policy.md) — Upstream coupling policy: entry-point imports only, exact version pins, upgrade smoke tests, dynamic imports for optional peers (Accepted).
- [ADR-0003-hexagonal-monorepo-topology.md](./ADR-0003-hexagonal-monorepo-topology.md) — Hexagonal architecture and monorepo package topology.
- [ADR-0004-dsh-integration-plugin-owned-external-agent.md](./ADR-0004-dsh-integration-plugin-owned-external-agent.md) — Integrating DSH through a plugin-owned ExternalAgent without replacing the native Factory.
- [ADR-0005-dsh-baseline-0-2-2-rc-5.md](./ADR-0005-dsh-baseline-0-2-2-rc-5.md) — DSH development baseline `0.2.2-rc.5` (superseded by ADR-0013).
- [ADR-0006-zero-injection-session-scoped-tool-authority.md](./ADR-0006-zero-injection-session-scoped-tool-authority.md) — Zero injection by default and session-scoped tool authority.
- [ADR-0007-event-projection-and-durable-records.md](./ADR-0007-event-projection-and-durable-records.md) — Event projection and DSH durable records.
- [ADR-0008-third-party-dependencies.md](./ADR-0008-third-party-dependencies.md) — Third-party dependencies and reuse evaluation.
- [ADR-0009-native-session-integration.md](./ADR-0009-native-session-integration.md) — Native session integration (Phase B): virtual models as routing labels, promotion of blank native sessions to ExternalAgent sessions, same-runtime model mapping, the GUI runtime registry, and the B0 real-host probe evidence (Accepted; amends ADR-0004 decisions 3 and 5).
- [ADR-0010-harness-environment-inheritance.md](./ADR-0010-harness-environment-inheritance.md) — Harness process environment inheritance policy (Accepted; scheme C: `minimal` by default, old configs also minimal, `inherit` must be explicit). (Chinese only)
- [ADR-0011-cross-boundary-model-handoff.md](./ADR-0011-cross-boundary-model-handoff.md) — Cross-boundary model selection hands off to a new Session, harness reasoning levels reach the native picker, and model discovery reports without persisting (Accepted; amends ADR-0004 decision 5 and ADR-0009's model face). (Chinese only)
- [ADR-0012-deleting-harness-not-blocked-by-sessions.md](./ADR-0012-deleting-harness-not-blocked-by-sessions.md) — Deleting a GUI-registered harness is not blocked by existing sessions: only its launch definition and virtual provider route are removed, sessions are neither closed nor deleted, and they become unresumable after a Host restart (Accepted). (Chinese only)

- [ADR-0013-dsh-baseline-0-3-0.md](./ADR-0013-dsh-baseline-0-3-0.md) — DSH baseline migration to `0.3.0` rc.1–rc.4: the Session Data/Store lifecycle redesign, inbox claim settlement, cordis `~4.2`; `0.2.2-rc.5` is removed from the support matrix by explicit review (Accepted). (Chinese only)
- [ADR-0014-model-selection-settlement.md](./ADR-0014-model-selection-settlement.md) — Deferred settlement of model selections and refusing virtual defaults at the write (Proposed; amends ADR-0009 and ADR-0011). (Chinese only)
- [ADR-0015-native-subagent-delegation.md](./ADR-0015-native-subagent-delegation.md) — External main agents delegating to native DSH subagents (Proposed; amends ADR-0004 decision 4). (Chinese only)
- [ADR-0016-harness-owned-child-sessions.md](./ADR-0016-harness-owned-child-sessions.md) — Read-only native projection of harness child sessions (Proposed). (Chinese only)
- [ADR-0017](./ADR-0017-subagent-routing.md) — Subagent delegation and virtual model routing (Proposed, Chinese only).

Do not create empty ADR files in advance; add one only when a real decision is made.

## Naming Convention

```text
ADR-0001-short-title.md
ADR-0002-short-title.md
```

Numbers increment; titles use lowercase kebab-case.
