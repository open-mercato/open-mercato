# Enterprise Application Performance Monitoring (APM)

Source brief: `.ai/analysis/enterprise-apm-brief.md` (branch `docs/enterprise-apm-research-report`, commit `a3558bbbbf3`) · Enterprise Edition  
Supporting measurements: `.ai/analysis/enterprise-apm-research-report.md` (v12.5)  
Prerequisite OSS spec: [`.ai/specs/2026-12-15-apm-ingestion-seams.md`](../2026-12-15-apm-ingestion-seams.md) (PR `#12692`)

## TLDR

**Key Points:**
- Deliver an optional, self-contained **Enterprise APM** module (`packages/enterprise/src/modules/apm`) providing a lightweight health and performance dashboard on a single screen (`Settings → System → Performance Monitoring`) for installation superadmins, with no external observability stack required.
- Collect built-in `om.*` metrics, HTTP completions, queue job completions, 10 s runtime/PG-pool/read-replica snapshots, and per-instance heartbeats via Variant D (zero `@opentelemetry/sdk-node`), aggregate in-process, and persist exclusively in a dedicated external PostgreSQL 15+ database (`OM_APM_DATABASE_URL`) — zero tables or writes in the main application database.
- Provide zero-friction setup: opt-in behind `OM_ENABLE_ENTERPRISE_MODULES=true` + `OM_ENABLE_ENTERPRISE_MODULES_APM=true` (with `OM_APM_ENABLED=false` as an emergency collection kill switch), automatic idempotent migrations (`OM_APM_AUTO_MIGRATE=true`), sensible `.env` defaults for SLO/status thresholds, and a ready-to-use `apm-postgres` service (`profiles: [apm]`) in `starters/docker/compose.infra.yml`, mirrored root `docker-compose.yml`, `packages/create-app/template/docker-compose.yml`, and `.env.example`.

**Scope:**
- Single Enterprise module `packages/enterprise/src/modules/apm/` using `@open-mercato/enterprise`'s existing `pg` dependency behind a clean internal storage interface (`lib/storage/{types,postgres}.ts`) — no separate `enterprise-apm-kit` or `enterprise-apm-driver-postgres` workspace packages and no frozen public driver contract.
- Multi-pod, multi-process collection across web (`apps/mercato/src/instrumentation.ts` + template mirror) and all queue workers (both `mercato queue worker --all` and single-queue workers via a zero-dep lazy `register-worker.ts` shim registered through `generators.ts` `bootstrapRegistration` into the OSS worker starter hook in `#12692`), with graceful shutdown via `registerDeferredShutdownHook` (`#12706`).
- External PostgreSQL 15+ storage: daily partitions, advisory-locked idempotent rollups (`1m → 5m → 1h` and Tenant Health `raw_5m → 5m → 1h`), `apm_instance_heartbeats`, `apm_completeness_1m/_1h`, Guard L1 (`same_as_app_database`) + Guard L2 (`same_pg_cluster`), fail-open circuit breaker, and all Phase 0 `PoC-1..6` fixes.
- Read-only installation-superadmin API (`GET /api/apm/overview`, `GET /api/apm/probe`), CLI (`yarn mercato apm migrate`), `privacy.ts` + `data-exit.ts` (`dataClasses: []` / `dataExit: DataExitModuleDeclaration = {}` with documented operational-telemetry rationale), and a single-screen Settings UI with day-1 `Healthy / Degraded / Critical` status rules, 8 `KpiCard`s, main charts (via a small additive `ComposedSeriesChart` in `@open-mercato/ui/backend/charts`), Top 10 slowest endpoints, and multi-tenant Tenant Health (HTTP + queue jobs).

**Out of Scope:**
- Per-query SQL observation (`attachPoolQueryObserver`, Key Queries, `pg_stat_statements`, N+1, `EXPLAIN`), per-request Time Breakdown / interval union / Slow Samples / Waterfall, `Server-Timing`, statistical baselines (rolling median / Double-MAD) & recalibrations, deployment annotations, generic Custom Metrics, UI settings/config forms (`apm_operator_config` / `CommandBus` / modal — noted as an optional future extension if needed), standalone viewer process (`mercato apm serve`), pluggable multi-backend storage drivers, Browser RUM, version-to-version performance comparisons, Grafana Bundle (`#9347`), and call-home (`#12324`).

**Concerns & Release Gates:**
- **Performance gate (mandatory before release):** Tier M A/B (`V0` vs `APM-only`, controlled V8 GC mode): `app` CPU `<= +3%` (target `+2%`), HTTP `p95 <= +3%`, `0` APM-caused HTTP errors, tracked APM RAM `<= 16 MB`, `APM-off` indistinguishable from `V0`, and fail-open soak with APM DB outage `> 7.5 min`.
- **Hard boundaries:** Zero tables/writes in main app DB; zero tenant labels on OTel metrics; zero static `@open-mercato/enterprise` imports in OSS packages or `create-app/template`.

---

## Overview

Enterprise operators running multi-pod, multi-tenant Open Mercato deployments want a built-in, lightweight health and performance screen showing at a glance whether the application is healthy (green) or degrading (yellow/red) — without standing up a full Prometheus/Grafana/Tempo stack and without adding load to the main transactional PostgreSQL database.

Phase 0 (`poc/apm-phase0`, draft PR `#12432`) and Tier M measurements (`enterprise-apm-research-report.md` v12.5) established that:
1. Routing internal APM through `@opentelemetry/sdk-node` adds 19 optional packages, startup/RSS cost, and cannot strip `tenantId` from OTLP export (OTel JS `View`s apply provider-wide).
2. Per-query SQL observation accounted for 90% (`app`) and 96% (`worker`) of direct APM CPU overhead in Phase 0; omitting SQL observation keeps Variant D overhead near `~+1%` p95 (`V4` stub: `+0.89%` p95) while still surfacing database pressure through existing `om.db.pool.{connections,pending_requests,max}` and `om.db.replica.*` signals (`om.db.pool.wait_time` remains OTel-only per `#12692`).
3. Multi-pod deployments require lossless histogram array summing (`int4[]`), per-boot `instance_id`s, per-instance flush jitter, and instance heartbeats so a silent pod or worker shows as red rather than "no traffic".

> **Market Reference**: Benchmarked against **Laravel Pulse**, **New Relic Overview**, **Datadog Service Overview**, and **Sentry Performance**.
> - **Adopted:** Pulse's lean in-process pre-aggregation into an external relational store; explicit day-1 SLO health banner (`Healthy / Degraded / Critical`); lossless cluster-wide histogram merging (`int4[]`); worst-pod peak (`MAX`) alongside per-pod average for saturation gauges; explicit sample-count confidence gating (`p95 >= 20`, `p99 >= 100`, *low confidence* below `100 / 500`).
> - **Rejected:** Multi-tab deep diagnostic suites, distributed trace waterfalls, per-query SQL fingerprinting, statistical baseline learning phases (which leave fresh installs gray instead of green), and storing telemetry inside the main application database.

---

## Problem Statement

1. **No built-in health & performance overview:** Existing options either require an external OTLP stack (`@open-mercato/telemetry`) or rely on per-PID local JSON files (`Module Telemetry` `#3760`, which lacks multi-pod aggregation, tenant visibility, and DB/queue correlation).
2. **Phase 0 PoC (`#12432`) surfaced concrete operational gaps this module must close:**
   - **Silent minute-window loss (`PoC-5`):** early timer wakeups triggered double `rotate()` calls where an empty window could mask the real window via `ON CONFLICT DO NOTHING`.
   - **Concurrent DDL races (`PoC-1`):** concurrent `CREATE TABLE IF NOT EXISTS` across web/worker hit `duplicate pg_type`.
   - **Shutdown & visibility gaps (`PoC-2`, `PoC-3`, `PoC-6`):** trailing partial windows were lost on web `SIGTERM`; single failed flushes were unlogged; `apm_flush_failures` accumulated across windows and `overflowHits` differed between logs and DB.
   - **Breaker recovery delay & write amplification:** tying circuit-breaker probes to the 60 s flush tick added a 5-minute data hole after a 20-minute outage; raw `1m` rows require `1m → 5m → 1h` rollups, daily partitions, and automated partition pruning from day 1.
   - **Silent pod / replica blindness:** without per-instance heartbeats and read-replica health surfacing, a crashed worker or unhealthy read-replica looks identical to idle traffic.

---

## Proposed Solution

Implement one self-contained Enterprise module (`packages/enterprise/src/modules/apm/`) on top of the OSS observer seams (`2026-12-15-apm-ingestion-seams.md`):

1. **Collector, 10 s Runtime Sampler, Heartbeat & Fail-Open Flusher (`lib/collector.ts`, `lib/sampler.ts`, `lib/flusher.ts`):**
   - Double-buffered incremental pre-aggregator (`1m` windows for HTTP & signals, `5m` windows for Tenant Health `O(T)`), bounded `<= 16 MB` tracked RAM, monotonic scheduled boundary `rotate()` fixing `PoC-5`, unique per-boot `instance_id = ${role}:${hostname}:${pid}:${bootId8}`.
   - Dedicated 10 s `unref()`'d sampler collecting `monitorEventLoopDelay({ resolution: 20 })`, `performance.eventLoopUtilization()`, `process.memoryUsage()`, `v8.getHeapSpaceStatistics()`, `process.cpuUsage()`, and invoking `collectTelemetryMetrics()` **only when `getTelemetryRuntime()` is unset** (one puller at a time; pulls `om.db.pool.{connections,pending_requests,max}` per pool — `om.db.pool.wait_time` stays OTel-only per `#12692` — plus `om.db.replica.healthy`, `om.db.replica.lag_ms`, `om.cache.fallback_active`, `om.encryption.dek_cache`, and `om.audit_logs.{pending_writes,oldest_pending_age}`; push-only counters such as `om.db.read_routing.decisions` from `replica-driver.ts:358-365` and `om.audit_logs.dropped` arrive directly through `registerTelemetryMetricObserver`).
   - Deterministic per-instance flush jitter (`0..10 s`), fail-open circuit breaker (`3` consecutive failures / `3 000 ms` timeout → `30..300 s` backoff, independent jittered probe timer, bounded `4 MB` / `5`-window ring buffer), per-window `T+1` `flush_failures`/`conflict_dropped_rows`, and `SIGTERM`/exit flush via `registerDeferredShutdownHook` (`#12706`, `2 500 ms` deadline, `partial = true`).
2. **Two-Entrypoint Zero-Coupling Startup (`bootstrap.ts`, `register-worker.ts`, `generators.ts`):**
   - **Web (`server`):** `apps/mercato/src/instrumentation.ts` (+ `packages/create-app/template/src/instrumentation.ts`) checks `enabledModuleIds.includes('apm') && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false) && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_APM, false) && parseBooleanWithDefault(process.env.OM_APM_ENABLED, true)` and dynamically imports `@open-mercato/enterprise/modules/apm/bootstrap` via the same constructed-specifier pattern used for `maintenance` (`instrumentation.ts:98-103`) — zero static Enterprise imports, zero `AppContainer` creation, and zero runtime overhead when a build-enabled image is launched with Enterprise/APM flags disabled.
   - **Workers (`worker` — both `--all` and single-queue `mercato queue worker <name>`):** `packages/enterprise/src/modules/apm/generators.ts` uses `bootstrapRegistration` (same pattern as `tenant_boundaries/generators.ts`) to import ONLY the zero-dependency shim `packages/enterprise/src/modules/apm/register-worker.ts` (importing only `registerWorkerTelemetryStarter` from `@open-mercato/shared/lib/telemetry/runtime` + `parseBooleanWithDefault`). The shim registers an async thunk that checks `parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false) && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_APM, false) && parseBooleanWithDefault(process.env.OM_APM_ENABLED, true)` and runs `await import('./bootstrap')` only when `startWorkerTelemetryObservers()` executes inside `runWorker()` — so neither web routes (`bootstrap-common.ts`), short CLI commands (`dynamicLoader.ts`), nor build-enabled/runtime-disabled worker containers eagerly load APM or `pg`. `bootstrap.ts` defensively re-checks the same three runtime flags before starting collectors, samplers, or storage.
3. **Internal External-PG Storage & Isolation Guards (`lib/storage/{types,postgres,guard,migrations/index,migrations/001_init}.ts`):**
   - Uses `@open-mercato/enterprise`'s existing `pg` dependency on a dedicated unobserved `pg.Pool` (`OM_APM_DATABASE_URL`, TLS enabled by default in prod), spreading `...getPgSessionConfig()` (`@open-mercato/shared/lib/db/session`) on every `new Pool(...)` / `new Client(...)` in `lib/storage/postgres.ts` and `lib/storage/guard.ts` to satisfy `packages/shared/src/lib/db/__tests__/pg-session-coverage.test.ts` (with explicit UTC SQL boundaries for daily partitions/`date_trunc`), and wrapping APM DB I/O in `withTelemetryTracingSuppressed(...)` (OSS bridge in `#12692`) so dual `OTel + APM` deployments never emit OTel `pg` spans for APM's own writes/reads.
   - Versioned TypeScript SQL migration modules (`lib/storage/migrations/001_init.ts` + `index.ts`, tracked in `apm_schema_migrations`) serialized under `pg_advisory_lock`, auto-applied by default (`OM_APM_AUTO_MIGRATE=true`) or via `yarn mercato apm migrate`.
   - Daily range partitions (3 days ahead), `apm_sum_hist(int4[])`, advisory-locked idempotent rollups (`1m → 5m → 1h`, `raw_5m → 5m → 1h`, `completeness_1m → 1h`), automated partition `DROP`, and Guard L1 (`same_as_app_database`) + Guard L2 (`same_pg_cluster`).
4. **Superadmin Read-Only API & Single-Screen Settings UI (`api/`, `backend/config/performance-monitoring/`, `components/`):**
   - Two read-only endpoints (`GET /api/apm/overview`, `GET /api/apm/probe`) guarded by `isLiveInstallationSuperAdmin` (`apm.view`, interactive human sessions only, fail-closed `404` when `!OM_ENABLE_ENTERPRISE_MODULES || !OM_ENABLE_ENTERPRISE_MODULES_APM`, `Cache-Control: private, no-store` + backstop in `packages/core/src/api/dispatcher.ts`).
   - Server-rooted page with 4 lean route-local client islands (`<= 300 LOC` each) built on `@open-mercato/ui` primitives and DS semantic tokens.
