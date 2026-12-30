<div align="center">

# Plans

[中文](./README.md) | English

</div>

## What Belongs Here

Implementation designs and execution plans for **individual, concrete tasks** only, such as:

- A single feature;
- A module refactor;
- A migration;
- An architectural change.

## Directory Layout

```text
active/     per-task plans that are in progress or not yet started
completed/  completed and archived per-task plans
```

Once a task is finished and verified, move its plan from `active/` to `completed/`:

```text
active/
→
completed/
```

Plans with long-term reference value should not be deleted.

## What Does Not Belong Here

- **Cross-version roadmaps, milestone schedules, or progress ledgers** (the Single Source of Truth is [`../roadmap/README.md`](../roadmap/README.md); never maintain them under `docs/plans/`);
- Scratch TODOs for small tasks;
- Abandoned drafts with no reference value (just delete those);
- Formal design documents (goes to `../architecture/`, or use `../../.agent/templates/design.md`).

## Current State

active: none.

completed:

- [2026-12-26-model-transition-and-subagents.md](./completed/2026-12-26-model-transition-and-subagents.md) — Model reversion fix and both kinds of subagent integration
- [2026-12-24-runtime-bridge.md](./completed/2026-12-24-runtime-bridge.md) — Runtime Bridge, native session switching and DSH rc.5 adaptation

- [2026-12-20-dsh-0-3-0-adaptation.md](./completed/2026-12-20-dsh-0-3-0-adaptation.md) — DSH baseline migration `0.2.2-rc.5` → `0.3.0` rc.1–rc.4: Session Data/Store lifecycle transaction rewrite, inbox claim settlement, cordis `~4.2` (ADR-0013)
- [2026-12-13-external-harness-settings-and-model-selection.md](./completed/2026-12-13-external-harness-settings-and-model-selection.md) — External Harness settings redesign, model/reasoning discovery, and cross-boundary handoff
- [2026-12-13-native-session-polish.md](./completed/2026-12-13-native-session-polish.md) — Native Session experience fixes: blank external session vs New Session conflict and mode-label naming
- [2026-12-13-native-session-integration.md](./completed/2026-12-13-native-session-integration.md) — EAR native session integration (Phase A stabilization → Phase B native integration)
- [2026-12-12-release-review.md](./completed/2026-12-12-release-review.md) — MVP code review and release rehearsal
- [2026-12-11-external-agent-runtime-initial.md](./completed/2026-12-11-external-agent-runtime-initial.md) — Initial runtime implementation
- [2026-10-20-dsh-plugin-scaffold.md](./completed/2026-10-20-dsh-plugin-scaffold.md) — DSH plugin scaffold initialization implementation plan (release status, numbering, and milestones live in the [roadmap](../roadmap/README.md)).

## Naming Convention

Use lowercase kebab-case, for example:

```text
YYYY-MM-DD-<short-title>.md
```

See the `.agent/templates/plan.md` template.
