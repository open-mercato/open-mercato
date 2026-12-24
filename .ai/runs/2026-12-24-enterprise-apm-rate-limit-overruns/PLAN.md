# Execution Plan — 2026-12-24-enterprise-apm-rate-limit-overruns

Source spec: `.ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md` (PR `#14230`, head `d73764a2d6320a9713d108e5f8a530f1d489efcf` — do not edit spec file on this stacked branch)
Stacked base: `feat/oss-ratelimit-telemetry-seam` (PR `#14231`, head `e4c3a5868133647ba9b4521a60da4392a1cd4903`)
Branch: `feat/enterprise-apm-rate-limit-overruns`

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 2 | 2.1 | Extend APM config, storage types, and privacy declarations | inline | done | 545c16d9016 |
| 2 | 2.2 | Implement 64-byte HLL, main-DB hash key resolver, and Space-Saving collector | inline | done | 8432bbe5ac3 |
| 2 | 2.3 | Wire collector metric exemption, flusher priority shedding, and bootstrap observer | inline | done | 6d33bb5c6bb |
| 2 | 2.4 | Add migration 002 and external-PG RL storage writes, rollups, and queries | inline | done | 20ef442b52b |
| 2 | 2.5 | Add Phase 2 soak, unit, and live-Postgres tests | inline | done | 7f6cd1b16ac |
| 3 | 3.1 | Implement attack health evaluator, RL query service, and additive overview summary | inline | done | 876a3dc588c |
| 3 | 3.2 | Add GET /api/apm/rate-limits route and API/health unit tests | inline | done | 39cda6c7a3f |
| 3 | 3.3 | Extract Overview panel and add lazy Rate Limits & Attacks UI tab | inline | done | fc6b8b51bee |
| 3 | 3.4 | Add 5-locale i18n, env examples, upgrade note, and Phase 4 capability delta | inline | done | dbe96bd8b98 |
| 3 | 3.5 | Add TC-APM-003 Playwright integration tests | inline | done | 8c3fe3271c |
| 3 | 3.5-gate-fix | Remove generic type arg on pg Client.query in rateLimitHashKey for app typecheck | inline | done | e6baa104ab |
| 3 | 3.5-review-fix | Report hash-key resolution errors via reportTelemetryError and align TC-APM-003 routeKey validation/fixtures | inline | done | HEAD |

## Goal

Implement Phases 2 and 3 (plus Phase 4 capability delta archival) of the Enterprise APM Scalability-Safe Rate-Limit Overruns & Attack Visibility specification (`#14230`) stacked on the Phase 1 OSS telemetry seam (`#14231`), delivering bounded zero-hot-path-crypto/DB aggregation, external-PG migration `002`, installation-superadmin attack-visibility API & lazy UI tab, and full unit/soak/Postgres/Playwright coverage.

## Scope

- `packages/enterprise/src/modules/apm/**`: config, HLL/SipHash, hash key resolver, Space-Saving aggregator, collector/flusher/bootstrap integration, external-PG migration `002_rate_limit_overruns.ts` + rollups/catch-up/pruning, health/service/API (`GET /api/apm/rate-limits`, additive `GET /api/apm/overview` summary), lazy UI tab (`ApmOverviewPanel`, `ApmRateLimitsSection`, `ApmRateLimitTablesSection`, `apmRateLimitFormatters`, `ApmDashboardClient`, `page.tsx`), 5-locale i18n, privacy/data-exit, unit/soak/live-PG/Playwright tests.
- `apps/mercato/.env.example` & `packages/create-app/template/.env.example`: commented `OM_APM_RL_*` defaults (`yarn template:sync:fix`).
- `upgrade-notes/unreleased/2026-12-22-enterprise-apm-rate-limit-overruns.md`.
- `.ai/specs/enterprise/capabilities/enterprise-apm-rate-limit-overruns.md` (Phase 4 delta archive).

## Non-goals

- Modifying `.ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md` (owned by PR `#14230`).
- Modifying Phase 1 OSS seam files in `packages/shared` or `packages/core` (owned by PR `#14231`).
- Active mitigation controls (IP blocking / dynamic rate-limit overrides — strictly read-only in v1).
- Standalone MCP HTTP/dev server rate-limit throttles.

## Risks

- Stacked on open PR `#14231`; base changes require rebase before merging to `main`.
- External-PG live tests and Playwright UI checks depend on local Postgres / ephemeral server availability; any unavailable local env will be recorded explicitly without silently skipping unit/static verification.
- Client island LOC budget (`<= 300 LOC` each) and DS token compliance (`om-ds-guardian` / `eslint.ds.config.mjs`) must hold across all new UI files.

## External References

