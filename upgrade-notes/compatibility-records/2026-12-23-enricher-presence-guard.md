---
kind: compatibility-record
---

## Central empty-scope presence guard & post-commit write invalidation for response enrichers (2026-12-23)

[Issue #14136](https://github.com/open-mercato/open-mercato/issues/14136) introduces an opt-in, framework-level `ResponseEnricher.presenceGuard` contract with automatic MikroORM post-commit write invalidation across web and non-web processes.

- **`ResponseEnricher.presenceGuard` & registry helpers (§2 / §3 — additive-only):** Adds optional `presenceGuard?: EnricherPresenceGuard` on `ResponseEnricher` and additive `getEnricherWatchedTables` / `isEnricherWatchedTable` exports on `enricher-registry.ts`. Existing enrichers omitting `presenceGuard` compile and execute unchanged, preserving `_meta.enrichedBy` parity.
- **Non-web (CLI / MCP / worker) CRUD-read enricher parity (§12 / §14):** `loadBootstrapDataWithActiveEsbuild` loads the existing `enrichers.generated.ts` (no new generated-file contract) so worker, scheduler, and CLI/MCP processes populate `watchedTables` and execute registered response enrichers on in-process CRUD reads, matching HTTP API behavior. Documented in `upgrade-notes/unreleased/2026-12-23-non-web-enricher-parity.md`.
- **`wms.sales-order-inventory` empty-WMS `stockSummary: []` alignment (§7):** On organizations with zero rows across all 5 WMS tables, `wms.sales-order-inventory` now short-circuits to `EMPTY_ENRICHMENT` (`stockSummary: []`) instead of synthesizing zero-stock entries per order-line variant, matching `wms.catalog-product-inventory` (#13709). Documented in `upgrade-notes/unreleased/2026-12-23-wms-sales-order-inventory-empty-stock-summary.md`.
- **`hasAnyWmsInventoryData` deprecation (§3):** Retained in `@open-mercato/core/modules/wms/lib/inventoryRead` and marked `@deprecated Use ResponseEnricher.presenceGuard instead. earliest-removal=0.14.0`. Documented in `upgrade-notes/unreleased/2026-12-23-deprecate-has-any-wms-inventory-data.md`.
- **Database index (§8 — non-breaking):** Adds retry-safe non-transactional `sync_external_id_mappings_org_tenant_idx` via `DROP INDEX CONCURRENTLY IF EXISTS` + `CREATE INDEX CONCURRENTLY`.

See the [specification (PR #14143)](https://github.com/open-mercato/open-mercato/pull/14143) for architecture, risk register, and rollback behavior.
