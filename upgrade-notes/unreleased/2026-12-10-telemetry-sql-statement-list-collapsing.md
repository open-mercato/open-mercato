---
pr: 12187
spec: .ai/specs/2026-12-10-sanitize-sql-collapse-lists-and-length-bound.md
---

## Telemetry SQL statement list collapsing and length bound (#12178)

**Additive (`@open-mercato/telemetry`).** `sanitizeSqlStatement()` adds `collapseLists?: boolean` (collapsing `IN (...)`, `ARRAY[...]`, and multi-row `VALUES (...), (...)`) and `maxScanBytes?: number` (token-boundary truncation appending ` /* truncated */` without triggering fail-closed `[redacted]`). Spec: `.ai/specs/2026-12-10-sanitize-sql-collapse-lists-and-length-bound.md`.

- **Deprecation (`collapseInLists`, `earliest-removal=0.12.0`):** `SanitizeSqlOptions.collapseInLists` is deprecated in favor of `collapseLists`. The deprecated option still collapses IN lists when `collapseLists` is omitted. Set `collapseLists: true` to also collapse `ARRAY[...]` and multi-row `VALUES`.
- **OTLP `pg` spans:** `PG_INSTRUMENTATION_OPTIONS.requestHook` now passes `{ collapseLists: true, maxScanBytes: 65536 }`, producing lower-cardinality, bounded `db.query.text` / `db.statement` attributes. `enhancedDatabaseReporting: false` and fail-closed redaction are unchanged.