- PR `#14230` (`d73764a2d6320a9713d108e5f8a530f1d489efcf`): audited specification (`Readiness: go`).
- PR `#14231` (`e4c3a5868133647ba9b4521a60da4392a1cd4903`): Phase 1 OSS rate-limit telemetry observer seam.

## Implementation Plan

### Phase 2: Enterprise Bounded Pre-Aggregator, External-PG Migration `002` & Shedding

#### Step 2.1: Extend APM config, storage types, and privacy declarations
- Extend `packages/enterprise/src/modules/apm/lib/config.ts` with all bounded `OM_APM_RL_*` env parsers.
- Extend `packages/enterprise/src/modules/apm/lib/storage/types.ts` with optional `rlBuckets?`, `rlOffenders?` on `ApmWindowPayload`, optional `rlOverflowHits?` / `rlShedRows?` on `ApmCompletenessInput`, and RL raw query/response types.
- Update `packages/enterprise/src/modules/apm/privacy.ts` and `data-exit.ts` with explicit external-APM pseudonymized telemetry disclosure.

#### Step 2.2: Implement 64-byte HLL, main-DB hash key resolver, and Space-Saving collector
- Create `lib/hll.ts`: 64-byte HLL (`p=6`, LinearCounting small-range correction, `mergeHll`) and pure-JS keyed `SipHash-2-4` / `SipHash-2-4-128`.
- Create `lib/rateLimitHashKey.ts`: `OM_APM_RL_HASH_KEY` env check (zero main-DB access when set) or raw `pg.Client` atomic `INSERT ... ON CONFLICT DO NOTHING` + `SELECT` on main-DB `module_configs` (`apm` / `rl_hash_key_v1`, `tenant_id IS NULL`) with `getSslConfig`, `getPgSessionConfig`, `withTelemetryTracingSuppressed`, `<= 2000 ms` timeout, active socket cancellation, and background retry handle.
- Create `lib/rateLimitCollector.ts`: full repo key-format & IPv6-safe `normalizeClientKey`, flush-time `hashSurvivingOffender`, `O(1)` Space-Saving Stream-Summary (`S = 4K` slots, Boyer-Moore dominant tuple, outcome-preserving eviction), bounded `buckets` map with flush-time 16-hex `bucket_key` SHA-256, and `'__tail__'` sentinel conservation.

#### Step 2.3: Wire collector metric exemption, flusher priority shedding, and bootstrap observer
- Update `lib/collector.ts`: ignore `om.ratelimit.overruns` in `classifyMetricPoint()`, wire `recordRateLimit()`, extend `estimatePayloadBytes()` / `countPayloadEvents()`, persist `rlOverflowHits` / `rlShedRows` in `hasCompleteness` while excluding them from `overview.completeness.hasLoss`.
- Update `lib/flusher.ts`: track `lastFlushDurationMs`, implement Pressure Level 1 (shed `rlOffenders`) and Pressure Level 2 (collapse `rlBuckets` into `<= 4` `'__shed__'` rows merging HLL and recomputing `bucketKey`), recording `rlShedRows` via `collector.recordNextWindowCompleteness`.
- Update `bootstrap.ts`: register `registerTelemetryRateLimitObserver`, resolve hash key strictly after `isolationVerified && config.rlEnabled` inside `activateCollection()` with injectable `StartApmRuntimeOptions.resolveRlHashKey` hook and clean shutdown cancellation.

#### Step 2.4: Add migration 002 and external-PG RL storage writes, rollups, and queries
- Create `lib/storage/migrations/002_rate_limit_overruns.ts` (`version: '002_rate_limit_overruns'`, `apm_rl_rollup_state`, `apm_merge_hll(bytea)` with `COMBINEFUNC`, daily partitioned `apm_rl_buckets_{1m,5m,1h}` and `apm_rl_offenders_{1m,5m,1h}` with `int8` rollup counts, additive `apm_completeness_{1m,1h}` columns) and register in `migrations/index.ts`.
- Extend `lib/storage/postgres.ts`: `rlSchemaReady` text check (`apm_schema_migrations WHERE version = $1` + `42P01`/`42703` resilience), batched RL inserts in `writeWindow()`, raised `>= 25_000 ms` `runMaintenance` deadline, isolated RL rollup transaction (`try/catch` + `safeReportError`), catch-up UTC-day partition pre-creation, `buckets_5m_through`/`buckets_1h_through`/`offenders_1h_through`/`last_1h_rollup_at` watermarks, Top-100 + `'__tail__'` conservation + `client_hash <> ALL($2::text[])` prune, partition pruning (`min(30d, retention1hDays)`), `queryRateLimits()`, and additive `queryOverview()` RL summary.

