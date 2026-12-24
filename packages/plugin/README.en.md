<div align="center">

# dsh-ear

[中文](./README.md) | English

</div>

`dsh-ear` is the **publishable composition-root package** of the DSH External Agent Runtime Framework: it assembles the protocol-agnostic runtime core (`@dsh-ear/core`) into DeepSeek Harness (DSH) and mounts three rows through `cordis.patch.yml` — the compatibility gate, the host service, and the browser client anchor.

## What it is

- **Compatibility gate**: an exact-version allowlist (`SUPPORTED_DSH_RELEASES`, currently `0.3.0` rc.1–rc.5). When the installed DSH release is not listed, the gate row refuses to start and every row injecting `externalAgentRuntimeCompat` never mounts — the plugin degrades to "not installed" instead of running on an unverified upstream shape.
- **Host service** exposes `ctx.externalAgentRuntime`. The browser calls the `externalAgentRuntime` namespace over `/api`.
- **Browser client**: `lib/client.js` ships as the closure-factory artifact the Web client-module loader accepts; the bare-package-name loader row is the only way it is discovered.

## Supported DSH releases

| DSH line | Supported releases                                                   |
| -------- | -------------------------------------------------------------------- |
| `0.3.0`  | `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5` |

`pnpm compat:check` enforces agreement between peer dependencies and the allowlist.

## Repository layout

The build bundles the runtime, adapters and tool bridge. Test doubles stay in the workspace. See the [changelog](https://github.com/cherrchen/dsh-ear/blob/main/CHANGELOG.en.md) for release details.
