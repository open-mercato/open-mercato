# OSS Telemetry, Request-Context & SQL Pool Ingestion Seams

Source research: `.ai/analysis/enterprise-apm-research-report.md` (v12.4, branch `docs/enterprise-apm-research-report`) · Open Source Edition
Companion OSS spec: [`.ai/specs/2026-12-15-apm-storage-driver-contract.md`](2026-12-15-apm-storage-driver-contract.md)
Downstream Enterprise spec: [`.ai/specs/enterprise/2026-12-15-enterprise-apm.md`](enterprise/2026-12-15-enterprise-apm.md)

## TLDR

**Key Points:**
- Add zero-dependency MIT OSS observability seams in `@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/queue-provider-kit`, and the API dispatcher so any lightweight in-process APM observer (Variant D — OTel Semantic Convention names + W3C `traceId`/`spanId`, without loading `@opentelemetry/sdk-node`) receives application, database, cache, encryption, command, enricher, queue, and conflict telemetry even when `TELEMETRY_BACKEND=off`.
- Relocate the zero-dependency linear SQL sanitizer `sanitizeSqlStatement` from `@open-mercato/telemetry` to `@open-mercato/shared` (preserving a permanent re-export bridge) and add a low-allocation pre-RLS `pg.Pool` query observer and `ApmRequestTraceContext` on `requestScopeSlots` for monotonic interval-union latency breakdown.

**Scope:**
- Single-slot metric observer (`registerTelemetryMetricObserver`), HTTP completion observer (`registerTelemetryHttpObserver`), and unified `hasTelemetryMetricConsumer()` predicate in `@open-mercato/shared/lib/telemetry/runtime.ts` (keeping `withTelemetrySpan` single-consumer).
- Emitter gating parity across all 7 existing `om.*` emitters (`command-bus`, `enricher-runner`, `encryption`, `cache`, `queue-provider-kit`, `db/pool-instrumentation`, `crud/conflict-metrics`) so APM-only deployments receive every built-in signal with zero double-counting when OTLP runs in parallel.
- Relocation of `sanitizeSqlStatement` to `@open-mercato/shared/lib/telemetry/sanitize-sql.ts` with a permanent backward-compatible re-export in `packages/telemetry/src/provider/sanitize-sql.ts`.
- Low-allocation, idempotent `attachPoolQueryObserver` on primary and read-replica `pg.Pool`s in `mikro.ts` (attached before Enterprise RLS boundaries), with positional 1–3 argument dispatch and `Promise`/`callback`/`Submittable` handling.
- `ApmRequestTraceContext` on `requestScopeSlots` for `/api/[...slug]` HTTP requests and queue worker jobs, using one monotonic clock (`performance.now()`) for interval-union Wall-Clock vs Cumulative breakdown, lock-conflict attribution, local W3C `traceId`/`spanId` generation, and strictly guarded opt-in `Server-Timing`.

**Concerns:**
- **Hot-path overhead budget:** When unregistered, every seam MUST short-circuit on a single global check with negligible cost (verified by Phase 0 `V4-off`). When registered, `attachPoolQueryObserver` + `ApmRequestTraceContext` MUST avoid `...args`/`apply`, extra closures, and redundant Promise wrappers so the end-to-end SQL path stays within `<= 5 µs` direct CPU cost per SQL query.
- **Zero Enterprise/OTel coupling:** No file in this spec may import `@open-mercato/enterprise` or `@opentelemetry/*`, and no OSS helper may hardcode `OM_ENABLE_ENTERPRISE_MODULES*` environment variables.

---

## Overview

Open Mercato already instruments core subsystems (`om.command.duration`, `om.enricher.duration`, `om.encryption.dek_cache`, `om.encryption.decrypt.duration`, `om.cache.operations`, `om.cache.duration`, `om.cache.fallback_active`, `om.queue.wait_time`, `om.queue.job.duration`, `om.queue.job.retries`, `om.queue.job.stalled`, `om.queue.job.exhausted`, `om.db.pool.connections`, `om.db.pool.pending_requests`, `om.db.pool.max`, `om.db.pool.wait_time`, and `om.crud.conflict`) via `@open-mercato/shared/lib/telemetry/runtime.ts`. However, a lightweight in-process APM consumer cannot consume these signals without loading `@opentelemetry/sdk-node` because:

1. `TelemetryRuntime` holds only one `active` provider slot, and 6 emitters check `getTelemetryRuntime()` directly or exit early before recording all metrics when `TELEMETRY_BACKEND=off`.
2. There is no production-safe, low-allocation `pg.Pool` query observer attached before Enterprise RLS pool wrappers.
3. There is no per-request monotonic interval-union context to separate Wall-Clock time from overlapping `Promise.all` operations (which caused `sum(SQL) > wall` in 46.8% of Tier M requests).
4. `sanitizeSqlStatement` lives inside `@open-mercato/telemetry`, forcing non-OTel consumers to either depend on `@open-mercato/telemetry` or duplicate the tokenizer.

> **Market Reference**: Studied **OpenTelemetry JS SDK**, **Node.js `diagnostics_channel`**, **Sentry Node**, and **Laravel Pulse** (`Recorders`).
> - **Adopted:** OTel Semantic Convention metric/attribute names and W3C `traceId`/`spanId` format; synchronous low-overhead observer callbacks (like `diagnostics_channel` / Pulse recorders) that decouple signal emission from downstream storage; monotonic interval-union latency accounting.
> - **Rejected:** Routing internal APM ingestion through `@opentelemetry/sdk-node` `MetricReader`/`SpanProcessor` (Tier M benchmarks measured `+19.4%` HTTP p95, `+10.8%` CPU, and `+1.53 s` startup even in metrics-only mode); reusing integration-test-only `requestCost.ts` (`...args`/`apply` + per-query regex); exposing a public customer-facing `checkpoints` API before demand exists.

---

## Problem Statement

1. **OTel SDK breaks the APM overhead budget:** Tier M measurements (`perf/apm-variants`) proved that even metrics-only `@opentelemetry/sdk-node` exceeds Open Mercato's `<= +3%` CPU/p95 overhead budget by more than 6×.
2. **Existing `om.*` emitters go silent in APM-only mode:** When `TELEMETRY_BACKEND=off`, `command-bus.ts`, `enricher-runner.ts`, `encryption/metrics.ts`, `core/bootstrap.ts`, `queue-provider-kit/src/metrics.ts`, and `db/pool-instrumentation.ts` drop metrics before they can reach an observer.
3. **Naïve pool wrappers violate the SQL CPU budget:** Phase 0 CPU profiling showed ~4 allocations per SQL query (`~1.4–1.5M` allocations over 342k queries, 17–24% of total APM CPU) caused by `...args`/`Function.prototype.apply`, nested closures, and redundant Promise wrappers.
4. **Enterprise RLS breaks post-boundary pool hooks:** `installTenantPoolBoundary` freezes its pool facade (`Object.freeze`) and rejects `'submit' in query`; any SQL observer must sit cleanly in front of `configureDatabasePool` without mutating query objects.
5. **Concurrent async queries break subtractive latency math:** `Promise.all` / `mapWithConcurrency` across CRM, sales, enrichers, and query engines makes `T_app = T_total − ΣT_ops` negative on nearly half of all requests.

