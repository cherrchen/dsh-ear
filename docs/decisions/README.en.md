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
- [ADR-0005-dsh-baseline-0-2-2-rc-5.md](./ADR-0005-dsh-baseline-0-2-2-rc-5.md) — DSH development baseline `0.2.2-rc.5`.
- [ADR-0006-zero-injection-session-scoped-tool-authority.md](./ADR-0006-zero-injection-session-scoped-tool-authority.md) — Zero injection by default and session-scoped tool authority.
- [ADR-0007-event-projection-and-durable-records.md](./ADR-0007-event-projection-and-durable-records.md) — Event projection and DSH durable records.
- [ADR-0008-third-party-dependencies.md](./ADR-0008-third-party-dependencies.md) — Third-party dependencies and reuse evaluation.
- [ADR-0009-native-session-integration.md](./ADR-0009-native-session-integration.md) — Native session integration (Phase B): virtual models as routing labels, promotion of blank native sessions to ExternalAgent sessions, same-runtime model mapping, the GUI runtime registry, and the B0 real-host probe evidence (Accepted; amends ADR-0004 decisions 3 and 5).
- [ADR-0010-harness-environment-inheritance.md](./ADR-0010-harness-environment-inheritance.md) — Harness process environment inheritance policy (Accepted; scheme C: `minimal` by default, old configs also minimal, `inherit` must be explicit). (Chinese only)

Do not create empty ADR files in advance; add one only when a real decision is made.

## Naming Convention

```text
ADR-0001-short-title.md
ADR-0002-short-title.md
```

Numbers increment; titles use lowercase kebab-case.
