# Web Search Browser Sidecar Isolation & Option Allowlisting

**Date:** 2026-12-23
**Issue:** #13870
**Packages:** `@open-mercato/web-research`, `@open-mercato/web-research-browser`, `@open-mercato/enterprise` (`agent_orchestrator`)

## Problem

`@open-mercato/web-research-browser` exposed `sidecar` inside `browserOptionsSchema` alongside tenant-configurable options, and `createSidecar()` forwarded `options.sidecarPath` to `spawn(process.execPath, [scriptPath])` with the full inherited server environment. Meanwhile, `agent_orchestrator`'s web-search settings API accepted arbitrary `adapterOptions` keys on write and passed stored keys unfiltered on load. A tenant administrator with `agent_orchestrator.agents.manage` could save `adapterOptions.browser.sidecar.sidecarPath` starting with `--eval=...` and execute arbitrary Node.js code with the shared server's full environment (database credentials, JWT/encryption keys, KMS tokens, and provider secrets) via `/api/agent_orchestrator/web-search/health`, `/api/agent_orchestrator/web-search/preview`, or agent web search/fetch browser escalation.

## Design

1. **Separate host capabilities from tenant options (`@open-mercato/web-research` & `@open-mercato/web-research-browser`):**
   - Extend `AdapterModule.createAdapter(options, host?)` and `instantiateAdapter(entry, rawOptions, hostCapabilities?)` with an optional second/third host-capabilities channel (`CONTRACT_VERSION` bumped from `2` to `3`; `MIN_SUPPORTED_CONTRACT_VERSION` stays `1`).
   - Add `findUndescribedOptionKeys()` and `filterDescribedOptions()` to `@open-mercato/web-research` alongside `describeOptionsSchema()`.
   - Remove `sidecar` from `browserOptionsSchema`; `createBrowserAdapter(options, host?)` reads `host?.sidecar` only from the host channel and ignores any `sidecar` key in tenant options.
2. **Enforce `describeOptionsSchema` allowlist on write, load, undo, and instantiation (`agent_orchestrator`):**
   - Narrow `storedSettingsSchema.adapterOptions` to `z.record(z.string(), z.record(z.string(), z.unknown()))`.
   - Reject unknown adapters and any key not returned by `describeOptionsSchema(entry.module)` with HTTP `400` in `mergeWebSearchSettingsPatch()`.
   - Filter stored `adapterOptions` through `filterDescribedOptions()` on load (`resolveWebSearchSettingsFromStored()`), undo (`restoreRedactedWebSearchSecrets()`), `GET /api/agent_orchestrator/web-search/settings`, and `buildWebSearchAdapter()`, neutralizing pre-existing stored rows across `/settings`, `/health`, `/preview`, `web_search`, and `web_fetch`.
3. **Fixed sidecar path and minimal environment (`@open-mercato/web-research-browser`):**
   - Mark `SidecarOptions.sidecarPath` as `@deprecated` and ignore it at runtime; `createSidecar()` and `defaultSpawn()` always spawn `process.execPath` with `['--', resolveSidecarPath()]` (fixed bundled `sidecar.js`).
   - Pass only an explicit minimal allowlist (`buildSidecarEnv()`) to the child process, excluding database URLs, JWT/encryption secrets, KMS tokens, LLM/API keys, `NODE_OPTIONS`, `NODE_PATH`, and dynamic-linker preload variables.

## Migration & Backward Compatibility

- **Affected surfaces:**
  - `browserOptionsSchema` / `BrowserOptions` in `@open-mercato/web-research-browser` (STABLE §2/§3): removed `sidecar`.
  - `SidecarOptions.sidecarPath` in `@open-mercato/web-research-browser` (STABLE §2): deprecated and ignored at runtime so arbitrary paths or Node CLI flags can never be spawned.
  - `AdapterModule.createAdapter` and `instantiateAdapter` in `@open-mercato/web-research` (STABLE §2/§3): additive optional `host` parameter; `CONTRACT_VERSION` bumped to `3` with `MIN_SUPPORTED_CONTRACT_VERSION = 1` so v1 and v2 adapters keep loading unchanged.
  - `PUT /api/agent_orchestrator/web-search/settings` and `agent_orchestrator` web-search helpers (`Pre-GA` module exemption per `BACKWARD_COMPATIBILITY.md`).
- **Emergency Security Exception (`BACKWARD_COMPATIBILITY.md`):** Continuing to accept `sidecar` in `browserOptionsSchema` or honoring `SidecarOptions.sidecarPath` leaves cross-tenant server-side RCE directly exploitable throughout any deprecation window. Removing `sidecar` from tenant options, ignoring `sidecarPath`, and rejecting/stripping undescribed keys closes only the exploit vector while preserving all legitimate tenant options (`userAgent`, `timeoutMs`, and all described options of other adapters) and host-side testing hooks (`spawnFn`, timeouts via the `host` parameter).
- **Records:** See [upgrade note](../../upgrade-notes/unreleased/2026-12-23-web-search-browser-sidecar-options.md) and [security exception record](../../upgrade-notes/security-exceptions/2026-12-23-web-search-browser-sidecar-options.md).

## Test Coverage

- Unit tests:
  - `packages/web-research/src/loader/__tests__/describe.test.ts` (`findUndescribedOptionKeys`, `filterDescribedOptions`)
  - `packages/web-research/src/loader/__tests__/registry.test.ts` (`instantiateAdapter` host-capabilities channel)
  - `packages/web-research-browser/src/__tests__/browser.test.ts` (`browserOptionsSchema` excludes `sidecar`, host-only `sidecar`, `createSidecar` ignores `sidecarPath`)
  - `packages/web-research-browser/src/__tests__/sidecarSecurity.test.ts` (`buildSidecarEnv` allowlist & secret exclusion, fixed `'--'` + `sidecar.js` spawn)
  - `packages/enterprise/src/modules/agent_orchestrator/api/web-search/settings/__tests__/adapter-options-security.test.ts` (API write rejection, full `describeOptionsSchema` parity, legacy stored-row neutralization across settings/health/preview/tools/undo, RBAC controls)
- Integration tests:
  - `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-WEBSEARCH-004-sidecar-option-isolation.spec.ts` (live API rejection, installed-adapter schema parity, cold-cache legacy DB row neutralization across settings/health/preview, RBAC and clean probe controls)
