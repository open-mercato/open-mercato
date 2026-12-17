---
pr: 12203
spec: .ai/specs/2026-12-10-sanitize-sql-collapse-lists-and-length-bound.md
---

## Telemetry SQL statement normalization APM dashboard impact (#12203)

No database migration.

- **OTLP `pg` spans (`@open-mercato/telemetry`):** `PG_INSTRUMENTATION_OPTIONS.requestHook` passes `{ collapseLists: true, maxScanBytes: 65536 }`, producing lower-cardinality, bounded `db.query.text` / `db.statement` attributes. Existing APM dashboards or alerts pinned to uncollapsed `IN`/`ARRAY`/`VALUES` shapes or > 64 KB statements may shift into normalized query groups (rollback is reverting the `sanitizeSqlStatement` options in `packages/telemetry/src/provider/otlp-provider.ts`). `enhancedDatabaseReporting: false` and fail-closed redaction are unchanged.
