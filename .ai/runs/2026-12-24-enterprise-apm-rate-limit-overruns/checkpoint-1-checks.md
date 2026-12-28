# Checkpoint 1 — Verification Log

- **Checkpoint index:** 1
- **Steps covered:** `2.1`..`2.5` (`545c16d9016..7f6cd1b16ac`)
- **Timestamp (UTC):** 2026-12-24T11:49:00Z
- **Runner mode:** local (no Docker Compose `app` container running)
- **Touched areas:** `packages/enterprise/src/modules/apm/` (config, storage types, privacy/data-exit, 64-byte HLL & SipHash-2-4, main-DB raw-SQL hash key resolver, Space-Saving Stream-Summary collector, metric exemption, flusher priority shedding, bootstrap observer + key retry, migration `002_rate_limit_overruns.ts`, external-PG rollups/catch-up/queries, soak/unit/live-PG tests).

## Checks run

| Check | Status | Notes |
|---|---|---|
| `yarn workspace @open-mercato/enterprise build` | PASS | Built 1826 entry points cleanly |
| `yarn workspace @open-mercato/enterprise test src/modules/apm/__tests__/` | PASS | 6/6 unit & soak suites passed (69/69 tests), including 100k-event ordered adversarial DDoS soak (`0` hot-path `createHash`/`createHmac`, `<= 1.5 MB` RAM, `<= 162` rows/min, late heavy hitter `#1`, exact `__tail__` conservation, zero raw PII) |
| `yarn workspace @open-mercato/enterprise exec tsc --noEmit` | PASS (APM scope) | 0 errors in `src/modules/apm/**` (4 pre-codegen `#generated/entities.ids.generated` errors in unrelated modules prior to `yarn generate`) |
| `yarn logger:check-console` | PASS | 0 new raw `console.*` calls across 12,375 files |
| `storage-postgres.live.test.ts` (live PG) | SKIP | Local PostgreSQL not running (`OM_APM_TEST_DATABASE_URL` / `OM_APM_TEST_MAIN_DATABASE_URL` unset); will attempt isolated PG verification at Final Gate if available, otherwise runs in CI |
| UI verification | SKIP | Phase 2 touched backend/storage only (zero UI files changed) |