---

## Proposed Solution

Deliver five tightly coupled, zero-dependency OSS seams with complete unit and mock-observer integration coverage:

1. **Single-observer metric & HTTP seams (`packages/shared/src/lib/telemetry/runtime.ts`):** Add `registerTelemetryMetricObserver`, `hasTelemetryMetricConsumer`, `registerTelemetryHttpObserver`, and `recordTelemetryHttpDuration` on the existing `globalThis` telemetry store while keeping `withTelemetrySpan` single-consumer.
2. **Emitter gating parity (7 call sites):** Switch gated emitters to `hasTelemetryMetricConsumer()` and `recordTelemetryMetric()`, feeding OTel (when enabled) and an APM observer (when registered) independently with zero double-counting.
3. **Relocated linear SQL sanitizer (`packages/shared/src/lib/telemetry/sanitize-sql.ts`):** Move zero-dependency `sanitize-sql.ts` into `@open-mercato/shared` and keep a permanent re-export bridge in `packages/telemetry/src/provider/sanitize-sql.ts`.
4. **Low-allocation `attachPoolQueryObserver` (`packages/shared/src/lib/db/pool-query-observer.ts`):** Attach before `configureDatabasePool` on primary and read-replica pools in `mikro.ts` with idempotent Symbol guards, positional 1–3 arg fast paths, `Promise`/`callback`/`Submittable` handling, O(1) case-insensitive control-statement detection, and lazy attachment to already-created pools if an observer registers later.
5. **Monotonic `ApmRequestTraceContext` (`packages/shared/src/lib/apm/request-context.ts`):** Scoped per owned request (`requestScopeSlots`) for `/api/[...slug]` HTTP routes and queue worker jobs, using `performance.now()` consistently across all producers, closing on `Response` return, generating local W3C `traceId`/`spanId` when OTel is off, and supporting strictly authenticated opt-in `Server-Timing`.

### Design Decisions

| Decision | Rationale |
|---|---|
| **Single metric/HTTP/pool observer slot (not N-observer `Set`)** | Avoids array/iterator allocations on every metric/SQL hot-path call. Re-registering over an existing observer logs a throttled warning rather than failing silently. |
| **Keep `withTelemetrySpan` single-consumer** | Multi-observer `withSpan` has undefined return-value and exception semantics; lightweight APM derives breakdown from flat numeric intervals rather than span trees. |
| **Single monotonic clock domain (`performance.now()`) for all intervals** | Prevents silent discarding when `finalize()` clamps intervals to `[startedAtMs, endedAtMs]`. Epoch `Date.now()` is retained separately as `wallStartEpochMs` only for persisted timestamps. |
| **Permanent re-export bridge in `packages/telemetry/src/provider/sanitize-sql.ts`** | Zero breaking change for existing `@open-mercato/telemetry` consumers; avoids unnecessary deprecation churn while letting non-OTel consumers import `@open-mercato/shared/lib/telemetry/sanitize-sql`. |
| **Lazy retroactive attachment via active-pool registry in `pool-query-observer.ts`** | Works for both Enterprise and custom OSS observers regardless of whether `registerPoolQueryObserver` runs before or after `mikro.ts` initializes pools, without referencing Enterprise env flags inside `@open-mercato/shared`. |
| **Close HTTP `ApmRequestTraceContext` when `Response` returns** | Matches v1.0 design decision: keeps request wall time deterministic and attributes post-response fire-and-forget SQL (e.g. async access logs) to `background / unattributed`. |
| **Defer `/api/auth/login` HTTP tracking to v1.1** | Keeps v1.0 HTTP dispatcher edits isolated to `apps/mercato/src/app/api/[...slug]/route.ts` (+ `create-app/template` byte-identical mirror). |
| **Explicit `reportError` recursion exemption inside observer catches** | Calling `reportTelemetryError` inside `recordTelemetryMetric` / `recordTelemetryHttpDuration` / `attachPoolQueryObserver` catches could recursively re-enter a failing telemetry sink; those catches log a 30 s-throttled warning and never re-enter `reportError` (matching `telemetry/runtime.ts:144` and `queue-provider-kit/src/metrics.ts:73`). |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| **Consume signals via `@opentelemetry/sdk-node` `MetricReader`/`SpanProcessor`** | Exceeded CPU/p95/startup budgets on Tier M (`V1-m`: `+19.4%` p95, `+1.53 s` startup). |
| **Bundle pluggable `ApmStorageDriver` & CLI generator into this spec** | Independent capability with separate STABLE contract surface and review blast radius; split into `.ai/specs/2026-12-15-apm-storage-driver-contract.md`. |
| **Extend `countPoolStatementsPerRequest` (`requestCost.ts`)** | Test-only (`OM_INTEGRATION_TEST=true`), uses `...args`/`apply` and per-query regexes, lacks timing/error/callback/`Submittable` handling. |

---

## User Stories / Use Cases

- **APM or observability runtime author (OSS or Enterprise)** wants to register metric, HTTP, and SQL pool observers via `@open-mercato/shared` so that all built-in `om.*`, HTTP, and SQL signals arrive with O(1) overhead and zero `@opentelemetry/*` dependency.
- **Operator running APM-only (`TELEMETRY_BACKEND=off`) or dual OTLP + APM** wants every built-in `om.*` metric (`command`, `enricher`, `encryption`, `cache`, `queue`, `db.pool`, `crud.conflict`) delivered accurately with zero double-counting and zero tenant labels on OTel metrics.
- **Developer writing SQL observability code** wants `sanitizeSqlStatement` importable from `@open-mercato/shared/lib/telemetry/sanitize-sql` without pulling in `@open-mercato/telemetry`.

---

## Architecture

