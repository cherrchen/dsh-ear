<div align="center">

# Troubleshooting

[中文](./README.md) | English

</div>

## What Belongs Here

Verified problem-solving experience with recurring value. Each entry typically includes:

- Symptoms;
- Root cause;
- Diagnostics;
- Verified solution.

## What Does Not Belong Here

Do not log every one-off error.

Only issues that are expected to recur and are costly to diagnose are worth recording.

## Current State

- [The client bundle never enters the web boot graph: the bundle patch only mounts subpath rows](./client-bundle-not-in-boot-graph.md) — root cause and fix for a silently missing browser half.
- [The DSH release is not on the support matrix](./unsupported-dsh-release.md) — the `unsupported` / `mixed` / `incomplete` verdicts, why plugin rows do not start, and the manual promotion flow for a new release.
- [Host-lane restart flake: process-global fail-loud handlers surviving across boots](./host-restart-flake-fail-loud-handlers.md) — the full causal chain behind the intermittent Linux CI restart failure and the test-support fix. (Chinese only)
- [Desktop plugin enable fails: ENOENT lstat `profiles/*/node_modules/.pnpm/...`](./desktop-plugin-enable-enoent-pnpm-path.md) — a `link:` install leaks the workspace pnpm virtual-store path into the desktop profile; install the packed tarball instead. (Chinese only)
- [New Session fails: `dsh-scope: scope key is already bound to a parent`](./new-session-fails-scope-key-already-bound.md) — a blank external session is probed as a reusable blank; the preset-free refusal escapes as a raw scope error and is now translated to `agent-preset/locked`. (Chinese only)
- [New Session reports `domain 'dsh_ear' is closed` after a plugin reload](./new-session-closed-domain.md) — a stale blank-session reuse guard reads a closed binding store. (Chinese only)

## Naming Convention

Use lowercase kebab-case, for example:

```text
<symptom-or-topic>.md
```