5. **Dev Experience (`starters/docker/compose.infra.yml`, `docker-compose.yml`, `packages/create-app/template/docker-compose.yml`, `.env.example`):**
   - Lightweight `apm-postgres` service under `profiles: [apm]` in canonical `starters/docker/compose.infra.yml`, byte-aligned root `docker-compose.yml` (4-line backcompat header + byte-identical canonical body), and standalone `packages/create-app/template/docker-compose.yml` (loopback-bound `${INFRA_BIND_HOST:-127.0.0.1}:${APM_POSTGRES_PORT:-5433}:5432` passing `compose-loopback-ports.test.mjs`, `@sha256:`-pinned image matching `postgres`, DB `open-mercato-apm`), plus matching default `OM_APM_DATABASE_URL` in `apps/mercato/.env.example` (+ `create-app/template/.env.example`) and `OM_ENABLE_ENTERPRISE_MODULES_APM` build `ARG`/`ENV` + runtime `environment` (`OM_ENABLE_ENTERPRISE_MODULES_APM`, `OM_APM_DATABASE_URL`, `OM_APM_ENABLED`) parity in Docker full-app configs.

### Design Decisions

| Decision | Rationale |
|---|---|
| **Single Enterprise module (`packages/enterprise/src/modules/apm`), no extra workspace packages** | Only one storage backend (external PG) is in scope, and `pg` is already a dependency of `@open-mercato/enterprise`. Keeping a clean internal `lib/storage/{types,postgres}.ts` interface avoids 2 extra workspace packages and frozen STABLE OSS driver DTOs while remaining easy to extract later if a second backend is ever needed. |
| **Opt-in activation (`OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_APM`) + kill switch (`OM_APM_ENABLED=false`)** | Enabling the module (and running `yarn generate`/build) starts collection immediately; `OM_APM_ENABLED=false` stops in-process collection without disabling the module or returning `404`, so operators can still inspect historical data during an incident (UI displays a "Collection paused" info banner). Disabling either `OM_ENABLE_ENTERPRISE_MODULES` or `OM_ENABLE_ENTERPRISE_MODULES_APM` fails closed with `404` / `notFound()` at runtime (combining `database_usage/lib/authorization.ts` API `404` behavior with `isBackupsFlagEnabled`'s two-flag check). |
| **Zero-dep lazy `register-worker.ts` shim for `bootstrapRegistration`** | `bootstrap-registrations.generated.ts` is imported by both web routes and short CLI commands. Keeping `register-worker.ts` free of `pg`/collector imports and loading `./bootstrap` dynamically inside the worker callback guarantees zero eager bundling or startup overhead outside `runWorker()`. |
| **`.env`-driven thresholds and limits (no `apm_operator_config` table or UI form)** | Cuts ~20–25% of module surface (DB config table, `CommandBus` mutations, optimistic locking, form/dialog E2E) while keeping every threshold tunable. Live UI editing (`apm_operator_config`, `CommandBus`, modal) is explicitly left as a clean optional future extension. |
| **Day-1 `Healthy / Degraded / Critical` status rules from static SLO/saturation thresholds** | Fresh deployments and low-traffic environments show actionable green/yellow/red immediately rather than gray `learning` states. |
| **Startup via `instrumentation.ts` + OSS worker starter hook in `worker/runner.ts` (not `ModuleRuntime`)** | `ModuleRuntime` (`packages/cli/src/mercato.ts:2425`) runs only in `mercato queue worker --all`, skipping dedicated single-queue workers (`mercato queue worker <name>`), and requires constructing a full `AppContainer`. The two-point hook covers `server`, `--all`, and single-queue workers (including `workflows` CLI workers calling `runWorker()`) with zero `AppContainer` cost and zero dependency on `#12324`. Both the 10-line worker starter hook and `withTelemetryTracingSuppressed` belong in prerequisite OSS spec `#12692` so the Enterprise PR does not touch `packages/shared` or `packages/queue`. |
| **Read-replica health & lag included via existing OSS metrics** | `replica-driver.ts` and `pool-instrumentation.ts` already emit `om.db.pool.{connections,pending_requests,max}` per pool plus `om.db.replica.healthy` and `om.db.replica.lag_ms`. Surfacing them requires zero new OSS instrumentation and directly improves DB visibility. |
| **Tenant Health covers HTTP + queue jobs (no SQL per tenant)** | HTTP `tenantId` comes from `dispatcher.ts` and queue `tenantId` comes from `metadata._tenant` (`#12314`) via `jobObserver` at near-zero CPU cost, avoiding the 90–96% SQL CPU cost of Phase 0. |
| **Omit per-poll `accessLogService` writes on `/api/apm/*`** | Unlike `database_usage` (manual snapshot reads), `/api/apm/*` serves aggregate operational metrics with zero PII/raw samples and supports frequent refreshes; live `isLiveInstallationSuperAdmin` + `private, no-store` enforces access control without flooding `access_logs`. |
| **Additive `ComposedSeriesChart` in `@open-mercato/ui/backend/charts` (zero `recharts` dep in `@open-mercato/enterprise`)** | `recharts` is declared only in `packages/ui/package.json`; `ChartContainer` does not re-export Recharts primitives and `LineChart` renders all categories uniformly with a single Y-axis and no `<ReferenceLine>`. Adding one small additive `ComposedSeriesChart` helper (supporting per-series `area`/`line`, dual Y-axes with right-axis floor, and dashed `referenceLines`, dynamically loaded with `ssr: false`) in `@open-mercato/ui/backend/charts` keeps `recharts` strictly encapsulated in `@open-mercato/ui` and avoids adding a new production dependency to `@open-mercato/enterprise`. |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| **Ship `enterprise-apm-kit` + `enterprise-apm-driver-postgres` + STABLE OSS driver contract now** | High maintenance and BC lock-in cost for a single backend; internal `lib/storage/types.ts` gives the same modularity with zero premature contract freeze. |
| **Start APM via `ModuleRuntime` (`role: 'server'` + `'worker'`)** | Skips single-queue workers, forces `createRequestContainer()` inside `instrumentation.ts`, and couples rollout to `#12324` (currently paused). |
| **Use main PostgreSQL database with a separate schema or dev non-Docker fallback** | Violates the hard requirement to keep APM writes off the main transactional database; Docker Compose `apm-postgres` gives zero-config dev UX with real database isolation. |

---

## User Stories / Use Cases

- **Installation Superadmin (Health Check):** Opens `Settings → System → Performance Monitoring` and sees immediately whether the installation is `Healthy`, `Degraded`, or `Critical`, why, and how traffic, latency (`p50/p95/p99`), error rate (`5xx`, `409`), Apdex/SLO, PG pools/read-replicas, Node runtime, cache, and queues are trending across all pods.
- **Installation Superadmin (Pinpointing Slowdowns):** When status turns yellow or red, inspects the Top 10 endpoints table and Tenant Health table on the same screen to see which route, queue, pod, replica, or tenant is causing the degradation.
- **Operator (Easy Setup & Safe Failure):** Enables `OM_ENABLE_ENTERPRISE_MODULES=true` + `OM_ENABLE_ENTERPRISE_MODULES_APM=true` (in dev runs `docker compose --profile apm up -d` with ready `.env.example` defaults; in prod sets only `OM_APM_DATABASE_URL`). If the APM database is missing or goes down, the application continues serving traffic normally (fail-open) and the screen displays a clear setup or degraded banner.

---

## Architecture

```mermaid
flowchart TB
    subgraph Process["Open Mercato Process (Web / Worker --all / Single-Queue Worker)"]
        SEAM["OSS Observer Seams (@open-mercato/shared/lib/telemetry/runtime)<br/>metricObserver · httpObserver · jobObserver"]
        SAMP["10 s Runtime & Collector Sampler<br/>(monitorEventLoopDelay 20 ms · ELU · CPU · heap · collectTelemetryMetrics when OTel off)"]
        AGG["Double-Buffered Pre-Aggregator (<= 16 MB)<br/>1m: HTTP + Signals + Heartbeat · 5m: Tenant Health (HTTP + Jobs, O(T))<br/>Monotonic scheduled rotate()"]
        CB["Fail-Open Circuit Breaker + Jittered Flusher (0..10 s)<br/>(3 err / 3 s -> 30..300 s · independent jittered probe · 4 MB ring)<br/>SIGTERM flush via registerDeferredShutdownHook (#12706)"]
    end

    subgraph ExternalPG["External APM PostgreSQL 15+ (OM_APM_DATABASE_URL)"]
        GUARD["PG Guard L1 (hard block) + Guard L2 (prod startup block / deferred disable)"]
        MIG["Versioned Migrations (apm_schema_migrations + apm_sum_hist)"]
        RAW["Daily Partitions: apm_http_buckets_1m · apm_signal_buckets_1m<br/>apm_tenant_health_raw_5m · apm_completeness_1m + apm_instance_heartbeats"]
        ROLL["Advisory-Locked Idempotent Rollups (SUM / MIN / MAX / hist / gauge) + Partition DROP<br/>-> *_5m (14 d) -> *_1h (90 d / 60 d) + apm_completeness_1h (30 d)"]
    end

    subgraph Admin["Enterprise Module API, CLI & UI (Installation Superadmin Only)"]
        API["GET /api/apm/overview · GET /api/apm/probe<br/>(isLiveInstallationSuperAdmin · private, no-store · DI Cache)"]
        CLI["CLI: yarn mercato apm migrate"]
        UI["Settings -> System -> Performance Monitoring<br/>Server page.tsx + 4 Lean Client Islands (<= 300 LOC)"]
    end

    SEAM --> AGG
    SAMP --> AGG
    AGG --> CB
    CB -->|Dedicated unobserved pg.Pool + withTelemetryTracingSuppressed| GUARD --> RAW
    GUARD --> MIG --> RAW
    RAW --> ROLL
    API --> RAW
    API --> ROLL
    CLI -->|Runtime flags + verifyIsolationGuards| GUARD
    UI -->|apiCall| API
```

### 1. Collector, 10 s Sampler, Heartbeat & Circuit Breaker (`packages/enterprise/src/modules/apm/lib/`)

**Tracked `<= 16 MB` APM RAM Budget:**
- Active + sealed aggregators (`500` routes, `<= 250` signal series, `1 000` tenants): `<= 8 MB`.
- Circuit-breaker retry ring buffer (`<= 5` sealed windows): `<= 4 MB`.
- Transient serialization slices headroom: `<= 4 MB` → **Total ceiling `<= 16 MB`**.

1. **Identity, Window Scheduling & Incremental `rotate()` (fixes `PoC-5`):**
   - `instance_id = `${role}:${hostname}:${pid}:${bootId8}`` (8-hex random per-process boot nonce) prevents PK collisions on fast pod restarts within the same minute.
   - `1m` windows align to `Math.floor(epochMs / 60_000) * 60_000`; `5m` Tenant Health windows align to `300_000 ms`.
   - `activeWindowBoundaryMs` advances monotonically; early timer wakeups wait until `Date.now() >= nextBoundaryMs`, and `rotate(expectedBoundaryMs)` is a no-op if `expectedBoundaryMs <= lastRotatedBoundaryMs`.
   - Swap flips active/sealed references in O(1); payload serialization yields via `setImmediate` slices (`250` entries/slice) to avoid event-loop stalls.
2. **Histogram Buckets, Exact SLO & Apdex:**
   - Fixed 22-boundary latency histogram (seconds): `[0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 30, 60, 300, +Inf]`.
   - Dual HTTP histograms (`buckets_all`, `buckets_ok` for `200..399`).
   - **SLO:** `slo_total` counts HTTP requests excluding `4xx` (including `409` conflicts, tracked separately in `conflict_409_count`); `slo_met` counts requests in `slo_total` with `status < 500 && durationMs <= OM_APM_SLO_LATENCY_MS`.
   - **Apdex:** Default `T = OM_APM_SLO_LATENCY_MS` (`500 ms`, or `300 ms` for `GET/HEAD`), with `409` excluded from `apdex_f` (Frustrated).
   - **Confidence gating:** `p95` requires `sample_count >= 20`, `p99` requires `>= 100`; results with `< 100` (`p95`) or `< 500` (`p99`) carry `lowConfidence: true`.
3. **10 s Runtime & Collector Sampler + OSS Observer Contract:**
   - Unref'd `setInterval(10_000)` collecting `monitorEventLoopDelay({ resolution: 20 })` (own histogram), `performance.eventLoopUtilization()`, `process.memoryUsage()`, `v8.getHeapSpaceStatistics()`, and `process.cpuUsage()`, aggregated into `1m` signal buckets (`val_sum`, `sample_count`, `val_min`, `val_max`).
   - Invokes `collectTelemetryMetrics(onError)` **only when `getTelemetryRuntime()` is unset** so OTel and APM never double-pull or split draining collectors (`om.encryption.dek_cache`).
   - **Dual `OTel + APM` deduplication:** When `getTelemetryRuntime()` is set, `packages/telemetry/src/runtime-metrics.ts:103-132` emits `nodejs.eventloop.utilization`, `nodejs.eventloop.delay.p50`, `nodejs.eventloop.delay.p90`, `nodejs.eventloop.delay.p99`, `process.memory.usage`, and `v8js.memory.heap.used` via `recordTelemetryMetric()`, which fans out to APM's `metricObserver`. APM's `metricObserver` MUST explicitly ignore those runtime metric names so APM's own 10 s sampler remains the single runtime source with zero double-counting or unit mixing.
   - **Exact OSS observer types, labels & units:** `httpObserver` consumes `TelemetryHttpEvent` using `route: string` (`packages/shared/src/lib/telemetry/runtime.ts:23-33`); `metricObserver` consumes `TelemetryMetricPoint` (`runtime.ts:11-17`); `om.db.pool.connections` reports `state: 'idle' | 'used'` (`packages/shared/src/lib/db/pool-instrumentation.ts:152,159`, never `'active'`); built-in duration/wait histograms (`om.queue.wait_time`, `om.queue.job.duration`, `om.cache.duration`) are recorded in seconds (`unit: 's'`, so convert `* 1000` for `queueWaitP95Ms`, which is global / per-queue via `queue.name` only); `cacheHitRatio` filters `om.cache.operations` strictly to `op === 'get'` (`outcome === 'hit'` divided by total `get` operations).
   - `excess_delay = Math.max(0, rawMs - 20)` is derived solely in the query/UI layer (no new OSS metric).
4. **Tenant Health (`OM_APM_TENANT_ATTRIBUTION = health | off`, default `health`):**
   - Aggregates per lowercase UUID `tenantId` (`'__unscoped__'` when absent, overflow above `OM_APM_MAX_TENANTS` → `'__other__'`): HTTP (`req_count`, `err_5xx_count`, `conflict_409_count`, `slo_met`, `slo_total`, `buckets_all`) from `httpObserver` + queue jobs (`queue_jobs`, `queue_failed`, `queue_ms_sum`) from `jobObserver`. Because `TelemetryHttpEvent.tenantId` forwards raw `auth?.tenantId ?? null` (unlike `TelemetryJobEvent.tenantId`, which `readJobTenant` already lowercases and UUID-validates), the collector MUST trim, lowercase, and UUID-validate `event.tenantId` itself before aggregating (folding invalid/absent values to `'__unscoped__'`).
   - Tenant IDs never enter OTel metric labels.
5. **Instance Heartbeat:**
   - Every flush writes one lightweight heartbeat row (`instance_id`, `role`, `hostname`, `pid`, `started_at`, `last_seen_at`, `app_version`) via `INSERT ... ON CONFLICT (instance_id) DO UPDATE`.
   - An instance seen within the last `15 min` whose `last_seen_at` is older than `3 min` (and not cleanly marked stopped on graceful shutdown) triggers the `instance_missing_heartbeat` Critical reason. Graceful `SIGTERM` marks `stopped_at = now()` so planned deploys/scale-downs do not false-alarm red!
6. **Fail-Open Circuit Breaker, Jittered Flusher & Completeness (fixes `PoC-2`, `PoC-3`, `PoC-6`):**
   - Deterministic per-instance flush jitter: `hash32(instanceId) % 10_000` ms (`0..10 s`).
   - Breaker: `3` consecutive write failures/timeouts (`3 000 ms`) → `OPEN` with backoff `30 → 60 → 120 → 240 → 300 s`, **independent jittered probe timer** (`±15%`), bounded `4 MB` / `5`-window ring buffer (oldest dropped to `dropped_events`).
   - Every failed flush logs a structured `logger.warn` with credential-scrubbed error code; per-window `flush_failures` and `conflict_dropped_rows` from flushing window `T` are recorded on window `T + 1`'s `apm_completeness_1m` row (reset every window, never cumulative).
   - Graceful shutdown registers via `registerDeferredShutdownHook('enterprise-apm-flush', ..., { deadlineMs: 2500 })` (`#12706`). On trigger, it fires the tiny `stopped_at = now()` heartbeat update immediately in parallel ahead of the partial-window flush (`partial = true`) so rolling-deploy `stopped_at` lands in a few milliseconds even on fast-exiting web pods. Per `.ai/lessons/shutdown-failure-reporting-must-not-block-cleanup.md`, every `reportTelemetryError` call inside shutdown and lifecycle catch blocks MUST be wrapped in its own `try/catch` with static `apm.<reason>` codes (degrading reporter failures to `logger.warn`) so a throwing reporter can never abort cleanup or leak timers/pools/hooks.

### 2. Two-Entrypoint Startup & Zero OSS Coupling

- **Web (`apps/mercato/src/instrumentation.ts` + `packages/create-app/template/src/instrumentation.ts`):**
  - Right after `maintenance` check (`instrumentation.ts:103`), when `enabledModuleIds.includes('apm') && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false) && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_APM, false) && parseBooleanWithDefault(process.env.OM_APM_ENABLED, true)`, dynamically imports `['@open-mercato', 'enterprise', 'modules', 'apm', 'bootstrap'].join('/')` with `/* webpackIgnore: true */ /* turbopackIgnore: true */` and calls `await mod.startApmRuntime({ role: 'server' })`. Checking both Enterprise/APM runtime flags is mandatory because `enabled-module-ids.generated.ts` is baked at `yarn generate`/image build time: an image built with APM enabled and launched with `OM_ENABLE_ENTERPRISE_MODULES=false` or `OM_ENABLE_ENTERPRISE_MODULES_APM=false` must stay a complete no-op at startup (not just `404` on HTTP/UI).
  - Only an explicit `ApmStartupFatalError` (Guard L1/L2 production policy violation) terminates startup using `const nodeProcess = process; nodeProcess.stderr.write(...); nodeProcess.exit(1)` — never literal `process.stderr` or `process.exit` (enforced alongside the constructed specifier `['@open-mercato', 'enterprise', 'modules', 'apm', 'bootstrap'].join('/')` and byte-identical `apps/mercato` ↔ `packages/create-app/template` parity by `packages/create-app/src/lib/template-instrumentation-runtime.test.ts:12-14, 26-28, 37`). Missing `OM_APM_DATABASE_URL` or transient connection errors degrade fail-open without crashing startup.
- **Workers (`packages/enterprise/src/modules/apm/generators.ts` + `register-worker.ts`):**
  - Relies on two small OSS bridges in prerequisite spec `#12692` (`packages/shared/src/lib/telemetry/runtime.ts` + `packages/queue/src/worker/runner.ts` + `packages/telemetry/src/provider/otlp-provider.ts`):
    1. `registerWorkerTelemetryStarter(id, starter)` / `startWorkerTelemetryObservers()` invoked once inside `runWorker()` right after `initTelemetry()` (covering `worker --all`, single-queue workers, and `workflows` CLI workers);
    2. `withTelemetryTracingSuppressed(fn)` delegating to OTel's `suppressTracing` when an OTel runtime is active (no-op otherwise), so APM's own PG queries never emit OTel spans in dual mode without importing `@opentelemetry/*` in Enterprise.
  - `packages/enterprise/src/modules/apm/generators.ts` (`bootstrapRegistration`) imports ONLY the zero-dependency `register-worker.ts`, which checks `parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false) && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_APM, false) && parseBooleanWithDefault(process.env.OM_APM_ENABLED, true)` and dynamically imports `./bootstrap` only when invoked inside `runWorker()`. Short CLI commands, web routes, and build-enabled/runtime-disabled worker processes never load `pg` or APM runtime code via `bootstrap-registrations.generated.ts`. `bootstrap.ts` (`startApmRuntime`) defensively enforces the same three runtime flags as a fail-closed no-op guard before initializing any collectors, samplers, PG pool, auto-migrations, or rollups.

### 3. PostgreSQL Isolation Guards L1 & L2 (`lib/storage/guard.ts`)

- **Guard L1 (`same_as_app_database`) — HARD BLOCK everywhere (zero override):**
  1. Compares `(current_database(), pg_database.oid)` against main app DB fingerprint (when `DATABASE_URL` is configured).
  2. Checks `to_regclass('public.mikro_orm_migrations')`, `to_regclass('public.tenants')`, and `to_regclass('public.users')` in the APM DB; any match fails with `same_as_app_database`.
- **Guard L2 (`same_pg_cluster`) — Defense-in-depth:**
  1. Compares `(pg_postmaster_start_time(), version(), inet_server_addr(), inet_server_port())` against main app DB.
  2. When matched and `OM_APM_ALLOW_SHARED_PG_CLUSTER !== 'true'`:
     - In `NODE_ENV=production` at startup: throws `ApmStartupFatalError('same_pg_cluster')` naming `OM_APM_ALLOW_SHARED_PG_CLUSTER=true` → process exits with code `1`.
     - Outside production: logs warning and sets `sharedClusterWarning: true` for the UI `<Alert status="warning">`.
- **Startup APM DB Unavailability Policy (Fail-Open):**
  - If `OM_APM_DATABASE_URL` is unreachable at startup, APM MUST NOT exit; it enters `isolationState = 'unverified_pending_probe'`, buffers in the `4 MB` ring buffer (refusing writes until verified), and runs Guard L1/L2 on the first successful background probe. If that deferred probe fails Guard L1 or production Guard L2, APM transitions permanently to `permanently_disabled_isolation_violation`, drops buffers, logs `logger.error` + `reportTelemetryError`, and surfaces an error banner in the UI — never crashing live traffic.
  - All driver error messages, URLs, and causes are scrubbed before logging, `reportTelemetryError`, or `GET /api/apm/probe` exposure per `.ai/lessons/redact-url-authority-credentials-before-telemetry-export.md`: strip the complete URL authority user-info prefix through the **final `@`** while preserving scheme, host, and port (covering multiple `@` characters, percent-encoded credentials, username-only authorities, scheme-relative `//user:pass@host` URLs, and IPv6 hosts), plus Bearer tokens and `password=`/`token=`/`secret=` query or fragment parameters.

### 4. Health Status Evaluation (`lib/health.ts`)

Evaluated server-side in `GET /api/apm/overview` over the selected window (using the latest `5m` / `1m` slice for live health signals and full window for SLO compliance) with explicit reason codes and a 24-slice `windowSlices` history strip returned for translated UI display:
- **Paused (`paused` — info/neutral, highest precedence when configured):** `collectionEnabled === false` (`OM_APM_ENABLED=false`). Suppresses both false-green `healthy` and false-red `instance_missing_heartbeat` while live collection is stopped; trailing slices after pause are marked `'paused'` and the UI renders a non-green historical view.
- **Critical (`critical` — red):** `err5xxRate >= OM_APM_CRITICAL_5XX_PCT` (default `1%`) OR `p95Ms > 2 * OM_APM_SLO_LATENCY_MS` OR any active instance missed heartbeat `> 3 min` without graceful `stopped_at` OR any read-replica reports `om.db.replica.healthy === 0` OR sustained `pg_pool_pending > 0` OR circuit breaker open / storage unreachable.
- **Degraded (`degraded` — yellow):** `sloCompliancePct < OM_APM_SLO_TARGET_PCT` (default `99%`) OR `p95Ms > OM_APM_SLO_LATENCY_MS` OR `eventLoopExcessP99Ms > 50` OR `pgPoolUtilizationPct >= 80` OR elevated replica lag (`> 5 000 ms`) OR any tenant breaches SLO / `5xx >= OM_APM_CRITICAL_5XX_PCT` OR telemetry loss detected (`hasLoss === true`).
- **Healthy (`healthy` — green):** no Paused, Critical, or Degraded triggers AND at least one active reporting instance (`no_traffic` state distinguished explicitly when zero HTTP requests occurred while instances are heartbeating).

### 5. CLI & Module Setup

- **CLI (`packages/enterprise/src/modules/apm/cli.ts`):** `yarn mercato apm migrate` MUST enforce both runtime Enterprise/APM activation flags (`parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false) && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_APM, false)`, failing closed with a non-zero exit when either is disabled; permitted when `OM_APM_ENABLED=false` so operators can prepare schemas while collection is paused) AND `verifyIsolationGuards()` (Guard L1 hard block against the main app DB + Guard L2 production shared-cluster policy unless `OM_APM_ALLOW_SHARED_PG_CLUSTER=true`) BEFORE acquiring `pg_advisory_lock` and executing pending versioned SQL migrations on `OM_APM_DATABASE_URL`.
- **Module setup:** `setup.ts` is intentionally omitted (matching `database_usage`): `apm.view` is strictly an installation-superadmin feature covered by superadmin wildcard grants and MUST NEVER be seeded onto tenant roles.
- **Commands & Events:** N/A — strictly read-only operational dashboard in this version (zero user-initiated writes or domain events).

---

## Data Models

**Main Application Database:** **Zero tables / zero ORM entities.** Both mandatory module-root declarations (`packages/enterprise/src/modules/apm/privacy.ts` exporting `privacy: PrivacyModuleDeclaration = { dataClasses: [] }` and `packages/enterprise/src/modules/apm/data-exit.ts` exporting `export const dataExit: DataExitModuleDeclaration = {}` + `export default dataExit`, matching `.ai/docs/module-development.md:106` and `packages/cli/src/lib/scaffold/templates/module-files.ts:100`) include explanatory comments documenting that the module owns no main-DB tables and that `apm_tenant_health_*` in the external APM database stores strictly non-PII operational aggregates auto-expired by retention (`14d`/`60d`, opt-out via `OM_APM_TENANT_ATTRIBUTION=off`).

**External PostgreSQL 15+ Schema (`packages/enterprise/src/modules/apm/lib/storage/migrations/`):**
Stored as TypeScript migration modules (`001_init.ts`, registered in `index.ts`) so `packages/enterprise/build.mjs` (`scripts/build-package.mjs:98, 186`, which only compiles `src/**/*.{ts,tsx}` and copies `.json`) emits them into `packages/enterprise/dist/` cleanly for both monorepo and standalone consumers without raw `.sql` asset omission. Tracked in `apm_schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL)`, serialized via `pg_advisory_lock(hashtext('om_apm_migrate'))`. Includes `IMMUTABLE` SQL aggregate `apm_sum_hist(int4[])` for element-wise 22-bucket histogram summing.

### Partitioned Tables (Daily `PARTITION BY RANGE (bucket_ts)`)

1. **`apm_http_buckets_1m` (`48h`) / `_5m` (`14d`) / `_1h` (`90d`):**
   - `bucket_ts timestamptz NOT NULL`, `instance_id text NOT NULL` *(`_1m` only)*, `route_key text NOT NULL`, `module_id text NOT NULL DEFAULT ''`, `req_count int4`, `ok_count int4`, `err_5xx_count int4`, `conflict_409_count int4`, `slo_met int4`, `slo_total int4`, `apdex_s int4`, `apdex_t int4`, `apdex_f int4`, `buckets_all int4[]` (22), `buckets_ok int4[]` (22), `partial boolean` *(`_1m` only)*.
   - PK: `_1m`: `(bucket_ts, instance_id, route_key)`; `_5m`/`_1h`: `(bucket_ts, route_key)`. Index on `_5m`/`_1h`: `(route_key, bucket_ts DESC)`.
2. **`apm_signal_buckets_1m` (`48h`) / `_5m` (`14d`) / `_1h` (`90d`):**
   - `bucket_ts timestamptz NOT NULL`, `instance_id text NOT NULL` *(`_1m` only)*, `series_id varchar(16) NOT NULL`, `signal_type text NOT NULL` (`'runtime' | 'db_pool' | 'db_replica' | 'cache' | 'queue' | 'conflict' | 'command' | 'encryption' | 'enricher'`), `metric_name text NOT NULL`, `target_key text NOT NULL`, `variant text NOT NULL DEFAULT ''`, `sample_count int4`, `pod_count int4 NOT NULL DEFAULT 1` *(`_5m`/`_1h`)*, `val_sum float8`, `val_min float8`, `val_max float8`, `hist int4[]`, `partial boolean` *(`_1m` only)*.
   - PK: `_1m`: `(bucket_ts, instance_id, series_id)`; `_5m`/`_1h`: `(bucket_ts, series_id)`. Index on `_5m`/`_1h`: `(signal_type, metric_name, bucket_ts DESC)`.
3. **`apm_tenant_health_raw_5m` (`24h`) / `_5m` (`14d`) / `_1h` (`60d`):**
   - `bucket_ts timestamptz NOT NULL`, `instance_id text NOT NULL` *(`raw_5m` only)*, `tenant_id text NOT NULL` (lowercase UUID, `'__other__'`, or `'__unscoped__'`), `req_count int4`, `err_5xx_count int4`, `conflict_409_count int4`, `slo_met int4`, `slo_total int4`, `buckets_all int4[]`, `queue_jobs int4`, `queue_failed int4`, `queue_ms_sum float8`.
   - PK: `raw_5m`: `(bucket_ts, instance_id, tenant_id)`; `_5m`/`_1h`: `(bucket_ts, tenant_id)`. Index on `_5m`/`_1h`: `(tenant_id, bucket_ts DESC)`.
4. **`apm_completeness_1m` (`14d`) & `apm_completeness_1h` (`30d`):**
   - `apm_completeness_1m`: PK `(bucket_ts, instance_id)`, columns: `dropped_events`, `flush_failures`, `breaker_open_seconds`, `route_overflow_hits`, `tenant_overflow_hits`, `conflict_dropped_rows` (`int4 NOT NULL`).
   - `apm_completeness_1h`: PK `(bucket_ts)` (cluster rollup retained `30d` for `range=30d` overview visibility).
5. **`apm_instance_heartbeats` (unpartitioned, rows pruned after `7d` unseen):**
   - `instance_id text PRIMARY KEY`, `role text NOT NULL` (`'server' | 'worker'`), `hostname text NOT NULL`, `pid int4 NOT NULL`, `app_version text`, `started_at timestamptz NOT NULL`, `last_seen_at timestamptz NOT NULL`, `stopped_at timestamptz`.

### Exact Rollup, Query & Write Semantics

- **Session timezone & explicit UTC partition boundaries:** Every raw `new Pool(...)` / `new Client(...)` in `lib/storage/postgres.ts` and `lib/storage/guard.ts` MUST spread `...getPgSessionConfig()` (`@open-mercato/shared/lib/db/session`) to satisfy the repo-wide CI guard (`packages/shared/src/lib/db/__tests__/pg-session-coverage.test.ts:46-87`). Because `getPgSessionConfig()` applies `OM_DB_DEFAULT_TIMEZONE`, all daily partition creation/pruning and `date_trunc` / bucket-boundary SQL MUST use explicit UTC boundaries (`AT TIME ZONE 'UTC'` or ISO `Z` literals) so non-UTC session timezones cannot shift daily partition boundaries.
- **Transactional per-window writes (`writeWindow`):** all batches for a single window execute inside one PostgreSQL transaction (`INSERT ... ON CONFLICT DO NOTHING`) so transient retries roll back cleanly without inflating `conflict_dropped_rows`.
- **Idempotent rollups & retention:** every `60 s` under `pg_try_advisory_lock(hashtext('om_apm_rollup'))` (timeout `10 s`, delayed watermark `now - 120 s`), recomputes sliding windows directly from raw `_1m` via `ON CONFLICT DO UPDATE SET` using `SUM(...)`, `apm_sum_hist(...)`, `MIN(val_min)`, `MAX(val_max)`, and exact `pod_count = COUNT(DISTINCT instance_id)`. Because `ON CONFLICT DO UPDATE SET` overwrites each touched target bucket, every rollup lower bound MUST snap to the exact target UTC bucket boundary before filtering raw rows so mid-5m or mid-hour runs never aggregate only a trailing suffix and truncate previously completed leading buckets: `[floorUtc5m(now - 15m), now - 2m)` for `_5m` rollups (e.g. `to_timestamp(floor(extract(epoch from (now() - interval '15 minutes')) / 300) * 300)` or pre-snapped UTC ISO `Z` parameter) and `[date_trunc('hour', (now() - interval '3 hours') AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', now - 5m)` for `_1h` rollups (HTTP, Signal, and `apm_completeness_1m → apm_completeness_1h`, all well within `48h` raw `_1m` retention). Tenant Health `_5m` (`raw_5m → _5m`) and `_1h` (`raw_5m`/`_5m → _1h`) MUST apply the same exact UTC bucket-boundary lower-bound alignment (`floorUtc5m(now - 15m)` for `_5m` and UTC hour truncation of `now - 3h` for `_1h`). Pre-creates daily partitions 3 days ahead and drops expired partitions.
- **Gauge vs counter read semantics on `apm_signal_buckets_*`:** gauges (`runtime`, `db_pool`, `db_replica`) report per-pod average `SUM(val_sum) / NULLIF(SUM(sample_count), 0)` and worst-pod peak `MAX(val_max)`; counters (`conflict`, `cache` ops, `om.db.read_routing.decisions`, `om.encryption.dek_cache`) report cluster totals `SUM(val_sum)`.
- **`range → table` query mapping & cold-start fallback:** `1h` reads `_1m`; `6h` and `24h` read `_5m` (automatically falling back to `_1m` when `_5m` has zero rows yet on a fresh install, so charts populate right after the first `~1m` flush instead of waiting `~7–10 min` for `_5m` rollups); `7d` and `30d` read `_1h` (and `apm_completeness_1h` for `7d`/`30d`). Live health evaluation and latest PG-pool / replica / runtime KPI snapshots always read the trailing `5m` tail from `_1m` + `apm_instance_heartbeats`, eliminating the `2–5 min` rollup watermark lag.
- **Raw `pg` result normalization (`.ai/lessons/normalize-raw-sql-result-types-before-json-responses.md`):** Because `pg` returns `int8` (`COUNT`/`SUM`) aggregates as strings (or `bigint`) and `timestamptz` columns as `Date | string`, the storage/route boundary MUST normalize every numeric counter/gauge with `Number(...)` (finite-checked) and every timestamp to an ISO-8601 string before JSON serialization. API unit tests MUST exercise driver-like string/`bigint` counters and string timestamps.

---

## API Contracts

All `/api/apm/*` routes live under `packages/enterprise/src/modules/apm/api/`, export `metadata` (`requireAuth: true`, `requireFeatures: ['apm.view']`, `skipApmTracking: true`) and `openApi`, validate query params with **Zod**, authorize via `authorizeApmRequest(req, ctx.auth)` (fail-closed `404` whenever `!OM_ENABLE_ENTERPRISE_MODULES || !OM_ENABLE_ENTERPRISE_MODULES_APM`, plus `isLiveInstallationSuperAdmin` for interactive human sessions only — rejecting API keys, portal users, and impersonated sessions), and return **`Cache-Control: private, no-store`** (plus dispatcher backstop in `packages/core/src/api/dispatcher.ts` matching `applyDatabaseUsageNoStoreHeaders`).

**Request-path cost & container ownership (`.ai/lessons/request-path-work-runs-per-call.md`):**
- Both `GET /api/apm/overview` and `GET /api/apm/probe` MUST consume the dispatcher-supplied `ctx.auth` (avoiding a second `getAuthFromRequest` call) and reuse `getRequestScopeContainer() ?? await createRequestContainer()` at most once per handler (matching `backups/lib/authorization.ts:247`).
- **Expected SQL statement budget per request:** `GET /api/apm/overview` cache hit = live superadmin check (`isLiveInstallationSuperAdmin` in `packages/core/src/modules/auth/lib/installationSuperAdmin.ts:72-127`: `3` main-DB statements on the per-user `UserAcl` path or `5` on the standard role-based `UserRole`/`RoleAcl` path, plus an optional `encryption_maps` lookup on `em.fork()` and dispatcher RBAC queries when uncached; `0` APM-DB statements); cache miss = same auth check + `1` bounded read-only `tenants` transaction (`BEGIN`, `SET LOCAL statement_timeout`, `SELECT`, `COMMIT` = `4` main-DB statements including transaction control) + batched external APM-DB reads; `GET /api/apm/probe` = same auth check + `1` external APM-DB probe query.

**Installation-wide DI cache:** `GET /api/apm/overview` wraps `container.resolve('cache')` calls inside `runWithCacheTenant(null, ...)` (matching `database_usage/lib/snapshotService.ts:250-287`) with key `apm:v1:overview:${dbFingerprintHash}:${range}` and millisecond TTLs (`15_000` for `1h`/`6h`, `60_000` for `24h`+), preventing per-tenant cache partitioning across superadmin sessions. Because `packages/cache/src/service.ts:187-190, 268-296` silently skips unscoped `runWithCacheTenant(null, ...)` writes when `CACHE_PERSISTENCE_ENCRYPTION_MODE=write` unless explicitly whitelisted, Phase 3 MUST add `'apm:*'` to `UNSEALED_GLOBAL_CACHE_KEY_PATTERNS` in `packages/core/src/bootstrap.ts:207-223` (alongside `'database_usage:*'`, covered by a unit test). Cold-start / empty responses (`no_traffic` or `unconfigured`) bypass the long cache (uncached or `<= 5_000 ms` TTL) so opening the dashboard right after startup switches to `healthy` as soon as the first `~1m` flush lands.

| Endpoint | Query (Zod) | DI Cache (`runWithCacheTenant(null, ...)`) | Response Shape |
|---|---|---|---|
| `GET /api/apm/overview` | `range: z.enum(['1h', '6h', '24h', '7d', '30d']).default('24h')` | Key `apm:v1:overview:${dbKeyHash}:${range}`, TTL `15_000 ms` (`1h/6h`) / `60_000 ms` (`24h+`), bypass/`<= 5_000 ms` for `no_traffic`/`unconfigured`, tags `['apm:overview']` | `{ configured: boolean, collectionEnabled: boolean, health: { status: 'healthy' \| 'degraded' \| 'critical' \| 'paused' \| 'no_traffic' \| 'unconfigured', reasons: string[], windowSlices: ('healthy' \| 'degraded' \| 'critical' \| 'paused' \| 'idle')[], activeInstances: { server: number, worker: number, missing: number }, activeTenants: number, reqPerMin: number }, kpis: { reqCount, p50Ms, p95Ms, p99Ms, sampleCount, lowConfidence, err5xxRate, conflict409Count, sloCompliancePct, sloTargetMs, sloTargetPct, apdex, cacheHitRatio, cacheFallbackActive, pgPoolUsed, pgPoolMax, pgPoolPending, replicas: { pool, healthy, lagMs }[], eventLoopExcessP99Ms, heapUsedMb, cpuPct, queueJobs, queueFailedRate, queueWaitP95Ms, queueStatusHref: '/backend/config/queues-status' }, latencySeries: { bucketTs, p50Ms, p95Ms, okP95Ms, sloTargetMs }[], trafficSeries: { bucketTs, reqCount, err5xxCount, conflict409Count }[], runtimeSeries: { bucketTs, eventLoopExcessP99Ms, heapUsedMb, pgPoolUsed, pgPoolPending }[], topEndpoints: { routeKey, moduleId, reqCount, p50Ms, p95Ms, lowConfidence, err5xxRate, conflict409Count, sloCompliancePct }[], tenantHealth: { hidden: boolean, items: { tenantId, tenantName: string \| null, reqCount, p95Ms, lowConfidence, err5xxRate, conflict409Count, sloCompliancePct, queueJobs, queueFailed }[] }, instances: { instanceId, role, hostname, appVersion, lastSeenAt, status: 'active' \| 'missing' \| 'stopped' }[], completeness: { hasLoss, droppedEvents, flushFailures, breakerOpenSeconds, conflictDroppedRows, routeOverflowHits, tenantOverflowHits }, warnings: { sharedClusterWarning: boolean, isolationViolation: boolean } }` |
| `GET /api/apm/probe` | None | Uncached | `{ configured: boolean, ok: boolean, latencyMs: number, isolationState: string, partitionHorizonDays: number \| null, detail?: string }` (all error strings scrubbed) |

**Tenant Health hiding & names:** `tenantHealth.hidden` is `true` when `OM_APM_TENANT_ATTRIBUTION === 'off'` OR when the installation has `<= 1` active non-deleted tenant (or `<= 1` distinct real tenant observed when main-DB lookup is unavailable). `tenantName` is resolved best-effort via one lightweight `tenants` lookup (`id, name`) executed by awaiting `em.transactional(...)` cleanly inside a read-only transaction with `SET LOCAL statement_timeout = <timeoutMs>` (`300–500 ms`, default `400 ms`) so PostgreSQL cancels the query server-side and settles before handler return. If an application-side timer race is added on top, wrap the lookup in `runWithRequestScopeAcquisition(...)` (`packages/shared/src/lib/di/request-scope.ts:67-73`) so `runInOwnedRequestScope` awaits settlement before disposing `em` (never closing the EM underneath an in-flight query per `.ai/lessons/request-path-work-runs-per-call.md`), AND attach `.catch(() => undefined)` to the returned promise so late rejections after timeout cannot surface as `UnhandledPromiseRejection` (note that for bodyful `NextResponse.json`, `runInOwnedRequestScope` at `request-scope.ts:124-154` awaits pending acquisitions before closing `ReadableStream`, so server-side `SET LOCAL statement_timeout` remains essential to bound HTTP response completion). On timeout/failure, fall back immediately to `null` (UI renders a truncated UUID) and observed-tenant count so main-DB latency never stalls `GET /api/apm/overview`.

When `OM_APM_DATABASE_URL` is unset, `GET /api/apm/overview` returns `200` with `configured: false` and `health.status: 'unconfigured'` so the UI renders an onboarding setup card instead of an error state. When `OM_APM_ENABLED=false`, `GET /api/apm/overview` remains readable with `collectionEnabled: false` and `health.status: 'paused'` so operators can inspect prior data in a clearly marked non-green historical view while collection is paused. When the external APM DB is configured but unreachable, `GET /api/apm/overview` returns `503` with a degraded envelope.

**Availability boundaries (embedded dashboard):** External `OM_APM_DATABASE_URL` isolates metric writes and `GET /api/apm/overview` analytics from the main transactional DB, keeping the dashboard responsive during partial degradations (slow business modules, heavy endpoints, queue backlogs). However, `/backend/config/performance-monitoring` and `/api/apm/*` still run inside the Open Mercato web process and enforce fail-closed `isLiveInstallationSuperAdmin` against the main DB (never weakened to fail-open). If the main DB connection pool is completely exhausted or the web process is down/100% event-loop-saturated, the embedded dashboard will also degrade or fail — total-outage detection belongs to `GET /api/healthz` and external uptime/OTLP monitoring. Large K8s deployments may optionally route admin paths to a dedicated light web replica; a standalone out-of-band `mercato apm serve` process remains explicitly out of scope for Phase 1.

---

## Internationalization (i18n)

- Full 5-locale translations (`packages/enterprise/src/modules/apm/i18n/{en,de,es,pl,ko}.json`) covering nav title, status labels, health trigger reasons, KPI labels, chart tooltips/axes, `Sparkline` `ariaLabel`s, empty/unconfigured/degraded states, and table headers.
- Auth ACL feature catalog entries in `packages/core/src/modules/auth/i18n/{en,de,es,pl,ko}.json`: add `"auth.acl.features.apm.view"` in `en.json` matching the exact literal `title` in `packages/enterprise/src/modules/apm/acl.ts` (enforced repo-wide by `packages/core/src/modules/auth/__tests__/acl-feature-catalog.i18n.test.ts:91-115`), plus synced translations in `{de,es,pl,ko}.json` and `"auth.acl.modules.apm"` across all 5 locales.
- Zero hardcoded user-facing strings: verify with `yarn i18n:check` plus `yarn i18n:check-hardcoded` (noting `i18n:check-hardcoded` is Phase 1 advisory and exits `0`, so verification MUST assert zero hardcoded findings for `apm`).

---

## UI/UX & Frontend Architecture Contract

**Route:** `Settings → System → Performance Monitoring` (`/backend/config/performance-monitoring`), `pageOrder: 6`, `pageGroupKey: 'settings.sections.system'`, `pageContext: 'settings'`, `visible: (ctx?: { auth?: { canAccessInstallationAdmin?: () => Promise<boolean> } }) => ctx?.auth?.canAccessInstallationAdmin?.() ?? false` (matching `database_usage/backend/config/database-usage/page.meta.ts:23-24`).

**Single-Screen Layout (built strictly on `@open-mercato/ui` + DS semantic tokens; product-facing copy free of internal storage/bucket jargon):**
1. **Header & Hero Health Banner:** `PageHeader` (`description` prop — not `subtitle` — e.g. *"Real-time application health, latency SLOs, runtime capacity, and multi-tenant reliability."* — avoid exposing internal DB/storage implementation details in page copy) + range selector using `SegmentedControl` / `SegmentedControlItem` (`1h / 6h / 24h / 7d / 30d`, per `packages/ui/AGENTS.md:85`) + manual Refresh `Button` → full semantic-tinted Hero Health Banner (`status-success-bg`/`border` for `Healthy` with prominent check icon & `All systems healthy` headline, switching cleanly to `status-warning-*` for `Degraded`, `status-error-*` for `Critical`, `status-info-*` for `Paused` historical view, and `status-neutral-*` for `No traffic`), triggered reason chips, compact scale summary (`req/min`, active `server`/`worker` instances, active tenants, global `p95`, SLO %), and a **24-slice window health/uptime strip** (`health.windowSlices`, with trailing hatched/unmonitored slices when `paused`) so healthy installations read unmistakably green at a glance. Optional `<Alert status="information">` when `collectionEnabled === false`, `<Alert status="warning">` when telemetry loss, missing heartbeat, or dev shared-cluster warning is active, and a clean `<EmptyState>` setup guide when `configured === false`.
2. **KPI Grid (8 `KpiCard`s):** Each `KpiCard` pins `appearance="default"` (avoiding `minimal`'s suppression of `neutral` signals), keeps high-contrast scalar values on `text-card-foreground` (`KpiCard.tsx:188, 198`; `value: number | null` + `formatValue`/`suffix`), surfaces per-metric health via `KpiCard`'s built-in `signal` prop (`SignalBadge` — `success` / `warning` / `error` / `neutral`, forced to neutral `Historical` when `health.status === 'paused'`; because `KpiCard.tsx:184-192` skips rendering `signal` when `value === null`, `no_traffic`/`paused` cards with `value === null` surface their status badge in `footer` or `headerAction`) plus a subtle semantic top accent border, and places secondary breakdowns in `footer` (matching `KpiCard`'s prop contract): Throughput (`req/min`, footer: total count), Latency (`p95Ms`, footer: `p50`/`p99`, `sampleCount`, *low confidence* badge), Errors (`err5xxRate`, footer: `409` count), SLO & Apdex (`sloCompliancePct`, footer: Apdex & target), PG Pool & Read-Replicas (utilization %, footer: `used/max`, `pending`, replica status/lag), Event Loop & Heap (`eventLoopExcessP99Ms` labeled *"ms loop lag (p99)"* rather than internal *"excess p99"*, footer: `heapUsedMb` & CPU %), Cache Hit Ratio (`cacheHitRatio`, footer: `fallback_active` indicator), Queues (`queueWaitP95Ms`, footer: failed rate + link to `/backend/config/queues-status`).
3. **Main Charts (via additive `ComposedSeriesChart` in `@open-mercato/ui/backend/charts`, dynamically loaded with `ssr: false` inside `@open-mercato/ui`, zero direct `recharts` imports in `packages/enterprise`):**
   - **HTTP Latency (`ComposedSeriesChart` inside a host card with title + subtitle *"p95 latency across all instances vs SLO target"*):** `2xx/3xx p95` as an `area` series in `'emerald'` (`var(--chart-emerald)`), `all p95` as a `line` series in `'blue'` (`var(--chart-blue)`), and `sloTargetMs` as a dashed horizontal `referenceLine` in `'amber'` (`var(--chart-amber)`). All series colors use named tokens (`'emerald'`, `'blue'`, `'amber'`, `'rose'`, `'orange'`) or `var(--chart-*)` accepted by `resolveChartColor` (`ChartUtils.tsx:161-190`) — never bare `'--chart-*'` strings.
   - **Throughput & Errors (`ComposedSeriesChart` with dual Y-axes):** `reqCount` (`'emerald'` `area`) on the **left Y-axis** and `err5xxCount` (`'rose'` `line`) + `conflict409Count` (`'orange'` `line`) on the **right Y-axis** with a minimum right-axis ceiling floor (e.g. `>= 20` errors) so `0–2` routine errors stay calm near the baseline in `Healthy` while real error spikes stand out clearly instead of being crushed by `400–500 req/min` traffic scale.
   - **Runtime Sparklines:** inline `Sparkline`s (with translated `ariaLabel`, subtle area fill, and semantic status badge alongside per-pod average vs worst-pod peak) for Event Loop Lag (p99), Heap, and PG Pool.
4. **Cluster Strip & Two Diagnostic Tables on the Same Screen (via `<TopNTable bare />` inside one outer card frame):**
   - **Active & Recent Instances + Read-Replicas strip** (`instances[]` & `kpis.replicas[]`, green-tinted for healthy active nodes, red for missing heartbeats / unhealthy replicas, neutral/stale when `paused`);
   - **Top 10 Slowest / Highest-Impact Endpoints** (`routeKey`, `reqCount`, `p95`, `5xx %`, `409`, SLO %): since `TopNTable` has no built-in sorting props, render the external sort toggle (`SegmentedControl`: `p95` / `impact` / `5xx`) and `<TopNTable bare />` inside a single outer card frame so it satisfies `om-ds/no-nested-frames` (`.ai/ds-rules.md:398-414`);
   - **Tenant Health** (hidden automatically when single-tenant or `OM_APM_TENANT_ATTRIBUTION=off`; shows `tenantName` with truncated UUID fallback, ranked by `p95`, `5xx %`, `409`, SLO %, and queue jobs via `<TopNTable bare />` in one outer card frame).

### Frontend Architecture Contract

#### 1. Server/Client Boundary Map

| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/backend/config/performance-monitoring` | `backend/config/performance-monitoring/page.tsx` | `ApmDashboardClient`, `ApmChartsSection`, `ApmTablesSection`, `ApmSetupState` | `GET /api/apm/overview` & `GET /api/apm/probe` via `apiCall` | `page.tsx` verifies `isLiveInstallationSuperAdmin` server-side and renders `Page` shell; zero page-root `"use client"` |

#### 2. `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `components/ApmDashboardClient.tsx` | Range selector state, manual refresh & `apiCall` fetch lifecycle, live probe button | `page.tsx` | None (dynamically loads `ApmChartsSection`) | `AbortController` cleanup on range switch/unmount | Full-page server reload on every range change |
| `components/ApmChartsSection.tsx` | Interactive `ComposedSeriesChart` (`@open-mercato/ui/backend/charts`, dual-axis & dashed SLO reference line) + runtime `Sparkline`s (`next/dynamic` `ssr: false`) | `ApmDashboardClient` | Recharts encapsulated inside `@open-mercato/ui/backend/charts` (zero direct `recharts` import in `@open-mercato/enterprise`) | `ssr: false` prevents Recharts hydration mismatch | Importing Recharts directly in page root or `packages/enterprise` (forbidden / undeclared) |
| `components/ApmTablesSection.tsx` | Client sort toggle (`SegmentedControl`: `p95` / `impact` / `5xx`) + `<TopNTable bare />` in one outer card frame per table (`om-ds/no-nested-frames`) | `ApmDashboardClient` | None (`TopNTable`, `SegmentedControl`, `StatusBadge`) | Pure derived state; zero timers/listeners | Extra API round-trips to re-sort 10 rows |
| `components/ApmSetupState.tsx` | Interactive "Test connection" button calling `GET /api/apm/probe` via `apiCall` when unconfigured/degraded | `ApmDashboardClient` | None (`Alert`, `Button`, `EmptyState`) | `AbortController` cleanup | Static error text without live retry |

#### 3. Client Blob Guardrail
- All 4 client islands are budgeted at **`<= 300 LOC`** each. Shared formatting, status-to-token `StatusMap`, and threshold labels live in pure non-client `components/apmFormatters.ts`.
- `ApmChartsSection` loads via `next/dynamic(..., { ssr: false, loading: () => <ApmChartsLoading /> })`, where `<ApmChartsLoading />` passes a translated `label` from `useT()` to `<LoadingMessage label={t('apm.charts.loading', 'Loading charts...')} />` (matching `LoadingMessage`'s required `label: string` prop in `packages/ui/src/backend/detail/LoadingMessage.tsx:7`, or rendering `<Spinner />` matching `LineChart.tsx:54-58`), keeping Recharts strictly inside `/backend/config/performance-monitoring`.

#### 4. Budgets

| Budget | Default target | Spec value |
|---|---|---|
| Generated backend page-root `"use client"` | 0 new unallowlisted | **0** (`page.tsx` is a Server Component) |
| Touched client page/root files over 300 LOC | 0 unless justified | **0** (all 4 islands `<= 300 LOC`) |
| Heavy browser libraries at page/provider root | 0 | **0** (Recharts confined to lazy `ApmChartsSection` via `@open-mercato/ui/backend/charts`) |
| Per-route hydration smoke test | required for changed interactive route | **Required** (`TC-APM-001` Playwright route load + range switch + zero hydration/console errors) |
| Performance evidence | static check + runtime/build/bundle/RSS signal | `yarn check:client-boundaries:fail` + `eslint.ds.config.mjs` APM override block (`node --require ./scripts/typescript-js-require-hook.cjs node_modules/eslint/bin/eslint.js --config eslint.ds.config.mjs packages/enterprise/src/modules/apm` + full `yarn lint:ds`) + Next build route-size output + Phase 4 Tier M A/B release gate |

#### 5. Provider / Bootstrap Scope

| Provider/bootstrap | Global? | Scope | Why | Exit criteria to narrow |
|---|---|---|---|---|
| `apps/mercato/src/instrumentation.ts` (+ template mirror) | Server-only | Next.js Node server startup | Dynamically loads `@open-mercato/enterprise/modules/apm/bootstrap` only when `apm` is enabled | Already server-only and inactive unless opt-in enabled |
| `packages/enterprise/src/modules/apm/generators.ts` → `worker/runner.ts` | Worker-only | Queue worker processes | Registers lazy APM starter invoked only inside `runWorker()` | Already zero-cost when `apm` is disabled or during short CLI commands |
| `apps/mercato/src/modules.ts` (+ template mirror, `id: 'apm'`) | Opt-in module entry | Gated on `OM_ENABLE_ENTERPRISE_MODULES=true && OM_ENABLE_ENTERPRISE_MODULES_APM=true` | Registers route metadata, read-only API, ACL, CLI, i18n; zero global client providers | Already opt-in; zero client bootstrap footprint |

#### 6. Test and Evidence Plan
- Self-contained Playwright integration specs (`packages/enterprise/src/modules/apm/__integration__/{meta.ts,TC-APM-001.spec.ts,TC-APM-002.spec.ts}`, where `meta.ts` declares `dependsOnModules: ['apm', 'auth']` and `requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_APM']` matching `backups/__integration__/meta.ts`): hydration smoke, range switching, KPI/chart/table rendering with seeded external APM rows, `Healthy`/`Degraded`/`Critical`/`Paused` banner states (verifying non-green historical view when `OM_APM_ENABLED=false`), unconfigured setup state + `GET /api/apm/probe`, non-superadmin `403`, and disabled `404` checks.
- Unit tests for OSS `ComposedSeriesChart` (`packages/ui/src/backend/charts/__tests__/ComposedSeriesChart.test.tsx`): dual Y-axes, right-axis ceiling floor, per-series `area`/`line`, dashed `referenceLines`, named tokens, and loading/error/empty states.
- Static gates:
  - `yarn check:client-boundaries:fail` (without `:fail`, the script exits `0` on violations).
  - Add an APM override block in `eslint.ds.config.mjs` (matching `data_exit` at lines 237–252, covering `packages/enterprise/src/modules/apm/**/*.tsx` so both `backend/**` and `components/**` escalate all 7 `recommended` DS rules to `'error'`, alongside `no-nested-frames` and `prefer-business-block` which already apply across `packages/enterprise/src/modules/**/*.tsx`), then verify scoped ESLint on both `packages/enterprise/src/modules/apm` and the new `packages/ui/src/backend/charts` files (passing `--max-warnings 0` because `eslint.ds.config.mjs:72` configures `packages/ui/src/backend/**/*.{ts,tsx}` rules at `'warn'`), plus full `yarn lint:ds`.
  - `yarn i18n:check` plus `yarn i18n:check-hardcoded` asserting zero hardcoded findings for `apm` (since `i18n:check-hardcoded` exits `0` in Phase 1 advisory mode).
- Runtime performance gate: Next.js route bundle size + Phase 4 Tier M A/B and fail-open soak evidence.

---

## Configuration & Dev Setup

- **Docker Compose (`starters/docker/compose.infra.yml`, byte-aligned root `docker-compose.yml` with 4-line backcompat header + byte-identical canonical body verified by `scripts/__tests__/root-compose-backcompat.test.mjs`, and standalone `packages/create-app/template/docker-compose.yml`):** Add lightweight `apm-postgres` service under `profiles: [apm]` (matching `keycloak`/`localstack`/`verdaccio` optional infra conventions so default `yarn infra:up` stays untouched for OSS developers), using the same `@sha256:`-pinned Postgres image as `postgres`, loopback port binding `${INFRA_BIND_HOST:-127.0.0.1}:${APM_POSTGRES_PORT:-5433}:5432` (passing `scripts/__tests__/compose-loopback-ports.test.mjs`), DB `open-mercato-apm`, and dedicated volume `apm_postgres_data`. Start locally with `docker compose --profile apm up -d`.
- **Docker full-app, Turbo, integration runner & CI parity (matching `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS`):**
  - Pass `OM_ENABLE_ENTERPRISE_MODULES_APM` as build `ARG`/`ENV` in root `Dockerfile` (all 3 stages: lines 35–37, 275–277, 489–491) and `packages/create-app/template/Dockerfile`, and in **both** `services.app.build.args` (`OM_ENABLE_ENTERPRISE_MODULES_APM`) AND runtime `services.app.environment` (`OM_ENABLE_ENTERPRISE_MODULES_APM`, `OM_APM_DATABASE_URL`, `OM_APM_ENABLED`, so the runtime fail-closed `404` gate, external DB connection, and collection kill switch all reach the container) across `starters/docker/compose.fullapp.yml`, `starters/docker/compose.fullapp.dev.yml`, their byte-aligned root backcompat duplicates `docker-compose.fullapp.yml` and `docker-compose.fullapp.dev.yml` (enforced by `scripts/__tests__/root-compose-backcompat.test.mjs`), and `packages/create-app/template/docker-compose.fullapp.yml` + `packages/create-app/template/docker-compose.fullapp.dev.yml`.
  - Add `"OM_ENABLE_ENTERPRISE_MODULES_APM"` to `turbo.json` `globalEnv` (line 4), `BUILD_SHAPING_ENV_KEYS` in `packages/cli/src/lib/testing/integration.ts:741-752` (integration build-cache invalidation), `ENTERPRISE_ENV_KEYS` in `packages/create-app/src/lib/gdpr-release-variants.test.ts:81-91`, and `.github/workflows/ci.yml` `env:` + parity regression test `scripts/__tests__/ci-enterprise-flags.test.mjs` (when CI builds/typechecks APM alongside `BACKUPS`). When CI enables `OM_ENABLE_ENTERPRISE_MODULES_APM: 'true'`, `TC-APM-*` MUST provision and drop its own isolated test APM database (never targeting the main app DB, which Guard L1 hard-blocks; e.g., creating a dedicated database on the ephemeral Postgres instance with `OM_APM_ALLOW_SHARED_PG_CLUSTER=true` in non-prod test setup or targeting a dedicated CI `OM_APM_DATABASE_URL`).
- **`.env.example` (mirrored to `packages/create-app/template/.env.example`):** Provide ready-to-use local default `OM_APM_DATABASE_URL=postgres://postgres:postgres@localhost:5433/open-mercato-apm` and `OM_ENABLE_ENTERPRISE_MODULES_APM=false` plus commented threshold/retention defaults. Note: `scripts/template-sync.ts:771-812` only auto-syncs *commented* `# KEY=` options, so uncommented `OM_ENABLE_ENTERPRISE_MODULES_APM=false` and `OM_APM_DATABASE_URL=...` lines MUST be added manually to both `apps/mercato/.env.example` and `packages/create-app/template/.env.example`.

| Environment Variable | Default | Description |
|---|---|---|
| `OM_ENABLE_ENTERPRISE_MODULES` | `false` | Master Enterprise gate |
| `OM_ENABLE_ENTERPRISE_MODULES_APM` | `false` | Opt-in module gate (enabling starts APM automatically) |
| `OM_APM_ENABLED` | `true` *(when module enabled)* | Emergency collection kill switch (`false` stops collector without disabling module) |
| `OM_APM_DATABASE_URL` | `postgres://postgres:postgres@localhost:5433/open-mercato-apm` in `.env.example` | External PostgreSQL 15+ connection URL (required in production; fail-open if unset) |
| `OM_APM_DATABASE_SSL` | `true` in prod / `false` in dev | Enables TLS on external APM PG pool |
| `OM_APM_DATABASE_SSL_REJECT_UNAUTHORIZED` | `true` | Enforces TLS certificate verification when SSL is enabled |
| `OM_APM_AUTO_MIGRATE` | `true` | Auto-applies versioned migrations under `pg_advisory_lock` (`false` + `yarn mercato apm migrate`) |
| `OM_APM_ALLOW_SHARED_PG_CLUSTER` | `false` | Production opt-in bypassing Guard L2 (`same_pg_cluster`); never bypasses Guard L1 |
| `OM_APM_TENANT_ATTRIBUTION` | `health` | `health` \| `off` (opt-out for per-tenant aggregation) |
| `OM_APM_SLO_LATENCY_MS` | `500` | Default latency SLO threshold (ms) and chart reference series |
| `OM_APM_SLO_TARGET_PCT` | `99` | Target SLO compliance (%) — below triggers Degraded |
| `OM_APM_CRITICAL_5XX_PCT` | `1` | `5xx` error-rate threshold (%) triggering Critical |
| `OM_APM_MAX_ROUTES` / `OM_APM_MAX_TENANTS` | `500` / `1000` | Per-window cardinality caps before folding into `__other__` |
| `OM_APM_RETENTION_5M_DAYS` / `OM_APM_RETENTION_1H_DAYS` | `14` / `90` | Rollup partition retention (days) |

---

## Migration & Backward Compatibility

- **Main app DB migrations:** **None** (zero main-DB entities).
- **External APM DB migrations:** Versioned TypeScript SQL migration modules in `packages/enterprise/src/modules/apm/lib/storage/migrations/` (`001_init.ts`, `index.ts`) compiled into `packages/enterprise/dist/` and executed automatically (`OM_APM_AUTO_MIGRATE=true`) or via `yarn mercato apm migrate`, in both paths only after passing the runtime Enterprise/APM activation flags (`OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_APM`) and `verifyIsolationGuards()` (Guard L1 hard block + Guard L2 prod policy) before acquiring `pg_advisory_lock`.
- **Backward compatibility:** Strictly additive Enterprise opt-in module (`packages/enterprise/src/modules/apm`) plus one additive chart export (`ComposedSeriesChart` in `@open-mercato/ui/backend/charts`); the two small OSS bridges (`registerWorkerTelemetryStarter` and `withTelemetryTracingSuppressed`) land in prerequisite PR `#12692`. Zero breaking changes; zero public driver contracts frozen.
- **Upgrade notes:** Ship `upgrade-notes/unreleased/2026-12-20-enterprise-apm.md`.

---

## Phasing & Implementation Plan

Prerequisite: OSS spec `.ai/specs/2026-12-15-apm-ingestion-seams.md` (PR `#12692`, merged `59ac7457114`) and its OSS implementation PR `#13440` (`feat/apm-ingestion-seams`, merged `cdae6648556`, shipping `registerTelemetryMetricObserver`, `registerTelemetryHttpObserver`, `registerTelemetryJobObserver`, `registerWorkerTelemetryStarter`, `startWorkerTelemetryObservers`, `withTelemetryTracingSuppressed`, and `MethodMetadata.skipApmTracking`) — **both landed on `main`**.

### Phase 1: External PostgreSQL Storage, Isolation Guards & Migrations
1. Scaffold `packages/enterprise/src/modules/apm/` (`index.ts`, `acl.ts`, `privacy.ts` with `dataClasses: []`, `data-exit.ts` with `export const dataExit: DataExitModuleDeclaration = {}` + `export default dataExit`, `cli.ts`, `lib/config.ts`, `lib/storage/{types,postgres,guard,migrations/index,migrations/001_init}.ts`) and add `apm-postgres` (`profiles: [apm]`, loopback binding, pinned digest) to `starters/docker/compose.infra.yml`, byte-aligned `docker-compose.yml`, and standalone `packages/create-app/template/docker-compose.yml`; add `OM_ENABLE_ENTERPRISE_MODULES_APM` parity across root `Dockerfile` (3 stages), `packages/create-app/template/Dockerfile`, `starters/docker/compose.fullapp*.yml` + root `docker-compose.fullapp*.yml` + `packages/create-app/template/docker-compose.fullapp*.yml` (`build.args` for `OM_ENABLE_ENTERPRISE_MODULES_APM` and runtime `environment` forwarding `OM_ENABLE_ENTERPRISE_MODULES_APM`, `OM_APM_DATABASE_URL`, and `OM_APM_ENABLED`), `turbo.json` `globalEnv`, `BUILD_SHAPING_ENV_KEYS` in `packages/cli/src/lib/testing/integration.ts:741-752`, `ENTERPRISE_ENV_KEYS` in `packages/create-app/src/lib/gdpr-release-variants.test.ts:81-91`, `.github/workflows/ci.yml` + `scripts/__tests__/ci-enterprise-flags.test.mjs` (if CI builds/typechecks APM alongside `BACKUPS`), and manually mirrored uncommented entries + commented defaults in `apps/mercato/.env.example` and `packages/create-app/template/.env.example`.
2. Implement versioned TypeScript SQL migrations (`lib/storage/migrations/001_init.ts` with `apm_sum_hist`, daily partitions for `http`, `signal`, `tenant_health`, `completeness`, plus `apm_instance_heartbeats` with `app_version`), `cli.ts` (`yarn mercato apm migrate`) enforcing runtime `OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_APM` flags and `verifyIsolationGuards()` (Guard L1 hard block + Guard L2 prod policy) before acquiring `pg_advisory_lock` and executing migrations, spreading `...getPgSessionConfig()` on every `new Pool(...)` / `new Client(...)` in `lib/storage/postgres.ts` and `lib/storage/guard.ts` with explicit UTC SQL boundaries (`AT TIME ZONE 'UTC'` / ISO `Z` literals) for daily partitions and `date_trunc`, advisory-locked rollups (`_1m → _5m`, `_1m → _1h`, `completeness_1m → _1h`, and Tenant Health `raw_5m → _5m → _1h` with exact `pod_count` and target-bucket UTC lower-bound snapping: `floorUtc5m(now - 15m)` for `_5m` and UTC hour-truncated `now - 3h` for `_1h`), partition pruner, raw `pg` numeric (`Number(...)`) and ISO timestamp normalization at the storage boundary, transactional `writeWindow()` wrapped in `withTelemetryTracingSuppressed`, and Guard L1/L2 (with full URL authority redaction through the final `@` covering multiple `@`, percent-encoded creds, username-only, scheme-relative URLs, IPv6 hosts, and query/fragment tokens, plus `unverified_pending_probe` deferred enforcement).
3. Add unit + live-Postgres tests verifying Guard L1 hard block, Guard L2 prod startup block + deferred outage disable, URL credential redaction edge cases through `reportTelemetryError` and probe payloads, raw `pg` string/`bigint` + string timestamp normalization, transactional rollback on mid-batch failure, idempotent `_5m`/`_1h` rollups (exact `pod_count`, gauge mean/peak vs counter sum, plus a live-Postgres rollup test executed at a mid-hour/mid-5m timestamp asserting leading `_5m` and `_1h` buckets for HTTP, Signal, Tenant Health, and Completeness retain all 5 / 60 minutes without truncation), partition horizon/pruning under non-UTC `OM_DB_DEFAULT_TIMEZONE`, `packages/shared/src/lib/db/__tests__/pg-session-coverage.test.ts`, `scripts/__tests__/root-compose-backcompat.test.mjs`, `scripts/__tests__/compose-loopback-ports.test.mjs`, and `yarn mercato apm migrate` (including refusing disabled Enterprise/APM runtime flags, rejecting the main app DB via Guard L1 with zero `apm_*` tables created, and enforcing Guard L2 in `NODE_ENV=production`).

### Phase 2: Collector Engine, 10 s Sampler, Heartbeat, Breaker & Two-Entrypoint Startup
1. Implement incremental double-buffered pre-aggregator (`1m` + `5m`, monotonic `rotate()`, per-boot `instance_id`), 10 s runtime & conditional `collectTelemetryMetrics()` sampler, `metricObserver` explicitly ignoring OTel runtime metrics (`nodejs.eventloop.*`, `process.memory.usage`, `v8js.memory.heap.used`) and adhering to exact OSS labels/units (`TelemetryHttpEvent.route`, `TelemetryMetricPoint`, `om.db.pool.connections` `state: 'idle' | 'used'`, seconds `* 1000` for `om.queue.wait_time` → `queueWaitP95Ms`, and `om.cache.operations` `op === 'get'` filter for `cacheHitRatio`), Tenant Health (HTTP + jobs), heartbeat tracking (firing `stopped_at` immediately in parallel on shutdown), fail-open circuit breaker (independent jittered probe, `4 MB` ring buffer, per-window `T+1` `flush_failures`/`conflict_dropped_rows`, `PoC-1..6` fixes), and `registerDeferredShutdownHook` (`#12706`) with every `reportTelemetryError` call inside shutdown/lifecycle catches wrapped in its own `try/catch` with static `apm.<reason>` codes.
2. Wire opt-in registration in `apps/mercato/src/modules.ts`, `apps/mercato/src/instrumentation.ts` (gating on `enabledModuleIds.includes('apm') && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false) && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES_APM, false) && parseBooleanWithDefault(process.env.OM_APM_ENABLED, true)`, using `const nodeProcess = process; nodeProcess.stderr.write(...); nodeProcess.exit(1)` for `ApmStartupFatalError` + constructed specifier, mirrored byte-identically to `packages/create-app/template/src/{modules,instrumentation}.ts`), zero-dep `packages/enterprise/src/modules/apm/{register-worker,generators}.ts` (`bootstrapRegistration` calling `registerWorkerTelemetryStarter` gated on the same three runtime flags before dynamic `import('./bootstrap')`), and defensive three-flag runtime gating at the top of `bootstrap.ts` (`startApmRuntime`).
3. Add unit tests covering `PoC-1..6` regressions, pull-ownership (skip pull when OTel active), dual-mode `OTel + APM` zero double-counting of `nodejs.eventloop.*`/`process.memory.usage`/`v8js.memory.heap.used`, exact OSS label/unit conversions (`state: 'used'`, `s` → `ms`, `op === 'get'`), Tenant Health HTTP + jobs with `0` tenant labels in OTel, dual-mode zero OTel DB spans from APM writes (`withTelemetryTracingSuppressed`), build-enabled / runtime-disabled no-op startup (when `enabledModuleIds` includes `'apm'` and worker bootstrap is registered, but `OM_ENABLE_ENTERPRISE_MODULES=false` or `OM_ENABLE_ENTERPRISE_MODULES_APM=false`, asserting zero collectors/samplers/PG pools/migrations/rollups start across `instrumentation.ts`, `register-worker.ts`, and `bootstrap.ts`), startup DB outage fail-open + deferred Guard L1/L2, graceful shutdown `stopped_at` + throwing-reporter cleanup isolation (zero leaked timers/pools/hooks), zero eager `pg` import from `register-worker.ts`, single-queue worker startup, and `packages/create-app/src/lib/template-instrumentation-runtime.test.ts`.

### Phase 3: Superadmin Read-Only API & Single-Screen Settings UI
1. Implement `lib/authorization.ts` (fail-closed `404` when either `OM_ENABLE_ENTERPRISE_MODULES` or `OM_ENABLE_ENTERPRISE_MODULES_APM` is off — combining `database_usage/lib/authorization.ts` `404` behavior with `isBackupsFlagEnabled`'s two-flag check — consuming `ctx.auth`, reusing `getRequestScopeContainer() ?? await createRequestContainer()`, `isLiveInstallationSuperAdmin`, interactive-only, `apm.view`, `Cache-Control: private, no-store`), `lib/health.ts` (status evaluator with `paused` precedence when `collectionEnabled === false`, trailing `5m` `_1m` tail + heartbeats, and 24-slice `windowSlices`), `GET /api/apm/overview` (with `runWithCacheTenant(null, ...)`, DB-fingerprinted cache key, `'apm:*'` added to `UNSEALED_GLOBAL_CACHE_KEY_PATTERNS` in `packages/core/src/bootstrap.ts:207-223`, millisecond TTLs with bypass/`<= 5_000 ms` on `no_traffic`/`unconfigured`, `_1m` cold-start chart fallback when `_5m` is empty, best-effort `tenantName` lookup awaiting `em.transactional(...)` with `SET LOCAL statement_timeout` cleanly — or `runWithRequestScopeAcquisition` + `.catch(() => undefined)` if raced — with UUID fallback, `collectionEnabled` flag, normalized raw `pg` types), `GET /api/apm/probe` (with full authority-credential redaction), and `/api/apm/` no-store backstop in `packages/core/src/api/dispatcher.ts`.
2. Add additive `ComposedSeriesChart` (`packages/ui/src/backend/charts/{ComposedSeriesChart,ComposedSeriesChartImpl,index}.tsx?`, supporting per-series `area`/`line`, dual Y-axes with right-axis floor, dashed `referenceLines`, and `ssr: false` dynamic loading) + unit tests (`packages/ui/src/backend/charts/__tests__/ComposedSeriesChart.test.tsx`), add an APM override block to `eslint.ds.config.mjs` (`packages/enterprise/src/modules/apm/**/*.tsx`), add `"auth.acl.features.apm.view"` (matching `apm/acl.ts` `title` verbatim) and `"auth.acl.modules.apm"` to `packages/core/src/modules/auth/i18n/{en,de,es,pl,ko}.json`, and build server-rooted `backend/config/performance-monitoring/{page,page.meta}.tsx?` (with `visible: (ctx?: { auth?: { canAccessInstallationAdmin?: () => Promise<boolean> } }) => ctx?.auth?.canAccessInstallationAdmin?.() ?? false`), `components/apmFormatters.ts`, and the 4 lean client islands (`<= 300 LOC`) implementing `PageHeader` (`description`), `SegmentedControl` range switcher, semantic Hero Health Banner + 24-slice uptime strip, `<Alert status="information">`, `KpiCard` (`appearance="default"`, `signal` + `value === null` fallback in `footer`/`headerAction`), `ComposedSeriesChart` using named tokens (`'emerald'`, `'blue'`, `'amber'`, `'rose'`, `'orange'`), cluster strip, `<TopNTable bare />` + `SegmentedControl` sort toggles in single outer card frames, and 5-locale translations (`en/de/es/pl/ko`).
3. Verify `yarn check:client-boundaries:fail`, scoped DS ESLint (`node --require ./scripts/typescript-js-require-hook.cjs node_modules/eslint/bin/eslint.js --config eslint.ds.config.mjs packages/enterprise/src/modules/apm` and `--max-warnings 0 packages/ui/src/backend/charts/ComposedSeriesChart*.tsx`) + `yarn lint:ds`, `yarn i18n:check` + `yarn i18n:check-hardcoded` (asserting zero hardcoded findings for `apm`), `packages/core/src/modules/auth/__tests__/acl-feature-catalog.i18n.test.ts`, unit coverage for `'apm:*'` persistence under `CACHE_PERSISTENCE_ENCRYPTION_MODE=write`, `ComposedSeriesChart.test.tsx` + API route unit tests (including driver-like string/`bigint` + string timestamp rows, full URL authority redaction on `/api/apm/probe`, `tenants` lookup timeout cancellation & settled cleanup fallback to truncated UUID, `paused` health precedence, and cold-start `_1m` chart fallback + cache bypass), and self-contained Playwright integration specs (`packages/enterprise/src/modules/apm/__integration__/{meta.ts,TC-APM-001.spec.ts,TC-APM-002.spec.ts}`, provisioning/dropping an isolated test APM DB in CI whenever `OM_ENABLE_ENTERPRISE_MODULES_APM=true`).

### Phase 4: Performance & Fail-Open Release Gate Verification
1. Tier M harness A/B (`V0` vs `APM-only`) with fixed GC mode (`NODE_OPTIONS`) or `>= 6` GC-matched alternating blocks: verify `app` CPU `<= +3%` (target `+2%`), HTTP `p95 <= +3%`, `0` APM-caused HTTP errors, tracked APM RAM `<= 16 MB`, and `APM-off` indistinguishable from `V0`.
2. Multi-tenant + dual `OTel + APM` run: verify Tenant Health (HTTP + jobs) accuracy, `0` tenant labels on OTLP series, and `0` self-tracing DB spans from APM writes.
3. Fail-open soak with APM DB outage `> 7.5 min`: verify backoff reaches `300 s`, independent probe recovers promptly, and HTTP error rate stays `0%`.

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/enterprise/src/modules/apm/{index,acl,privacy,data-exit,cli,bootstrap,register-worker,generators}.ts` | Create | Module metadata, RBAC (`apm.view`), `privacy.ts` + `data-exit.ts`, CLI `migrate`, server bootstrap, zero-dep lazy worker registration |
| `packages/enterprise/src/modules/apm/lib/**` | Create | Env config, collector, 10 s sampler, circuit breaker, flusher, health evaluator, authz, internal PG storage + Guard L1/L2 + TypeScript SQL migration modules (`migrations/{index,001_init}.ts`) |
| `packages/enterprise/src/modules/apm/api/{overview,probe}/route.ts` | Create | Read-only superadmin endpoints with Zod, `openApi`, `skipApmTracking`, `ctx.auth`, `runWithCacheTenant(null, ...)` DI cache |
| `packages/enterprise/src/modules/apm/backend/config/performance-monitoring/{page,page.meta}.tsx?` | Create | Server-rooted Settings page & System nav metadata (`pageOrder: 6`) |
| `packages/enterprise/src/modules/apm/components/*.tsx` | Create | 4 lean (`<= 300 LOC`) client islands + `apmFormatters.ts` |
| `packages/enterprise/src/modules/apm/i18n/{en,de,es,pl,ko}.json` | Create | Full 5-locale translations |
| `packages/enterprise/src/modules/apm/__integration__/{meta.ts,TC-APM-*.spec.ts}` | Create | Integration suite gating (`dependsOnModules`, `requiredEnvVars`) + self-contained Playwright API + UI integration tests |
| `packages/ui/src/backend/charts/{ComposedSeriesChart,ComposedSeriesChartImpl,index}.tsx?` & `__tests__/ComposedSeriesChart.test.tsx` | Create / Modify | Additive dual-axis + per-series `area`/`line` + dashed reference-line chart helper keeping `recharts` encapsulated in `@open-mercato/ui`, plus unit tests |
| `packages/core/src/api/dispatcher.ts` | Modify | `/api/apm/` `Cache-Control: private, no-store` backstop |
| `packages/core/src/bootstrap.ts` | Modify | Add `'apm:*'` to `UNSEALED_GLOBAL_CACHE_KEY_PATTERNS` so `runWithCacheTenant(null, ...)` persists under `CACHE_PERSISTENCE_ENCRYPTION_MODE=write` |
| `packages/core/src/modules/auth/i18n/{en,de,es,pl,ko}.json` | Modify | Add `"auth.acl.features.apm.view"` (matching `apm/acl.ts` `title`) and `"auth.acl.modules.apm"` across all 5 locales |
| `eslint.ds.config.mjs` | Modify | Add APM module override block (`packages/enterprise/src/modules/apm/**/*.tsx`) covering `backend/**` and `components/**` |
| `apps/mercato/src/{modules,instrumentation}.ts` & `packages/create-app/template/src/{modules,instrumentation}.ts` | Modify | Opt-in module & zero-static-import dynamic server bootstrap (using `nodeProcess.stderr.write` / `nodeProcess.exit(1)`) |
| `Dockerfile`, `starters/docker/compose.infra.yml`, `docker-compose.yml`, `packages/create-app/template/docker-compose.yml`, `starters/docker/compose.fullapp*.yml`, `docker-compose.fullapp*.yml`, `packages/create-app/template/Dockerfile`, `packages/create-app/template/docker-compose.fullapp*.yml`, `turbo.json`, `packages/cli/src/lib/testing/integration.ts`, `packages/create-app/src/lib/gdpr-release-variants.test.ts`, `.github/workflows/ci.yml`, `scripts/__tests__/ci-enterprise-flags.test.mjs`, `apps/mercato/.env.example`, `packages/create-app/template/.env.example` | Modify | Profiled `apm-postgres` service (loopback, pinned digest, including standalone template), full-app Docker `ARG`/`ENV` + runtime `environment` (`OM_ENABLE_ENTERPRISE_MODULES_APM`, `OM_APM_DATABASE_URL`, `OM_APM_ENABLED`), `turbo.json` `globalEnv`, integration/CI flag parity (`BUILD_SHAPING_ENV_KEYS`, `ENTERPRISE_ENV_KEYS`, `ci.yml` + parity test), and manually mirrored default env documentation |
| `upgrade-notes/unreleased/2026-12-20-enterprise-apm.md` | Create | Operator upgrade note |

---

## Risks & Impact Review

### Risk Register

#### External APM DB Pointed at Main App Database or Shared Cluster
- **Scenario**: Misconfigured `OM_APM_DATABASE_URL` points to main app DB or a shared PG cluster in production (reachable at boot, during manual `yarn mercato apm migrate`, or discovered after a startup outage).
- **Severity**: Critical
- **Affected area**: `lib/storage/guard.ts`, `cli.ts`, main PostgreSQL
- **Mitigation**: Guard L1 hard-blocks everywhere with zero override; Guard L2 blocks production startup and `yarn mercato apm migrate` unless `OM_APM_ALLOW_SHARED_PG_CLUSTER=true` (`cli.ts` runs `verifyIsolationGuards()` before acquiring `pg_advisory_lock` or applying DDL); if unreachable at boot, writes stay blocked in `unverified_pending_probe` and a deferred violation permanently disables APM without crashing live traffic.
- **Residual risk**: Low (behind PgBouncer/managed proxies L2 is best-effort, documented in UI/docs).

#### Prolonged External APM DB Outage Causing Pod Memory Growth or HTTP Errors
- **Scenario**: External APM Postgres becomes unreachable for 20+ minutes under peak traffic.
- **Severity**: High
- **Affected area**: `lib/collector.ts`, `lib/flusher.ts`
- **Mitigation**: `3 000 ms` timeouts, fail-open circuit breaker (`30..300 s` backoff), independent jittered probe timer, hard `4 MB` / `5`-window ring buffer dropping oldest to `dropped_events`, and isolated catches ensuring `0` errors propagate to requests/jobs.
- **Residual risk**: Low (windows exceeding the 5-window ring buffer are dropped and surfaced in the completeness banner).

#### Unauthorized Access or Caching of Installation-Wide Metrics
- **Scenario**: Non-superadmin, API key, impersonated session, or shared proxy accesses `/api/apm/*`.
- **Severity**: High
- **Affected area**: `lib/authorization.ts`, `packages/core/src/api/dispatcher.ts`
- **Mitigation**: `isLiveInstallationSuperAdmin` rejecting API keys, portal users, and impersonated sessions; `Cache-Control: private, no-store` on handler + dispatcher backstop; `404` when disabled; `setup.ts` omitted so `apm.view` is never seeded to tenant roles.
- **Residual risk**: Low.

#### False-Red Alerts During Rolling Deployments
- **Scenario**: A pod terminates gracefully during scale-down/deploy and triggers `instance_missing_heartbeat` Critical status for 15 minutes; on Next.js web servers, `registerDeferredShutdownHook` runs fire-and-forget without blocking Next.js's own `SIGTERM` exit, so a lightly loaded pod can exit before a full flush finishes.
- **Severity**: Medium
- **Affected area**: `lib/flusher.ts`, `lib/health.ts`
- **Mitigation**: Graceful shutdown fires the tiny `stopped_at = now()` heartbeat update immediately in parallel ahead of the partial-window flush (completes in a few milliseconds); health evaluator ignores instances with `stopped_at IS NOT NULL`.
- **Residual risk**: Low–Medium on fast-exiting idle web pods (if Next.js exits before even the `stopped_at` write lands, the stale pod clears automatically after the 15-minute window; hard `SIGKILL` crashes legitimately trigger the red missing-heartbeat alert).

#### Partition Horizon Exhaustion or Rollup Leader Contention
- **Scenario**: Rollup maintenance fails to pre-create tomorrow's daily partitions, breaking next-day writes.
- **Severity**: Medium
- **Affected area**: `lib/storage/postgres.ts`
- **Mitigation**: Pre-create partitions 3 days ahead every `60 s` under `pg_try_advisory_lock`; expose `partitionHorizonDays` in `GET /api/apm/probe`; report errors via `logger.error` + `reportTelemetryError`.
- **Residual risk**: Low (72-hour runway).

#### Embedded Dashboard Unavailable During Total Main-DB or Web-Process Outage
- **Scenario**: Main application DB connection pool is completely exhausted or Next.js web pods are saturated/down, preventing operators from loading `/backend/config/performance-monitoring` even though `OM_APM_DATABASE_URL` is healthy.
- **Severity**: Low–Medium
- **Affected area**: `api/overview/route.ts`, `lib/authorization.ts`, web runtime
- **Mitigation**: External `OM_APM_DATABASE_URL` prevents APM writes/analytics from adding load to the main DB; the best-effort `tenants` name lookup is bounded by a hard `300–500 ms` timeout with immediate UUID fallback. Fail-closed `isLiveInstallationSuperAdmin` is intentionally preserved (never weakened to fail-open). Total outages are handled out-of-band via `GET /api/healthz` and external uptime/OTLP tooling, with optional ingress routing of admin paths to a dedicated light web replica; a standalone `mercato apm serve` process remains a Phase 2 candidate if needed.
- **Residual risk**: Low (explicitly documented boundary of an embedded APM dashboard).

---

## Final Compliance Report — 2026-12-20

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/enterprise/AGENTS.md`
- `packages/enterprise/src/modules/database_usage/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/shared/AGENTS.md`
- `packages/telemetry/AGENTS.md`
- `packages/ui/AGENTS.md` & `packages/ui/src/backend/AGENTS.md`
- `packages/cache/AGENTS.md`
- `packages/queue/AGENTS.md`
- `packages/create-app/AGENTS.md`
- `.ai/ds-rules.md` & `.ai/ui-backend-components.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No cross-module ORM relations; zero cross-tenant exposure | Compliant | Zero main-DB entities; installation-wide views strictly gated by `isLiveInstallationSuperAdmin` |
| `packages/enterprise/AGENTS.md` | Enterprise modules under `packages/enterprise/src/modules/<id>/`; fail-closed runtime gate | Compliant | Single module `packages/enterprise/src/modules/apm`, opt-in gated behind `OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_APM` across API/UI (`404`), `instrumentation.ts`, `register-worker.ts`, `bootstrap.ts`, and `cli.ts` |
| `packages/core/AGENTS.md` | API routes export `metadata` + `openApi`; mandatory `privacy.ts` + `data-exit.ts` | Compliant | Both `/api/apm/*` routes export `metadata` + `openApi`; read-only module ships both `privacy.ts` (`dataClasses: []`) and `data-exit.ts` (`dataExit: DataExitModuleDeclaration = {}` + default export) with external operational-telemetry rationale |
| `packages/telemetry/AGENTS.md` | `createLogger` + `reportError`; zero tenant labels on OTel metrics; zero `@opentelemetry/*` imports | Compliant | `reportTelemetryError` wired on maintenance/authz/shutdown failures (wrapped in guarded `try/catch` during shutdown/lifecycle cleanup with static `apm.<reason>` codes); full URL authority redaction through final `@`; zero tenant labels on OTel; zero `@opentelemetry/*` imports (uses `withTelemetryTracingSuppressed` bridge from `#12692`) |
| `packages/ui/AGENTS.md` + `.ai/ds-rules.md` | `apiCall` (no raw `fetch`), `@open-mercato/ui` primitives, semantic `status-*` / `chart-*` tokens, `Sparkline` `ariaLabel`, 5 locales | Compliant | Uses `Page`, `PageHeader` (`description`), `SegmentedControl`, `KpiCard` (`appearance="default"`, scalar `value` + `signal` + `value === null` fallback + `footer`), additive `ComposedSeriesChart` (`@open-mercato/ui/backend/charts`, named tokens `'emerald'`/`'blue'`/`'amber'`/`'rose'`/`'orange'`), `Sparkline`, `<TopNTable bare />` (single outer card frame), `StatusBadge`, `<Alert status="information">`, `EmptyState`, `LoadingMessage` (translated `label`), `ErrorMessage`, `Button`; APM override block in `eslint.ds.config.mjs` |
| `references/frontend-architecture-contract.md` | All 6 contract subsections, server root `page.tsx`, client islands `<= 300 LOC`, lazy Recharts | Compliant | Server `page.tsx`, 4 client islands `<= 300 LOC`, Recharts encapsulated in `@open-mercato/ui/backend/charts` and confined to lazy `ApmChartsSection`; gated by `yarn check:client-boundaries:fail` |
| `packages/cache/AGENTS.md` | DI-resolved `container.resolve('cache')`, scoped keys/tags | Compliant | `GET /api/apm/overview` wrapped in `runWithCacheTenant(null, ...)` with DB-fingerprinted key, `'apm:*'` whitelisted in `UNSEALED_GLOBAL_CACHE_KEY_PATTERNS` (`packages/core/src/bootstrap.ts`), and ms TTLs (`15_000`/`60_000`); `GET /api/apm/probe` uncached |
| `packages/create-app/AGENTS.md` | Mirror `modules.ts`, `instrumentation.ts`, `.env.example`, Docker/Compose/Turbo parity | Compliant | Included in Phase 1, Phase 2, and File Manifest (root `Dockerfile`, `starters/docker/*` ↔ root `docker-compose*.yml`, template `Dockerfile` + `docker-compose.yml` + `docker-compose.fullapp*.yml`, `turbo.json`, `.env.example`); zero static `@open-mercato/enterprise` imports; `nodeProcess.stderr.write`/`nodeProcess.exit(1)` parity |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | External PG tables (`apm_http_buckets_*`, `apm_signal_buckets_*`, `apm_tenant_health_*`, `apm_completeness_*`, `apm_instance_heartbeats`) supply every field in `GET /api/apm/overview` and `GET /api/apm/probe` with raw `pg` numeric/timestamp normalization specified at the boundary |
| API contracts match UI/UX section | Pass | All 6 health states (`healthy`/`degraded`/`critical`/`paused`/`no_traffic`/`unconfigured`), `windowSlices`, 8 KPI cards, both `ComposedSeriesChart` series sets, cluster strip, Top 10 endpoints, Tenant Health, and probe action map 1:1 to API fields |
| Risks cover all write operations | Pass | Covers external PG writes/isolation guards, prolonged APM DB outage, unauthorized access/caching, rolling-deploy false alerts, partition horizon exhaustion, and embedded-dashboard availability boundary |
| Commands defined for all mutations | Pass | N/A — strictly read-only operational dashboard in Phase 1 (zero user-initiated mutations or `CommandBus` commands) |
| Cache strategy covers all read APIs | Pass | `GET /api/apm/overview` uses installation-wide DI cache via `runWithCacheTenant(null, ...)` with DB-fingerprinted key and cold-start bypass/`<= 5_000 ms` TTL; `GET /api/apm/probe` is explicitly uncached |

### Non-Compliant Items

None.

Prerequisite OSS seams (`#12692`, merged `59ac7457114`) and their implementation (`#13440`, merged `cdae6648556`) have landed on `main`.

### Verdict
- **Spec-compliant — ready for `om-implement-spec` (`go`)** (all pre-implementation audit findings `#1–#13`, re-audit verification items, and PR `#13410` pre-implementation audit items `#1–#7` resolved; prerequisite OSS PRs `#12692` and `#13440` merged on `main`).

## Changelog

### 2026-12-20
- Initial lean Enterprise APM specification derived from `.ai/analysis/enterprise-apm-brief.md` (`a3558bbbbf3`) on top of trimmed OSS spec `.ai/specs/2026-12-15-apm-ingestion-seams.md` (PR `#12692`).
- Review — 2026-12-20 (fresh-context staff-engineer audit):
  - **§1 Scope-Cohesion:** `PASS` (recommended relocating the 10-line worker starter hook + `withTelemetryTracingSuppressed` bridge into prerequisite OSS spec `#12692`).
  - **Resolved High findings:** canonical `starters/docker/compose.infra.yml` ↔ `docker-compose.yml` parity + loopback binding + pinned digest + `profiles: [apm]` + full-app Docker `ARG`/`ENV`; added mandatory `data-exit.ts` alongside `privacy.ts`; split zero-dep lazy `register-worker.ts` shim from `bootstrap.ts` for `bootstrapRegistration`; clarified `OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_APM` runtime `404` gate vs `OM_APM_ENABLED=false` kill switch (read-only UI stays accessible with paused banner).
  - **Resolved Medium findings:** parallel `stopped_at` write ahead of partial flush + residual fast-exit web pod risk; `withTelemetryTracingSuppressed` bridge for dual OTel+APM mode; `runWithCacheTenant(null, ...)` + DB-fingerprinted key + ms TTLs; `_1m → _1h` rollup for exact `pod_count`, gauge-vs-counter read semantics, and `range → table` mapping with `_1m` live tail; `app_version` column on heartbeats, best-effort `tenantName` + hiding rule, `KpiCard`/`LineChart` prop fit, and explicit omission of per-poll `accessLogService` writes.
  - **Verdict:** Approved.
- Update — 2026-12-20: Added hard `300–500 ms` (default `400 ms`) timeout with immediate UUID fallback on the best-effort `tenants` lookup in `GET /api/apm/overview`, and documented explicit embedded-dashboard availability boundaries (`isLiveInstallationSuperAdmin` main-DB dependency, `/api/healthz`/external uptime role, optional dedicated admin replica, and Phase 2 `mercato apm serve` scope boundary) in API Contracts, Phase 3, and Risks & Impact Review.
- Update — 2026-12-20 (UI & cold-start refinement from design review): Added explicit `health.status = 'paused'` precedence when `OM_APM_ENABLED=false` (non-green historical UI), cold-start `_1m` chart fallback when `_5m` is still empty plus short/bypassed cache on `no_traffic`/`unconfigured` (~1 min to live charts & green banner), `health.windowSlices` (24-slice uptime strip), and DS-compliant green-forward visual direction (full semantic Hero Health Banner, `KpiCard` `SignalBadge`s on `text-foreground` values, and `LineChart` `showArea` in `--chart-emerald`).
- Update — 2026-12-20 (Copy & dual-axis chart refinement): Replaced internal jargon in page/chart/KPI copy (`ms loop lag (p99)`, product-facing subtitles) and specified a dual Y-axis Throughput & Errors chart via `@open-mercato/ui/backend/charts` `ChartContainer` + `ChartTooltipContent` with a minimum right-axis floor (`>= 20` errors) so error spikes stay clearly visible without breaking healthy-state visual calm or modifying OSS `LineChart`.
- Update — 2026-12-20 (Pre-implementation spec audit remediation — findings `#2–#13`):
  - Fixed `data-exit.ts` declaration (`dataExit: DataExitModuleDeclaration = {}` + default export instead of invalid `entities: []`) and switched external PG migrations to compiled TypeScript modules (`lib/storage/migrations/001_init.ts` + `index.ts`) so `packages/enterprise/build.mjs` includes them in `dist/`.
  - Specified additive `ComposedSeriesChart` in `@open-mercato/ui/backend/charts` (per-series `area`/`line`, dual Y-axes with right-axis floor, dashed `referenceLines`, `ssr: false`) with valid named chart color tokens (`'emerald'`, `'blue'`, `'amber'`, `'rose'`, `'orange'`), keeping `recharts` encapsulated in `@open-mercato/ui`; fixed `<Alert status="information">`, required `LoadingMessage` `label`, `PageHeader` `description`, `SegmentedControl` range/sort toggles, `KpiCard` `appearance="default"` + `value === null` fallback, and `<TopNTable bare />` single-frame layout (`om-ds/no-nested-frames`).
  - Completed Docker / Compose / Turbo parity manifest (root `Dockerfile` 3 stages, root `docker-compose.fullapp*.yml`, template `docker-compose.fullapp*.yml`, `turbo.json` `globalEnv`, manual `.env.example` mirror for uncommented keys), `instrumentation.ts` `nodeProcess.stderr.write`/`nodeProcess.exit(1)` constraint, `eslint.ds.config.mjs` APM override block, and exact static validation commands (`yarn check:client-boundaries:fail`, scoped DS ESLint + `yarn lint:ds`, `yarn i18n:check` + zero-finding `yarn i18n:check-hardcoded`).
  - Incorporated repo lessons for request-path cost (`ctx.auth`, `getRequestScopeContainer()`, statement budgets, `SET LOCAL statement_timeout` + settled container ownership on timed-out `tenants` lookup), raw `pg` `int8`/timestamp normalization, URL authority credential redaction through the final `@`, and guarded `try/catch` around `reportTelemetryError` in shutdown/lifecycle catches.
  - Corrected minor codebase references (`database_usage/lib/authorization.ts` + `isBackupsFlagEnabled` for API `404`, push-only `om.db.read_routing.decisions`, `packages/cli/src/mercato.ts:2425`, exact `page.meta.ts` `visible` signature), added missing `Internal Consistency Check` and `Non-Compliant Items` subsections, and aligned `Verdict` with the external `#12692` prerequisite blocker.
- Update — 2026-12-20 (Re-audit verification follow-up):
  - Folded in the 3 during-implementation items + parity regression test: `packages/enterprise/src/modules/apm/__integration__/meta.ts`, `BUILD_SHAPING_ENV_KEYS` (`packages/cli/src/lib/testing/integration.ts:741-752`), `ENTERPRISE_ENV_KEYS` (`packages/create-app/src/lib/gdpr-release-variants.test.ts:81-91`), `.github/workflows/ci.yml` + `scripts/__tests__/ci-enterprise-flags.test.mjs`, `runWithRequestScopeAcquisition` + `.catch(() => undefined)` guidance for timed-out `tenants` lookups (preferring clean `em.transactional` + `SET LOCAL statement_timeout`), and `ComposedSeriesChart.test.tsx` + `--max-warnings 0` DS lint verification on `packages/ui/src/backend/charts`.
  - Corrected the main-DB SQL statement budget for `isLiveInstallationSuperAdmin` (`3` on `UserAcl` / `5` on role-based `UserRole`/`RoleAcl` + transactional `BEGIN`/`SET LOCAL`/`SELECT`/`COMMIT`), required collector-side UUID lowercasing/validation for raw `TelemetryHttpEvent.tenantId`, narrowed `om.db.pool.*` to `om.db.pool.{connections,pending_requests,max}` (`wait_time` stays OTel-only), clarified runtime `environment` alongside `build.args` in fullapp Compose files and 4-line backcompat header alignment in root `docker-compose*.yml`, fixed `KpiCard` `appearance="default"` value token (`text-card-foreground`), clarified `all 7 recommended DS rules`, and updated prerequisite/verdict status after `#12692` (`59ac7457114`) and `#13440` (`cdae6648556`) merged on `main`.
- Update — 2026-12-20 (Pre-implementation audit conditions `#1–#7` resolved for `go`):
  - Required spreading `...getPgSessionConfig()` on every raw `new Pool(...)` / `new Client(...)` in `lib/storage/postgres.ts` and `lib/storage/guard.ts` (`pg-session-coverage.test.ts`) with explicit UTC SQL boundaries for daily partitions and `date_trunc` so non-UTC `OM_DB_DEFAULT_TIMEZONE` cannot shift daily partitions.
  - Added `packages/core/src/modules/auth/i18n/{en,de,es,pl,ko}.json` (`"auth.acl.features.apm.view"` matching `apm/acl.ts` `title` verbatim + `"auth.acl.modules.apm"`) to i18n, Phase 3 (`acl-feature-catalog.i18n.test.ts`), and File Manifest.
  - Added `'apm:*'` to `UNSEALED_GLOBAL_CACHE_KEY_PATTERNS` (`packages/core/src/bootstrap.ts:207-223`) with unit coverage so `runWithCacheTenant(null, ...)` persists under `CACHE_PERSISTENCE_ENCRYPTION_MODE=write`.
  - Required APM's `metricObserver` to ignore OTel runtime metric names (`nodejs.eventloop.*`, `process.memory.usage`, `v8js.memory.heap.used`) in dual `OTel + APM` mode (preventing double-counting with APM's 10 s sampler) and documented exact OSS types/labels/units (`TelemetryHttpEvent.route`, `TelemetryMetricPoint`, `om.db.pool.connections` `state: 'idle' | 'used'`, seconds `* 1000` for `om.queue.wait_time` → `queueWaitP95Ms`, and `om.cache.operations` `op === 'get'` filter for `cacheHitRatio`).
  - Added `apm-postgres` (`profiles: [apm]`, loopback, pinned digest) to standalone `packages/create-app/template/docker-compose.yml`, forwarded `OM_APM_DATABASE_URL` and `OM_APM_ENABLED` in full-app Compose `services.app.environment`, and clarified isolated test APM DB provisioning for `TC-APM-*` under CI.
- Update — 2026-12-20 (PR `#13410` code-review fixes):
  - Required UTC target-bucket lower-bound alignment for all `ON CONFLICT DO UPDATE SET` rollups (`floorUtc5m(now - 15m)` for `_5m` and `date_trunc('hour', (now() - interval '3 hours') AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'` for `_1h`, covering HTTP, Signal, Completeness, and Tenant Health) plus a Phase 1 live-Postgres mid-hour/mid-5m rollup test so leading buckets are never truncated.
  - Required runtime `OM_ENABLE_ENTERPRISE_MODULES` + `OM_ENABLE_ENTERPRISE_MODULES_APM` checks alongside `OM_APM_ENABLED` in `instrumentation.ts`, `register-worker.ts`, and defensively `bootstrap.ts` (`startApmRuntime`), plus a Phase 2 unit test for build-enabled / runtime-disabled no-op startup.
  - Required `yarn mercato apm migrate` (`cli.ts`) to enforce both Enterprise/APM runtime flags and `verifyIsolationGuards()` (Guard L1 hard block + Guard L2 prod policy) before acquiring `pg_advisory_lock` and executing DDL, plus Phase 1 tests verifying main-DB refusal.
  - Updated `BUILD_SHAPING_ENV_KEYS` line reference in `packages/cli/src/lib/testing/integration.ts` to `741-752`.
