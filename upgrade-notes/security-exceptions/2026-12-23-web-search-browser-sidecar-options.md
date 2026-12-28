---
surface: "browserOptionsSchema / BrowserOptions.sidecar and SidecarOptions.sidecarPath in @open-mercato/web-research-browser (STABLE §2/§3)"
classification: STABLE
spec: .ai/specs/2026-12-23-web-search-browser-sidecar-isolation.md
---

## Browser web-research adapter sidecar option removal and fixed sidecar script path (2026-12-23)

Exposing `sidecar` inside `browserOptionsSchema` and honoring `SidecarOptions.sidecarPath` when spawning `process.execPath` allowed any tenant administrator with `agent_orchestrator.agents.manage` to store `adapterOptions.browser.sidecar.sidecarPath` beginning with `--eval=...` and execute arbitrary Node.js code inside the shared application server with its full environment, including database URLs and JWT/encryption secrets (#13870). Keeping a deprecation bridge, toggle, or legacy acceptance branch that continues to accept `sidecar` from `browserOptionsSchema` or honor `sidecarPath` at spawn time would leave cross-tenant remote code execution exploitable throughout the entire deprecation window.

This change removes only the vulnerable surface: `sidecar` is removed from `browserOptionsSchema` and moved exclusively to the host-capabilities parameter of `createBrowserAdapter(options, host?)`; `SidecarOptions.sidecarPath` is marked `@deprecated` and ignored at runtime so `createSidecar()` always spawns `process.execPath` with `['--', resolveSidecarPath()]` and an allowlisted minimal environment (`buildSidecarEnv()`); and `agent_orchestrator` rejects undescribed adapter option keys on write (HTTP `400`) and strips them on load, undo, and instantiation so pre-existing rows stop working immediately. All legitimate tenant-facing browser options (`userAgent`, `timeoutMs`) and host test hooks (`spawnFn`, timeouts via the `host` parameter) remain supported.

Core-team maintainer sign-off under `BACKWARD_COMPATIBILITY.md` Emergency Security Exception rule 5 is required in PR review before merge. See the [upgrade note](../unreleased/2026-12-23-web-search-browser-sidecar-options.md) and [compatibility rationale](../../.ai/specs/2026-12-23-web-search-browser-sidecar-isolation.md#migration--backward-compatibility).