```mermaid
flowchart LR
    subgraph Emitters["OSS Emitters (Zero Enterprise / OTel Deps)"]
        HTTP["api/[...slug]/route.ts"]
        CMD["command-bus.ts"]
        ENR["enricher-runner.ts"]
        ENC["encryption/metrics.ts"]
        CAC["core/bootstrap.ts (CacheObserver)"]
        QUE["queue-provider-kit/metrics.ts + worker/runner.ts"]
        POOL["mikro.ts + pool-instrumentation.ts"]
        CNF["crud/conflict-metrics.ts"]
    end

    subgraph SharedSeam["@open-mercato/shared Seams (globalThis Symbol.for)"]
        RT["telemetry/runtime.ts<br/>active TelemetryRuntime + metricObserver + httpObserver"]
        PQO["db/pool-query-observer.ts<br/>attachPoolQueryObserver (pre-RLS)"]
        CTX["apm/request-context.ts<br/>ApmRequestTraceContext on requestScopeSlots"]
        SQL["telemetry/sanitize-sql.ts<br/>linear /y tokenizer"]
    end

    subgraph Consumers["Optional Process-Local Consumers"]
        OTLP["@open-mercato/telemetry (OTLP, optional)"]
        OBS["Any Registered Observer (e.g. Enterprise APM)"]
    end

    HTTP --> CTX
    HTTP --> RT
    CMD & ENR & ENC & CAC & QUE --> RT
    CAC --> CTX
    CNF --> RT
    CNF --> CTX
    QUE --> CTX
    POOL --> RT
    POOL --> PQO
    PQO --> CTX
    RT -.-> OTLP
    RT -.-> OBS
    PQO -.-> OBS
    CTX -.-> OBS
    SQL -.-> OTLP
    SQL -.-> OBS
```

### 1. Metric & HTTP Observer Seams (`packages/shared/src/lib/telemetry/runtime.ts`)

Extend the existing `TelemetryRuntimeStore` on `globalThis[Symbol.for('@open-mercato/shared.telemetryRuntime')]` additively:

```typescript
export type TelemetryMetricObserver = (point: TelemetryMetricPoint) => void

export type ApmContextSource = 'http' | 'job'

export type ApmRequestBreakdown = {
  readonly wallMs: number
  readonly dbSqlMs: number
  readonly dbPoolWaitMs: number
  readonly cacheMs: number
  readonly attributedUnionMs: number
  readonly unattributedWallMs: number
  readonly sqlCount: number
  readonly intervalsTruncated: boolean
}

export type TelemetryHttpEvent = {
  readonly method: string
  readonly route: string
  readonly moduleId?: string
  readonly status: number
  readonly durationMs: number
  /** Monotonic `performance.now()` timestamp when the request started. */
  readonly startedAtMs: number
  /** Wall-clock `Date.now()` timestamp when the request started (for OTel & logs). */
  readonly wallStartEpochMs: number
  /** Observability-only tenant UUID (never authorization; never emitted to OTel metric labels). */
  readonly tenantId?: string | null
  readonly traceId?: string | null
  readonly spanId?: string | null
  /** Closed low-cardinality error classification (never raw error messages or stacks). */
  readonly errorClass?: string | null
  readonly conflictKind?: 'optimistic_lock' | 'record_lock' | 'unique_violation' | 'foreign_key_violation' | null
  readonly breakdown?: ApmRequestBreakdown | null
}

export type TelemetryHttpObserver = (event: TelemetryHttpEvent) => void

export type RecordTelemetryHttpDurationOptions = {
  /** Skip notifying the registered APM HTTP observer (e.g. `/api/apm/*` self-calls) while still recording OTel HTTP duration. */
  readonly skipApmObserver?: boolean
}
```

**Additive Exports in `@open-mercato/shared/lib/telemetry/runtime`:**
- `registerTelemetryMetricObserver(observer: TelemetryMetricObserver): () => void` — registers the single metric observer slot; logs a throttled warning if overwriting an already-registered distinct observer; notifies consumer-change listeners; disposer clears only if still the active reference and notifies consumer-change listeners.
- `hasTelemetryMetricObserver(): boolean` — returns `Boolean(current.metricObserver)` (APM-only check, `false` in OTLP-only mode).
- `hasTelemetryMetricConsumer(): boolean` — returns `Boolean(current.active?.recordMetric || current.active?.recordHistogram || current.metricObserver)`.
- `recordTelemetryMetric(point: TelemetryMetricPoint): boolean` — dispatches to `current.active` (preferring `current.active.recordMetric(point)` and falling back to `current.active.recordHistogram(point.name, point.value, point.labels, point.unit)` when `point.kind === 'histogram'` and `recordMetric` is absent, preserving backward compatibility with partial `TelemetryRuntime` bridges with zero double-counting) AND invokes `current.metricObserver?.(point)` inside an isolated `try/catch` (30 s throttled `logger.warn` per metric name on observer failure, **without** calling `reportTelemetryError` to prevent sink recursion). If `current.active` throws, `current.metricObserver` is still notified inside its isolated `try/catch` and the active runtime's error is rethrown so existing caller-level error-reporting contracts (`encryption/metrics.ts`, `conflict-metrics.ts`, `pool-instrumentation.ts`, `command-bus.ts`, `enricher-runner.ts`) remain intact. Returns `true` if either consumer was present.
- `registerTelemetryHttpObserver(observer: TelemetryHttpObserver): () => void` — registers the single HTTP completion observer slot (same overwrite warning, consumer-change notification on register/dispose, and reference-checked disposer).
- `hasTelemetryHttpObserver(): boolean` — returns `Boolean(current.httpObserver)`.
- `onTelemetryConsumerChange(listener: () => void): () => void` — subscribes to observer/runtime registration changes (notified by `registerTelemetryRuntime`, `registerTelemetryMetricObserver`, `registerTelemetryHttpObserver`, and their disposers, as well as `registerPoolQueryObserver` via a shared notify helper).
- `resetTelemetryObserversForTests(): void` — test-only helper clearing `metricObserver`, `httpObserver`, consumer-change listeners, and observer warning throttle state for deterministic Jest isolation.
- `recordTelemetryHttpDuration(event: TelemetryHttpEvent, options?: RecordTelemetryHttpDurationOptions): void` — forwards `(event.method, event.route, event.status, event.wallStartEpochMs)` to `current.active?.recordHttpDuration(...)` AND (unless `options?.skipApmObserver === true`) calls `current.httpObserver?.(event)` inside an isolated `try/catch`.

### 2. Emitter Gating Parity (All 7 Built-In Emitters)

| # | File | Signals | Required OSS Change |
|---|---|---|---|
| 1 | `packages/shared/src/lib/commands/command-bus.ts` | `om.command.duration` | Gate `runObservedCommand` on `if (!getTelemetryRuntime() && !hasTelemetryMetricConsumer()) return fn(NOOP_COMMAND_SPAN)`. Emit `om.command.duration` via `recordTelemetryMetric({ kind: 'histogram', ... })`. Invoke `withTelemetrySpan` only when `getTelemetryRuntime()` is active; otherwise invoke `run(NOOP_COMMAND_SPAN)` directly (zero span overhead in APM-only mode). |
| 2 | `packages/shared/src/lib/crud/enricher-runner.ts` | `om.enricher.duration` | Emit via `recordTelemetryMetric({ kind: 'histogram', name: ENRICHER_DURATION_METRIC, value, labels: { 'enricher.id': enricherId, outcome }, unit: 's' })` instead of `getTelemetryRuntime()?.recordHistogram?.(...)`. |
| 3 | `packages/shared/src/lib/encryption/metrics.ts` | `om.encryption.dek_cache`, `om.encryption.decrypt.duration` | `isEncryptionMetricsActive()` returns `hasTelemetryMetricConsumer()`. Track collector registration via boolean `state.collectorRegistered` (not `state.registeredRuntime !== runtime`) so the coalesced DEK collector registers in APM-only mode too; reset in `resetEncryptionMetricsForTests()`. |
| 4 | `packages/core/src/bootstrap.ts` | `om.cache.operations`, `om.cache.duration`, `om.cache.fallback_active` | `createCacheTelemetryObserver().isEnabled()` returns `hasTelemetryMetricConsumer() \|\| hasAnyApmObserver()`. In `onOperation(event)`, push monotonic `[endedAtMs - event.durationMs, endedAtMs]` into active `ApmRequestTraceContext` (`cache`) when open via `recordApmRequestInterval('cache', ...)` (using `performance.now()`). |
| 5 | `packages/queue-provider-kit/src/metrics.ts` | `om.queue.wait_time`, `om.queue.job.duration`, `om.queue.job.retries`, `om.queue.job.exhausted` *(note: `om.queue.job.stalled` is already emitted unconditionally via `recordTelemetryMetric` in `packages/queue-provider-bullmq/src/strategy.ts` — no edit needed)* | Replace per-call `if (!recorded) return` early exits with one upfront guard `if (!hasTelemetryMetricConsumer()) return` so all three execution metrics emit independently. |
| 6 | `packages/shared/src/lib/db/pool-instrumentation.ts` | `om.db.pool.connections`, `om.db.pool.pending_requests`, `om.db.pool.max`, `om.db.pool.wait_time` | `isConnectInstrumentationEnabled()` checks `Boolean(getTelemetryRuntime()) \|\| isTelemetryBackendEnabled() \|\| hasTelemetryMetricConsumer() \|\| hasAnyApmObserver()`. Subscribe once to `onTelemetryConsumerChange` to retroactively attach `connect` wrappers to active entries in `poolInstrumentationStore.entries` (zero circular imports). Runtime check inside `instrumentedConnect` uses `if (!hasTelemetryMetricConsumer() && !hasAnyApmObserver())`. In `recordWait(startedAtMs)`, push `[startedAtMs, endedAtMs]` (`performance.now()`) via `recordApmRequestInterval('db_pool_wait', ...)`. |
| 7 | `packages/shared/src/lib/crud/conflict-metrics.ts` | `om.crud.conflict` | Keep existing `recordTelemetryMetric` call and additively invoke `markApmRequestConflict(kind)` for all 4 `CrudConflictKind` values (`optimistic_lock`, `record_lock`, `unique_violation`, `foreign_key_violation`). |

### 3. Relocated Linear SQL Sanitizer (`packages/shared/src/lib/telemetry/sanitize-sql.ts`)

- Move the complete zero-dependency implementation from `packages/telemetry/src/provider/sanitize-sql.ts` to `packages/shared/src/lib/telemetry/sanitize-sql.ts`.
- Preserve exact public exports: `REDACTED_SQL_STATEMENT`, `TRUNCATED_SQL_MARKER`, `SanitizeSqlOptions`, `sanitizeSqlStatement`.
- Replace `packages/telemetry/src/provider/sanitize-sql.ts` with a **permanent** non-deprecated re-export bridge from `@open-mercato/shared/lib/telemetry/sanitize-sql`.

### 4. Low-Allocation `attachPoolQueryObserver` (`packages/shared/src/lib/db/pool-query-observer.ts`)

Attached in `packages/shared/src/lib/db/mikro.ts` for `purpose === 'runtime'` in two locations:
1. Primary pool `driverOptions.onPoolCreated`: immediately after `countPoolStatementsPerRequest(pool)` and **before** `configureDatabasePool(pool, ...)` (ahead of Enterprise RLS `Object.freeze(facade)` and `'submit' in query` guards).
2. Read-replica pools `replicas[].driverOptions.onPoolCreated`: immediately after `attachPoolErrorHandlers(pool)` and **before** `replicaRegistry.register(index, pool)` (which invokes `configureDatabasePool`), with `poolName = plan.poolId`. When `replica.recycle()` recreates a pool, the prior pool's observer entry is pruned via `pool.ended` (or disposed via the previous disposer).

```typescript
export const POOL_QUERY_RAW_SQL_MAX_CHARS = 65_536 as const

