---
pr: 14394
---

## Catalog `seed-perf` migrated to `perf-v2` and checkpoint format v2 (#14394)

No database migration.

- `mercato catalog seed-perf` now uses `@open-mercato/shared/lib/perfSeed` (`sha256` + `mulberry32` PRNG and UUIDv5 IDs), bumping the default profile from `perf-v1` to `perf-v2` and the `seed-state.json` checkpoint format from `version: 1` to `version: 2` (with nested `progress` and `inputsChecksum`).
- Legacy `--profile perf-v1` invocations and pre-migration v1 `seed-state.json` checkpoints are retired and rejected with exit code `2` and operator guidance.
- **Operator action:**
  1. Discard any interrupted pre-migration `perf-v1` output directory (`seed-state.json`) and target a fresh test tenant/organization (or clean up partially seeded `catalog_*` rows).
  2. Re-run `yarn mercato catalog seed-perf --tenant <tenantId> --org <orgId> --tier <XS|S|M|L> --profile perf-v2 --out-dir <freshDir>` (or omit `--profile`, which now defaults to `perf-v2`).
  3. Re-capture k6 performance baselines against the new `perf-v2` `manifest.json` and `catalog.json` artifacts.

Update: before any release, the seeder moved to the private `@open-mercato/perf-seed` package and is run with
`yarn perf:seed catalog`. `mercato catalog seed-perf` no longer exists.
