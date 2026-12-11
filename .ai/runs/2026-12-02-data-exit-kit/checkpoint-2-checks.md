# Checkpoint 2 — Steps 2.6..2.8 (Phase 2 close)

**When:** 2026-12-02T11:24:42Z
**Commits:** 88700b3446..500f5d33e9
**Touched areas:** packages/enterprise data_exit (ZIP64 part writer, planner, estimator, manifest, run executor, attachment streamer, local output, CLI estimate/export, physical-schema reconciliation).

| Check | Result |
|---|---|
| `tsc --noEmit` packages/enterprise | ✅ pass |
| jest packages/enterprise data_exit | ✅ 70 passed, 1 skipped (real-PG exporter test, gated on DATA_EXIT_TEST_DATABASE_URL) |
| ZIP output vs. Python `zipfile` + `unzip -t` | ✅ valid |
| `yarn generate` + `yarn build:packages` | ✅ pass |
| `yarn mercato init` on a throwaway PostgreSQL container | ✅ pass |
| CLI smoke: `mercato data_exit estimate` | ✅ 9030 records, 12 files, ~1 part |
| CLI smoke: `mercato data_exit export --mode plain --part-size 64MB --out <dir>` | ✅ 1 part (28.1 MB), manifest complete, 12/12 files, 0 secret-like keys, 0 encrypted values left, 0 foreign-tenant rows, dir 0700 / part 0600 |
| UI verification | ⏭️ skipped — no UI touched in this window |

## Findings fixed in this window
- Resume crash: a crashed attempt left an unsealed part at the next sequence number; the part set now discards it before opening (regression test: run-executor resume).
- Schema drift: `catalog_product_variant_relations.child_product_id` is declared in ORM metadata but no migration creates it; export failed. The inventory is now reconciled with `information_schema` (500f5d33e9). The drift itself is pre-existing and out of scope.
