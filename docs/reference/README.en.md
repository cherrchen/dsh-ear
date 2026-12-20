<div align="center">

# Reference

[中文](./README.md) | English

</div>

## What Belongs Here

Stable reference material, such as:

- Configuration reference;
- API reference;
- Schemas;
- Protocols;
- File formats.

## What Does Not Belong Here

- Proposals or target designs;
- Brainstorming and scratch discussions;
- Development plans;
- Unsettled ideas.

Only established, relatively stable factual reference content belongs here.

## Current State

- [dsh-plugin-bundle.md](./dsh-plugin-bundle.md) — the mechanism of an out-of-tree DSH plugin: manifest declarations, the three patch rows, client-graph discovery, browser artifact shape, the compatibility gate, and build outputs.
- [dsh-upstream-seams.md](./dsh-upstream-seams.md) (Chinese only) — investigation of DSH upstream seams (Agent/Session/Controller/persistence/UI extension points); the M0 baseline was `0.2.2-rc.5`, re-investigated against `0.3.0-rc.4` on 2026-12-20 (§9).
- [dsh-integration-api.md](./dsh-integration-api.md) (Chinese only) — the integration API fact memo (fully re-verified against `0.3.0-rc.4` on 2026-12-20): exact API facts and feasibility conclusions for the Agent contract, AgentLoop create/resume transactions, AgentRegistry, sessions/persistence, the session controller, plugin storage, and cold resume.
- [dsh-client-ui-seams.md](./dsh-client-ui-seams.md) (Chinese only) — the client UI seam reference (fully re-verified against `0.3.0-rc.4` on 2026-12-20): the web client timeline projection pipeline, plugin-record flow, exact facts on the ConversationNodeDefinition / chat keyed slot / session projection / approval waterfall seams, feasibility classification, and the landed design.
- [agent-compatibility-matrix.md](./agent-compatibility-matrix.md) (Chinese only) — the real-agent compatibility matrix of the external agent runtime (per-capability verification status for ACP probe/create/prompt/cancel/resume/close).
- [public-api.md](./public-api.md) (Chinese only) — the public API reference: package exports, the `ctx.externalAgentRuntime` / `ctx.externalAgentDsh` services, the `externalAgentRuntime` Remote namespace, key contract types, and the full error-code table (hand-maintained; source wins on conflict).
- [upstream-proposals.md](./upstream-proposals.md) (Chinese only) — draft minimal upstream proposals for identified DSH gaps (durable session ownership marker, ignorable event declaration); submission is the maintainer's call.

## Naming Convention

Use lowercase kebab-case, for example:

```text
<topic>.md
```
