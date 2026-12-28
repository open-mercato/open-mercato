---
spec: .ai/specs/2026-12-23-web-search-browser-sidecar-isolation.md
---

## Restrict web-search adapter options to described schema fields and isolate browser sidecar spawning (#13870)

No database migration.

`@open-mercato/web-research-browser`, `@open-mercato/web-research`, and the `agent_orchestrator` web-search settings/runtime pipeline now isolate host capabilities from tenant-writable adapter options and spawn the Playwright sidecar from its fixed bundled script path with a minimal sanitized environment:

- **`@open-mercato/web-research-browser`**: `sidecar` is removed from `browserOptionsSchema` (`BrowserOptions`) and accepted only via the optional second `host?: BrowserHostCapabilities` argument of `createBrowserAdapter(options, host)`. `SidecarOptions.sidecarPath` is `@deprecated` and ignored at runtime; `createSidecar()` always spawns `process.execPath` with `['--', resolveSidecarPath()]` and an allowlisted environment (`buildSidecarEnv()`) that omits database URLs, JWT/encryption secrets, KMS tokens, provider API keys, and `NODE_OPTIONS`/`NODE_PATH`/preload variables.
- **`@open-mercato/web-research`**: `AdapterModule.createAdapter` and `instantiateAdapter` add an optional `host` capabilities parameter (`CONTRACT_VERSION` bumped from `2` to `3`; `MIN_SUPPORTED_CONTRACT_VERSION` remains `1` so v1 and v2 adapters keep working). `findUndescribedOptionKeys` and `filterDescribedOptions` are exported alongside `describeOptionsSchema`.
- **`agent_orchestrator` (Pre-GA)**: `PUT /api/agent_orchestrator/web-search/settings` rejects unknown adapters in `adapterOptions` and any option key not returned by `describeOptionsSchema` with HTTP `400`. Stored settings are filtered against `describeOptionsSchema` on load, undo, and adapter instantiation so pre-existing rows containing `sidecar` or other undescribed keys stop taking effect across `/web-search/settings`, `/web-search/health`, `/web-search/preview`, `web_search`, and `web_fetch`.

- **Clients.** Send only adapter option keys returned in `installed[].fields` by `GET /api/agent_orchestrator/web-search/settings`. Note that `browser.engines` and `serp-html.engines` (enum-array options omitted by `describeOptionsSchema`) are not returned in `installed[].fields` and are now rejected on `PUT` with HTTP `400` and stripped to defaults on read. Code calling `createBrowserAdapter()` with custom sidecar test hooks (`spawnFn`, timeouts) must pass `{ sidecar }` as the second `host` argument instead of inside `options`.
- **Operators.** Pre-existing `module_configs` rows (`module_id = 'agent_orchestrator'`, `name = 'web_search'`) carrying `adapterOptions.browser.sidecar`, `browser.engines`, `serp-html.engines`, or other undescribed keys are neutralized automatically on read and cleaned on the next settings save. Audit existing tenant `web_search` rows (`select tenant_id, value_json->'adapterOptions' from module_configs where module_id = 'agent_orchestrator' and name = 'web_search'`) for unexpected `sidecar` entries if untrusted tenants previously had `agent_orchestrator.agents.manage`. Upgrade `@open-mercato/web-research` before or alongside adapters rebuilt against `CONTRACT_VERSION = 3`.

Deprecation steps 1–3 for `browserOptionsSchema.sidecar` and `SidecarOptions.sidecarPath` are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-23-web-search-browser-sidecar-options.md) and [compatibility rationale](../../.ai/specs/2026-12-23-web-search-browser-sidecar-isolation.md#migration--backward-compatibility).