#### Step 2.5: Add Phase 2 soak, unit, and live-Postgres tests
- Create `__tests__/rate-limit-collector-soak.test.ts`: ordered 100k-event adversarial soak through `recordTelemetryRateLimitEvent` with both observers active (`0` hot-path DB/crypto, `<= K` flush HMACs, `<= 1.5 MB` RAM, `<= 162` rows/min, late heavy hitter `#1`, exact `'__tail__'` conservation, zero raw PII), official SipHash-2-4 test vector (`0xa129ca6149be45e5`), full repo key-format table, unresolved-key fail-open + retry, and flusher priority shedding + ring sizing.
- Extend `__tests__/storage-unit.test.ts` and `__tests__/storage-postgres.live.test.ts`: migration `002` idempotency, `001`-only `OM_APM_AUTO_MIGRATE=false` resilience, atomic main-DB `module_configs` key init/re-read, multi-pod HLL merge, `> 6h` midnight-crossing downtime catch-up, persistent hourly heavy hitter, mid-hour & top-of-hour disjoint reads, stale-rank prune, partition pruning.

### Phase 3: Attack Detection Service, Superadmin API, Settings UI Tab & Integration Tests

#### Step 3.1: Implement attack health evaluator, RL query service, and additive overview summary
- Create `lib/rateLimitHealth.ts`: installation-wide attack/spike evaluator (`unconfigured`, `paused`, `under_attack`, `elevated`, `normal`), 5 attack pattern tags, and `ApmRateLimitsResponse` builder + runtime config-flip sanitizers.
- Update `lib/health.ts`: integrate `rate_limit_store_fail_closed_503` / `rate_limit_store_degraded` into main health, add optional `rateLimits?` on `ApmOverviewResponse`, extend `enforceRuntimeCollectionState()` & `enforceRuntimeTenantAttribution()`.
- Export `getOrCreateReadStorage()` from `lib/overviewService.ts` and wire additive `overview.rateLimits` with `42P01`/`42703` fallback.
- Create `lib/rateLimitService.ts`: installation-wide DI cache with 4-toggle key partitioning + post-read enforcement, unfiltered-only caching, `schemaReady: false` handling, bounded `400 ms` tenant-name lookup.

#### Step 3.2: Add GET /api/apm/rate-limits route and API/health unit tests
- Create `api/rate-limits/route.ts`: `metadata` (`requireAuth: true`, `requireFeatures: ['apm.view']`, `skipApmTracking: true`), `rateLimitsQuerySchema`, `authorizeApmRequest`, full `openApi`, `Cache-Control: private, no-store`, `schemaReady` handling, sanitized `503`.
- Extend `__tests__/api-and-health.test.ts`: authz (`401`/`403`/`404`), Zod (`400`), warm-cache config-flip tests (`tenantAttribution=off`, `rlOffendersEnabled=false`, `rlClientHint=off`, `OM_APM_ENABLED=false`) on both endpoints, `bigint` normalization, zero-PII assertions.

#### Step 3.3: Extract Overview panel and add lazy Rate Limits & Attacks UI tab
- Create `components/apmRateLimitFormatters.ts` (pure formatters + semantic maps).
- Create `components/ApmOverviewPanel.tsx` (`<= 300 LOC`).
- Create lazy `components/ApmRateLimitsSection.tsx` (`<= 300 LOC`) and `components/ApmRateLimitTablesSection.tsx` (`<= 300 LOC`) using `@open-mercato/ui` primitives (`KpiCard`, `ComposedSeriesChart`, `<TopNTable bare />` with `<Button>` cell drill triggers, `SegmentedControl`, `Alert`, `StatusBadge`, `HelpTip`, `EmptyState`, `LoadingMessage`, `ErrorMessage`).
- Update `components/ApmDashboardClient.tsx` (`<= 300 LOC`, `?tab=overview|rate-limits` via `useSearchParams()`, Overview advisory strip) and `backend/config/performance-monitoring/page.tsx` (`<React.Suspense>`).

#### Step 3.4: Add 5-locale i18n, env examples, upgrade note, and Phase 4 capability delta
- Update `packages/enterprise/src/modules/apm/i18n/{en,de,es,pl,ko}.json` with all new keys.
- Update `apps/mercato/.env.example` and sync `packages/create-app/template/.env.example`.
- Create `upgrade-notes/unreleased/2026-12-22-enterprise-apm-rate-limit-overruns.md`.
- Create `.ai/specs/enterprise/capabilities/enterprise-apm-rate-limit-overruns.md` archiving the Delta requirements.

#### Step 3.5: Add TC-APM-003 Playwright integration tests
- Create `packages/enterprise/src/modules/apm/__integration__/TC-APM-003.spec.ts` covering self-contained external-PG API + UI integration flows (`under_attack`/`elevated`/`normal`/`paused`/`schemaReady`/filters/`400`/`403`/`404`/zero-PII, hydration smoke, Overview advisory jump, hero/KPIs/chart/tables, `<Button>` drill filters, shedding notice).