export type PoolQueryCompletionEvent = {
  readonly poolName: string
  /** Unsanitized SQL capped at 65,536 chars. Consumers MUST run `sanitizeSqlStatement` before logging, caching, or persisting. */
  readonly rawSql: string
  /** Monotonic `performance.now()` start timestamp. */
  readonly startedAtMs: number
  readonly durationMs: number
  readonly ok: boolean
  readonly isControlStatement: boolean
  /** PostgreSQL SQLSTATE code (e.g. '23505', '40P01') when available; never raw error message text. */
  readonly errorCode?: string
}

export type PoolQueryObserver = (event: PoolQueryCompletionEvent) => void

export type PoolQueryObserverTarget = PoolEventSource & {
  on(event: 'acquire', listener: (client: unknown) => void): unknown
  ended?: boolean
}

export function registerPoolQueryObserver(observer: PoolQueryObserver): () => void
export function hasPoolQueryObserver(): boolean
export function attachPoolQueryObserver(pool: PoolQueryObserverTarget, poolName: string): () => void
```

**Correctness, Security & Performance Guarantees:**
- **Global registry & warm-client retroactive attach:** Stored on `globalThis[Symbol.for('@open-mercato/shared.poolQueryObserver')]` alongside a `Set` of active runtime pools (disposed on `pool.ended`). When `attachPoolQueryObserver` runs with no observer registered yet, it registers the pool without wrapping clients. When `registerPoolQueryObserver` is called (before or after pool creation), it attaches `pool.on('acquire', wrapClient)` (as well as `pool.on('connect', wrapClient)`) to all active pools so **warm already-connected idle clients** are wrapped on their very next checkout (O(1) Symbol check on already-wrapped clients), and notifies `onTelemetryConsumerChange` listeners.
- **Idempotency guards:** Marks wrapped pools with `Symbol.for('@open-mercato/shared.poolQueryObserver.wrappedPool')` and wrapped `pg.Client` instances with `Symbol.for('@open-mercato/shared.poolQueryObserver.wrappedClient')` so HMR, `'acquire'` + `'connect'`, or repeated calls never double-wrap or double-count.
- **Positional 1–3 arg fast paths (zero `...args`/`apply` on hot path):** `wrappedQuery(a0?: unknown, a1?: unknown, a2?: unknown)` dispatches `arguments.length === 1 | 2 | 3` via direct `originalQuery.call(this, ...)` and falls back to `originalQuery.apply(this, arguments)` only when `arguments.length > 3`.
- **SQL text extraction:** `readQueryText(a0)` extracts `typeof a0 === 'string' ? a0 : (a0 && typeof a0 === 'object' && typeof (a0 as { text?: unknown }).text === 'string' ? (a0 as { text: string }).text : '')`, capped at `POOL_QUERY_RAW_SQL_MAX_CHARS` (`65 536`) to prevent multi-MB bulk-insert string retention.
- **All 3 `pg` execution styles without mutating inputs or leaking rejections (all wrapped in sync-throw `try/catch`):**
  1. **Callback (`typeof a1 === 'function'` or `typeof a2 === 'function'`):** Wraps only the callback parameter with a single `settled` flag inside sync-throw `try { ... } catch (syncErr) { finish(false, syncErr); throw syncErr }`; never allocates a Promise.
  2. **`Submittable` (`a0 && typeof a0 === 'object' && 'submit' in a0`):** Passes `a0` untouched to `originalQuery.call(this, a0)` inside sync-throw `try/catch` (preserving RLS `'submit' in query` semantics); if `typeof (a0 as { on?: unknown }).on === 'function'`, attaches once-guarded `'end'`, `'error'`, and `'close'` listeners (removing all three on first settle so cursors/streams never leak or double-emit). Non-EventEmitter `Submittable` objects complete without throwing.
  3. **Promise:** Calls `originalQuery.call(...)` inside `try { ... } catch (syncErr) { finish(false, syncErr); throw syncErr }`. When the return value is thenable, returns `result.then(onFulfilled, onRejected)` where `onFulfilled` calls `finish(true)` and returns `value`, and `onRejected` calls `finish(false, err)` and **rethrows `err`** — zero extra `async` wrapper, zero `UnhandledPromiseRejection`.
- **Case-insensitive O(1) control-statement detector:** Skips leading ASCII whitespace and leading `-- ...\n` or `/* ... */` comments (bounded scan), then checks case-insensitively with trailing token-boundary verification (`whitespace`, `;`, `(`, or end-of-string) for `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `SET LOCAL`, and `SELECT SET_CONFIG('app.current_tenant_id'` / `'app.current_organization_id'`.
- **Monotonic interval recording:** Inside `finish(...)`, if `!isControlStatement`, calls `recordApmRequestSqlInterval(startedAtMs, endedAtMs)` (`performance.now()`) before notifying the observer in `try/catch`.
- **Recursion immunity:** Dedicated APM storage pools are constructed outside `mikro.ts` and never call `attachPoolQueryObserver` or `instrumentDatabasePool`.

### 5. Monotonic `ApmRequestTraceContext` (`packages/shared/src/lib/apm/request-context.ts`)

Stored on `getRequestScopeSlot(APM_REQUEST_CONTEXT_SLOT, ...)` inside `runInOwnedRequestScope` (surviving duplicated Next.js server chunks via `globalThis[Symbol.for('@open-mercato/shared.requestScopeSlots')]`).

```typescript
export const APM_MAX_TRACKED_INTERVALS = 512 as const

export interface ApmRequestTraceContext {
  readonly source: ApmContextSource
  readonly traceId: string
  readonly spanId: string
  /** Monotonic `performance.now()` timestamp when the context opened. */
  readonly startedAtMs: number
  /** Wall-clock `Date.now()` timestamp when the context opened. */
  readonly wallStartEpochMs: number
  route: string
  method?: string
  moduleId?: string
  /** Observability-only tenant UUID; never used for authorization or OTel metric labels. */
  tenantId: string | null
  conflictKind: 'optimistic_lock' | 'record_lock' | 'unique_violation' | 'foreign_key_violation' | null
  closed: boolean
  recordInterval(category: 'db_sql' | 'db_pool_wait' | 'cache', startMs: number, endMs: number): void
  markConflict(kind: 'optimistic_lock' | 'record_lock' | 'unique_violation' | 'foreign_key_violation'): void
  finalize(endedAtMs?: number): ApmRequestBreakdown
}

// Complete STABLE exported function surface of `@open-mercato/shared/lib/apm/request-context`:
export function hasAnyApmObserver(): boolean
export function openApmRequestContext(input: {
  readonly source: ApmContextSource
  readonly route: string
  readonly method?: string
  readonly moduleId?: string
  readonly tenantId?: string | null
  readonly inboundTraceparent?: string | null
}): ApmRequestTraceContext | null
export function getActiveApmRequestContext(): ApmRequestTraceContext | null
export function recordApmRequestInterval(
  category: 'db_sql' | 'db_pool_wait' | 'cache',
  startMs: number,
  endMs: number,
): void
export function recordApmRequestSqlInterval(startMs: number, endMs: number): void
export function markApmRequestConflict(
  kind: 'optimistic_lock' | 'record_lock' | 'unique_violation' | 'foreign_key_violation',
): void
export function finalizeApmRequestContext(endedAtMs?: number): ApmRequestBreakdown | null
```

**Behavioral Rules:**
- **Zero-cost when off AND in OTLP-only mode:** `openApmRequestContext(...)` allocates ONLY when `hasAnyApmObserver()` (`hasTelemetryMetricObserver() || hasTelemetryHttpObserver() || hasPoolQueryObserver()`) is `true` — returning `null` in both telemetry-off AND OTLP-only deployments so OTLP-only mode pays zero context allocation or interval-union overhead.
- **W3C `traceId` / `spanId` resolution:**
  1. If `getTelemetryRuntime()` is active, read `captureTraceContext().traceparent` and parse valid `00-<32hex>-<16hex>-<2hex>`.
  2. Else if `TELEMETRY_TRUST_INBOUND_TRACE === 'true'` and inbound `traceparent` is valid non-zero W3C format, adopt inbound `traceId` and generate a fresh 16-hex `spanId`.
  3. Otherwise generate a local random 32-hex `traceId` + 16-hex `spanId` via `node:crypto` `randomBytes(24)`.
- **Flat numeric interval union:**
  - Intervals are pushed into a single flat `number[]` (`[start0, end0, ...]`) up to `APM_MAX_TRACKED_INTERVALS` (`512` pairs).
  - Cumulative category totals (`dbSqlMs`, `dbPoolWaitMs`, `cacheMs`) and `sqlCount` **continue accumulating** even after 512 intervals; once 512 pairs are reached, additional pairs skip the array and set `intervalsTruncated = true`.
  - On `finalize(endedAtMs = performance.now())`: sets `closed = true`, clamps all pairs to `[startedAtMs, endedAtMs]`, sorts pairs by start offset, and merges overlapping intervals linearly → `attributedUnionMs <= wallMs`; `unattributedWallMs = Math.max(0, wallMs - attributedUnionMs)`.
- **HTTP dispatcher wiring (`apps/mercato/src/app/api/[...slug]/route.ts` + byte-identical `packages/create-app/template/src/app/api/[...slug]/route.ts`):**
  - Opens `ApmRequestTraceContext` (`source: 'http'`) inside `runInOwnedRequestScope`, sets `route`, `method`, `moduleId`, and binds `tenantId` once auth resolves.
  - Finalizes `ctx` immediately before returning `Response` (including `CrudHttpError`, early `401/403/429/503`, and unhandled `5xx` throws) and invokes `recordTelemetryHttpDuration(event, { skipApmObserver: methodMetadata?.skipApmTracking === true })`.
  - Classifies `errorClass` on `5xx` using a closed allowlist (`Error`, `TypeError`, `RangeError`, `DatabaseError`, `TimeoutError`, `AbortError`, fallback `'Error'`) — never raw error messages.
  - **Hardened opt-in `Server-Timing` header:** Emitted ONLY when ALL SIX hold:
    1. `parseBooleanWithDefault(process.env.OM_APM_SERVER_TIMING, false) === true`,
    2. `ctx !== null` (an active APM observer opened a context with a valid `traceId`),
    3. `Boolean(auth?.sub)` (verified authenticated principal),
    4. `methodMetadata !== null && methodMetadata.requireAuth !== false`,
    5. Route path does NOT start with `/api/auth/`, `/api/sso/`, `/api/customer_accounts/login`, `/api/customer_accounts/password`, `/api/customer_accounts/reset`, or `/api/customer_accounts/magic-link`,
    6. `finalResponse.status < 400`.
    Attaches `Server-Timing: total;dur=<ms>, trace;desc="<traceId>"` using the immutable-header-safe clone pattern (`try { headers.set } catch { new NextResponse(...) }`).
- **Queue worker wiring (`packages/queue/src/worker/runner.ts`):** Wraps the job handler inside `runInOwnedRequestScope` (when not already owned), calls `openApmRequestContext({ source: 'job', route: queueName, tenantId: readJobTenant(job.metadata) ?? null })` (importing `readJobTenant` from `@open-mercato/queue-provider-kit/attribution`), and calls `finalizeApmRequestContext()` in `finally`. The open job context exists so active-context readers (`attachPoolQueryObserver` via `getActiveApmRequestContext()`) attribute worker SQL to `source: 'job'` and the job's `tenantId` (no separate job-completion observer is needed because queue duration/wait/retry metrics already flow through `recordJobExecution`).

### New Public Subpath Exports (`packages/shared/package.json`)

Explicitly verify and expose (covered by `./*` or explicit `exports` entries in `packages/shared/package.json`):
- `@open-mercato/shared/lib/telemetry/runtime` *(existing — additive exports)*
- `@open-mercato/shared/lib/telemetry/sanitize-sql` *(new)*
- `@open-mercato/shared/lib/db/pool-query-observer` *(new)*
- `@open-mercato/shared/lib/apm/request-context` *(new)*

### Commands & Events

N/A — this spec adds zero domain entities, zero database tables, zero user-facing mutations, and zero domain events. All observer registrations return idempotent disposers (`() => void`) for teardown and test isolation.

---

## Data Models

Zero database tables or ORM entities. All structures (`TelemetryHttpEvent`, `ApmRequestBreakdown`, `PoolQueryCompletionEvent`, `ApmRequestTraceContext`) are pure in-memory TypeScript types in `@open-mercato/shared`.

---

## API Contracts

Zero new HTTP endpoints. Additive changes to the shared API dispatcher (`apps/mercato/src/app/api/[...slug]/route.ts` + template mirror):
- Additive `MethodMetadata.skipApmTracking?: boolean` (suppresses APM HTTP observer on self-diagnostic routes while keeping OTLP HTTP duration intact).
- Additive opt-in `Server-Timing` header under the 6-condition security gate defined above.

---

## Internationalization (i18n)

N/A — zero user-facing UI strings. Internal diagnostic logs use structured `createLogger(...)` messages; internal assertions use the `[internal]` prefix (`packages/shared/AGENTS.md`).

---

## UI/UX

N/A — zero UI components or routes.

---

## Configuration

| Environment Variable | Default | Scope | Description |
|---|---|---|---|
| `OM_APM_SERVER_TIMING` | `false` | Web | Opt-in `Server-Timing` header on authenticated, `< 400`, non-auth responses |
| `TELEMETRY_TRUST_INBOUND_TRACE` | `false` (existing) | Web | Governs whether `ApmRequestTraceContext` adopts inbound W3C `traceparent` |

Document `OM_APM_SERVER_TIMING` in `apps/mercato/.env.example` and mirror into `packages/create-app/template/.env.example`.

---

## Migration & Compatibility

- **Database migrations:** None.
- **Backward compatibility (`BACKWARD_COMPATIBILITY.md`):**
  - `packages/telemetry/src/provider/sanitize-sql.ts`: permanent re-export bridge from `@open-mercato/shared/lib/telemetry/sanitize-sql.ts` (zero breaking change).
  - `TelemetryRuntime` (`@open-mercato/shared/lib/telemetry/runtime.ts`): all existing required/optional methods and signatures unchanged; all new observer hooks are strictly additive.
  - `apps/mercato/src/app/api/[...slug]/route.ts` ↔ `packages/create-app/template/src/app/api/[...slug]/route.ts`: kept byte-identical (`template-api-dispatcher-require-roles.test.ts`).
  - Document new STABLE import paths (`@open-mercato/shared/lib/telemetry/sanitize-sql`, `@open-mercato/shared/lib/db/pool-query-observer`, `@open-mercato/shared/lib/apm/request-context`) in `BACKWARD_COMPATIBILITY.md` §4 and ship an `upgrade-notes/unreleased/` fragment.

---

## Implementation Plan

### Phase 1: Metric/HTTP Observer Seams, Emitter Parity & Shared SQL Sanitizer
1. Move `sanitize-sql.ts` to `packages/shared/src/lib/telemetry/sanitize-sql.ts`, leave permanent re-export in `packages/telemetry/src/provider/sanitize-sql.ts`, and verify existing telemetry sanitizer tests pass.
2. Add `registerTelemetryMetricObserver`, `hasTelemetryMetricConsumer`, `registerTelemetryHttpObserver`, `hasTelemetryHttpObserver`, `onTelemetryConsumerChange`, `resetTelemetryObserversForTests`, and `recordTelemetryHttpDuration` to `packages/shared/src/lib/telemetry/runtime.ts` with `recordHistogram` fallback for partial runtimes, isolated observer `try/catch` (preserving active-runtime error propagation), overwrite warnings, and test reset helpers.
3. Update all 7 emitters (`command-bus.ts`, `enricher-runner.ts`, `encryption/metrics.ts`, `core/bootstrap.ts`, `queue-provider-kit/src/metrics.ts`, `db/pool-instrumentation.ts`, `crud/conflict-metrics.ts`) for APM-only + dual-mode parity.
4. Add unit tests verifying zero-consumer no-op, APM-only reception of all 17 `om.*` metrics across the 7 emitters, dual OTLP+APM zero double-counting, and throwing-observer isolation.

### Phase 2: Low-Allocation `attachPoolQueryObserver`, `ApmRequestTraceContext` & Dispatcher/Worker Wiring
1. Implement `packages/shared/src/lib/apm/request-context.ts` (monotonic `performance.now()` intervals, 512-pair cap with `intervalsTruncated`, clamped interval union, lock-conflict marker, W3C `traceId`/`spanId` with `TELEMETRY_TRUST_INBOUND_TRACE` guard).
2. Implement `packages/shared/src/lib/db/pool-query-observer.ts` (global pool registry + retroactive attach, Symbol idempotency guards, positional 1–3 arg fast paths, `Promise`/sync-throw/`callback`/`Submittable` once-guarded handling, case-insensitive comment-skipping control-statement detection, 65,536-char raw SQL cap).
3. Wire `attachPoolQueryObserver` into `packages/shared/src/lib/db/mikro.ts` for primary pool (before `configureDatabasePool`) and read-replica pools.
4. Wire `ApmRequestTraceContext`, `recordTelemetryHttpDuration` (`skipApmObserver`), closed `errorClass`, and 6-condition guarded `Server-Timing` into `apps/mercato/src/app/api/[...slug]/route.ts` and mirror byte-identically into `packages/create-app/template/src/app/api/[...slug]/route.ts`; wire job `ApmRequestTraceContext` in `packages/queue/src/worker/runner.ts`.
5. Add unit tests + mock-observer integration tests for real `mikro.ts` pool attachment (including RLS frozen-facade & `Submittable` compatibility), real `route.ts` dispatch (`Server-Timing` 6-condition security checks, `skipApmTracking` vs OTLP, immutable headers, post-`Response` unattributed SQL), and a microbenchmark confirming `attachPoolQueryObserver` overhead `< 1.5 µs`/query.

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/shared/src/lib/telemetry/sanitize-sql.ts` | Create | Canonical zero-dep linear SQL sanitizer |
| `packages/telemetry/src/provider/sanitize-sql.ts` | Modify | Permanent backward-compatible re-export bridge |
| `packages/shared/src/lib/telemetry/runtime.ts` | Modify | Single-slot metric & HTTP observers + `hasTelemetryMetricConsumer()` |
| `packages/shared/src/lib/commands/command-bus.ts` | Modify | Gate on `hasTelemetryMetricConsumer()`, emit via `recordTelemetryMetric` |
| `packages/shared/src/lib/crud/enricher-runner.ts` | Modify | Emit `om.enricher.duration` via `recordTelemetryMetric` |
| `packages/shared/src/lib/crud/conflict-metrics.ts` | Modify | Call `markApmRequestConflict(kind)` for all 4 conflict kinds |
| `packages/shared/src/lib/encryption/metrics.ts` | Modify | Gate on `hasTelemetryMetricConsumer()` + boolean `collectorRegistered` |
| `packages/core/src/bootstrap.ts` | Modify | Gate `CacheOperationObserver.isEnabled()` + push monotonic cache interval |
| `packages/queue-provider-kit/src/metrics.ts` | Modify | Single upfront `hasTelemetryMetricConsumer()` check; remove early exits |
| `packages/shared/src/lib/db/pool-instrumentation.ts` | Modify | Gate `connect` wrapper + push monotonic `db_pool_wait` interval |
| `packages/shared/src/lib/db/pool-query-observer.ts` | Create | Low-allocation pre-RLS `pg.Pool` query observer |
| `packages/shared/src/lib/db/mikro.ts` | Modify | Attach query observer on primary & read-replica pools before RLS |
| `packages/shared/src/lib/apm/request-context.ts` | Create | `ApmRequestTraceContext` on `requestScopeSlots` |
| `packages/queue/src/worker/runner.ts` | Modify | Open/close `ApmRequestTraceContext` (`source: 'job'`) per job |
| `apps/mercato/src/app/api/[...slug]/route.ts` | Modify | `ApmRequestTraceContext`, `recordTelemetryHttpDuration`, `skipApmTracking`, hardened `Server-Timing` |
| `packages/create-app/template/src/app/api/[...slug]/route.ts` | Modify | Byte-identical template mirror |
| `apps/mercato/.env.example` & `packages/create-app/template/.env.example` | Modify | Document `OM_APM_SERVER_TIMING` |
| `BACKWARD_COMPATIBILITY.md` & `upgrade-notes/unreleased/*` | Modify / Create | Document additive STABLE subpath exports & upgrade notes |

---

## Risks & Impact Review

### Data Integrity Failures
- Zero database writes. In-memory request context is held in `WeakMap<RequestDisposals, ...>` and reclaimed with the request scope. Query arguments passed to `pg` are never mutated; sync throws and Promise rejections propagate identically to the caller.

### Cascading Failures & Side Effects
- Throwing observers cannot disrupt HTTP, SQL, cache, encryption, command, or queue execution because every observer dispatch runs inside an isolated `try/catch` with 30 s throttled warning logs and intentional exemption from `reportTelemetryError` recursion.

### Tenant & Data Isolation Risks
- `ApmRequestTraceContext.tenantId` is observability-only and never reaches authorization, RLS, or OTel metric labels.
- `Server-Timing` is blocked unless all 6 guards hold (explicit opt-in, active APM context `ctx !== null`, authenticated principal, authenticated route metadata, non-auth path, `status < 400`).

### Migration & Deployment Risks
- Zero DB migrations; fully backward-compatible additive OSS seams can deploy independently ahead of any APM consumer.

### Operational Risks
- Cross-chunk Next.js server bundle duplication is mitigated by storing every registry on `globalThis` via `Symbol.for(...)`.
- Multi-MB bulk SQL strings cannot pin memory in observer events thanks to the 65,536-character raw-SQL cap.

### Risk Register

#### Enterprise RLS Facade Collision on `pg.Pool`
- **Scenario**: Wrapping `pg.Pool` after `configureDatabasePool` fails on `Object.freeze(facade)` or triggers RLS `'submit' in query` rejection.
- **Severity**: Critical
- **Affected area**: `packages/shared/src/lib/db/mikro.ts`, `packages/enterprise/src/lib/rls/runtime/pool.ts`
- **Mitigation**: Attach `attachPoolQueryObserver` before `configureDatabasePool` (including before `replicaRegistry.register` on read replicas) via `pool.on('connect')` and `pool.on('acquire')`, never mutate `pg` query inputs, and verify with unit + mock-RLS integration tests.
- **Residual risk**: Low.

#### Unhandled Rejection or Double-Counting in `attachPoolQueryObserver`
- **Scenario**: Incorrect Promise tapping or missing HMR/test idempotency guards triggers `UnhandledPromiseRejection` or double-counted SQL metrics.
- **Severity**: High
- **Affected area**: `packages/shared/src/lib/db/pool-query-observer.ts`
- **Mitigation**: Return `result.then(onFulfilled, onRejected)` rethrowing `err` on rejection, guard sync throws, use `settled` once-flag on callbacks/`Submittable`, and stamp wrapped pools/clients with `Symbol.for(...)` markers.
- **Residual risk**: Low — fully covered by unit tests.

#### Timing Side-Channel via `Server-Timing`
- **Scenario**: `OM_APM_SERVER_TIMING=true` leaks authentication or rate-limit timing on unauthenticated/auth routes or `401/403/429` responses.
- **Severity**: High
- **Affected area**: `apps/mercato/src/app/api/[...slug]/route.ts`
- **Mitigation**: Hard 6-condition gate requiring explicit `OM_APM_SERVER_TIMING=true`, active `ctx !== null`, `Boolean(auth?.sub)`, explicit authenticated metadata, exclusion of `/api/auth/*`, `/api/sso/*`, and `/api/customer_accounts/{login,password,reset,magic-link}*`, and `status < 400`.
- **Residual risk**: Low — covered by route integration tests.

#### Clock-Domain Mismatch Breaking Interval Union
- **Scenario**: One producer records `Date.now()` while `ApmRequestTraceContext` clamps to `performance.now()`, silently zeroing out breakdown time.
- **Severity**: Medium
- **Affected area**: `packages/shared/src/lib/apm/request-context.ts`, `pool-query-observer.ts`, `pool-instrumentation.ts`, `core/bootstrap.ts`
- **Mitigation**: Mandate `performance.now()` across all interval producers with explicit TypeScript naming (`startedAtMs` vs `wallStartEpochMs`) and unit tests asserting realistic overlap math.
- **Residual risk**: Negligible.

#### SQL Hot-Path Allocation Regression
- **Scenario**: Rest parameters (`...args`), `apply`, or extra closures inside `attachPoolQueryObserver` add latency beyond the `< 1.5 µs`/query OSS slice of the `5 µs`/SQL APM budget.
- **Severity**: High
- **Affected area**: `packages/shared/src/lib/db/pool-query-observer.ts`
- **Mitigation**: Positional 1–3 argument dispatch, flat `number[]` interval array, zero hot-path regexes, and a Phase 2 microbenchmark gate.
- **Residual risk**: Low.

---

## Final Compliance Report — 2026-12-15

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/shared/AGENTS.md`
- `packages/telemetry/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/queue/AGENTS.md`
- `packages/cache/AGENTS.md`
- `packages/create-app/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No direct ORM relationships between modules; keep modules isomorphic & independent | Compliant | Zero ORM entities; zero `@open-mercato/enterprise` or `@opentelemetry/*` imports |
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching contract surfaces | Compliant | Permanent re-export bridge in `packages/telemetry/src/provider/sanitize-sql.ts`; strictly additive exports on `telemetry/runtime.ts` |
| `packages/shared/AGENTS.md` | Zero domain dependencies; no `any` in exported interfaces; use `parseBooleanWithDefault` | Compliant | Narrow typed interfaces only; `parseBooleanWithDefault` for `OM_APM_SERVER_TIMING` |
| `packages/telemetry/AGENTS.md` | Keep metric labels low-cardinality (never tenant/org/user IDs); honor `TELEMETRY_TRUST_INBOUND_TRACE`; cross-bundle state on `globalThis` | Compliant | Tenant IDs stay off OTel metric labels; `ApmRequestTraceContext` honors `TELEMETRY_TRUST_INBOUND_TRACE`; all registries use `globalThis[Symbol.for(...)]` |
| `packages/telemetry/AGENTS.md` | Report every recorded error via `reportError` | Compliant (exempted) | Observer dispatch catches explicitly document recursion exemption (matching `telemetry/runtime.ts:144` and `queue-provider-kit/src/metrics.ts:73`) |
| `packages/telemetry/AGENTS.md` | Keep `@opentelemetry/*` imports restricted to `otlp-provider.ts` and `BrowserTelemetry.tsx` | Compliant | Zero `@opentelemetry/*` imports added anywhere |
| `packages/queue/AGENTS.md` | Treat `metadata._tenant` as observability-only; emit queue metrics via `recordJobExecution` | Compliant | Worker job context reads `readJobTenant(job.metadata)` solely for observability; `recordJobExecution` keeps closed labels |
| `packages/create-app/AGENTS.md` | Mirror `apps/mercato/src/app/api/[...slug]/route.ts` and `.env.example` byte-identically into template | Compliant | Included in Phase 2 and File Manifest |
| `packages/core/AGENTS.md` | API routes / UI / Encryption rules | N/A | No new API routes, UI pages, or database entities introduced |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | In-memory DTOs (`ApmRequestBreakdown`, `TelemetryHttpEvent`) share identical types across context and dispatcher |
| API contracts match UI/UX section | Pass | Both N/A (dispatcher-only additive metadata/header) |
| Risks cover all runtime hooks | Pass | RLS collision, Promise/Submittable safety, `Server-Timing` side-channel, clock mismatch, and hot-path allocations covered |
| Commands defined for all mutations | Pass | No persistent state mutations in this spec; all registrations provide disposers |
| Cache strategy covers all read APIs | Pass | No read APIs in this spec |

### Non-Compliant Items
None.

### Verdict
- **Fully compliant**: Approved — ready for implementation.

## Changelog

### 2026-12-15
- Initial specification (split from combined OSS draft per fresh-context §1 scope-cohesion review and maintainer approval).
- Review — 2026-12-15:
  - **Reviewer**: Agent (fresh-context staff-engineer audit + author revision)
  - **Security**: Passed (hardened 6-condition `Server-Timing` gate, 65 KB raw SQL cap, `TELEMETRY_TRUST_INBOUND_TRACE` enforcement, zero tenant labels on OTel metrics)
  - **Performance**: Passed (positional 1–3 arg `attachPoolQueryObserver`, monotonic `performance.now()` flat interval arrays, 512-pair cap, `< 1.5 µs`/query OSS microbenchmark target)
  - **Cache**: N/A (no read APIs)
  - **Commands**: N/A (process-local hook registrations with disposers)
  - **Risks**: Passed (RLS, Promise rejection safety, clock domain, cross-chunk `globalThis` isolation)
  - **Verdict**: Approved (fresh-context §1 scope-cohesion check: `PASS`)
