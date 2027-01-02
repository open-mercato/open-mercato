---
kind: compatibility-record
---

## Catalog `seed-perf` retires `perf-v1` in favor of `perf-v2` and v2 checkpoints (2026-12-28)

`mercato catalog seed-perf` is a developer/performance-benchmarking fixture generator, not a production data surface. Migrating it onto `@open-mercato/shared/lib/perfSeed` (#14394) intentionally switches the PRNG and deterministic UUID derivation to the shared `sha256` + `mulberry32` / UUIDv5 standard and replaces the flat v1 checkpoint schema with `progress` + `inputsChecksum`.

Decision: explicitly retire `perf-v1` and v1 checkpoints rather than carrying a duplicate legacy PRNG/generator replay path:

- Default profile bumped to `perf-v2`; `--profile perf-v1` is rejected with exit code `2` and re-seed guidance.
- Checkpoint format bumped to `version: 2`; pre-migration `version: 1` / `perf-v1` `seed-state.json` files are detected and rejected with exit code `2` before opening a database session.
- Operator migration instructions are documented in [`upgrade-notes/unreleased/2026-12-28-catalog-perf-seed-v2.md`](../unreleased/2026-12-28-catalog-perf-seed-v2.md) and `packages/core/src/modules/catalog/AGENTS.md`.

Update: before any release, the seeder moved to the private `@open-mercato/perf-seed` package and is run with
`yarn perf:seed catalog`. `mercato catalog seed-perf` no longer exists.
