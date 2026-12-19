# OSS Telemetry, Request-Context & SQL Pool Ingestion Seams

Source research: `.ai/analysis/enterprise-apm-research-report.md` (v12.4, branch `docs/enterprise-apm-research-report`) · Open Source Edition
Companion OSS spec: [`.ai/specs/2026-12-15-apm-storage-driver-contract.md`](2026-12-15-apm-storage-driver-contract.md) (lands with PR 2 of the series)
Downstream Enterprise spec: [`.ai/specs/enterprise/2026-12-15-enterprise-apm.md`](enterprise/2026-12-15-enterprise-apm.md) (lands with PR 3 of the series)

## TLDR

**Key Points:**
- Add zero-dependency MIT OSS observability seams in `@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/queue-provider-kit`, and the API dispatcher so any lightweight in-process APM observer (Variant D — OTel Semantic Convention names + W3C `traceId`/`spanId`, without loading `@opentelemetry/sdk-node`) receives application, database, cache, encryption, command, enricher, queue, and conflict telemetry even when `TELEMETRY_BACKEND=off`.
- Relocate the zero-dependency linear SQL sanitizer `sanitizeSqlStatement` from `@open-mercato/telemetry` to `@open-mercato/shared` (old path kept as a `@deprecated` re-export bridge) and add a low-allocation below-RLS `pg.Pool` query observer and an `ApmRequestTraceContext` carried in its own `AsyncLocalStorage` for monotonic interval-union latency breakdown.

**Scope:**
- Single-slot metric observer (`registerTelemetryMetricObserver`), HTTP completion observer (`registerTelemetryHttpObserver`), and unified `hasTelemetryMetricConsumer()` predicate in `@open-mercato/shared/lib/telemetry/runtime.ts` (keeping `withTelemetrySpan` single-consumer).
- Emitter gating parity across all 7 existing `om.*` emitters (`command-bus`, `enricher-runner`, `encryption`, `cache`, `queue-provider-kit`, `db/pool-instrumentation`, `crud/conflict-metrics`) so APM-only deployments receive every built-in signal with zero double-counting when OTLP runs in parallel; in APM-only mode the APM consumer drives the pull-based metric collectors (`collectTelemetryMetrics()`) that the OTel sampler drives today.
- Relocation of `sanitizeSqlStatement` to `@open-mercato/shared/lib/telemetry/sanitize-sql.ts`; `packages/telemetry/src/provider/sanitize-sql.ts` becomes a `@deprecated` re-export (`earliest-removal=0.13.0`) per `BACKWARD_COMPATIBILITY.md` §4.
- Telemetry-consumer intent declared up front (`declareTelemetryConsumer`), so the pool-wait `connect` wrapper is installed below Enterprise RLS at pool creation only when telemetry or an APM consumer is expected — zero wrapper when both are off.
- Low-allocation, idempotent `attachPoolQueryObserver` on primary and read-replica `pg.Pool`s in `mikro.ts` (attached before Enterprise RLS boundaries), with positional 1–3 argument dispatch and `Promise`/`callback`/`Submittable` handling.
- `ApmRequestTraceContext` in a dedicated `AsyncLocalStorage` for `/api/[...slug]` HTTP requests and queue worker jobs (survives the nested `runInOwnedRequestScope` that every worker job opens), using one monotonic clock (`performance.now()`) for interval-union Wall-Clock vs Cumulative breakdown, lock-conflict attribution, local W3C `traceId`/`spanId` generation, and strictly guarded opt-in `Server-Timing`.
- **Prerequisite:** #12700 (single HTTP-duration recording point in `dispatchRequest`, OTel only) lands first; this spec then changes that one call.

**Concerns:**
- **Hot-path overhead budget:** When unregistered, every seam MUST short-circuit on a single global check with negligible cost (verified by Phase 0 `V4-off`). When registered, `attachPoolQueryObserver` + `ApmRequestTraceContext` MUST avoid `...args`/`apply`, extra closures, and redundant Promise wrappers so the end-to-end SQL path stays within `<= 5 µs` direct CPU cost per SQL query.
- **Zero Enterprise/OTel coupling:** No file in this spec may import `@open-mercato/enterprise` or `@opentelemetry/*`, and no OSS helper may hardcode `OM_ENABLE_ENTERPRISE_MODULES*` environment variables.

---

## Overview

Open Mercato already instruments core subsystems (`om.command.duration`, `om.enricher.duration`, `om.encryption.dek_cache`, `om.encryption.decrypt.duration`, `om.cache.operations`, `om.cache.duration`, `om.cache.fallback_active`, `om.queue.wait_time`, `om.queue.job.duration`, `om.queue.job.retries`, `om.queue.job.stalled`, `om.queue.job.exhausted`, `om.db.pool.connections`, `om.db.pool.pending_requests`, `om.db.pool.max`, `om.db.pool.wait_time`, `om.crud.conflict`, `om.db.read_routing.decisions`, `om.db.replica.healthy`, `om.db.replica.lag_ms`, `om.audit_logs.pending_writes`, `om.audit_logs.oldest_pending_age`, `om.audit_logs.dropped`, and `om.mcp.transport_auth.rejected` — 24 built-in metrics today) via `@open-mercato/shared/lib/telemetry/runtime.ts`. Several of them (`om.db.pool.connections`, `om.db.pool.pending_requests`, `om.db.pool.max`, the re-emitted `om.cache.fallback_active`, the coalesced `om.encryption.dek_cache` counts, `om.db.replica.*`, `om.audit_logs.pending_writes`, `om.audit_logs.oldest_pending_age`) are produced only by pull-based collectors registered with `registerTelemetryMetricCollector`, which run only when something calls `collectTelemetryMetrics()` — today only the OTel sampler in `@open-mercato/telemetry` (`runtime-metrics.ts`, plus a final pull in `init.ts` shutdown). However, a lightweight in-process APM consumer cannot consume these signals without loading `@opentelemetry/sdk-node` because:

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

1. **Single-observer metric & HTTP seams (`packages/shared/src/lib/telemetry/runtime.ts`):** Add `registerTelemetryMetricObserver`, `hasTelemetryMetricConsumer`, `registerTelemetryHttpObserver`, `recordTelemetryHttpDuration`, and the up-front intent API `declareTelemetryConsumer` / `hasDeclaredTelemetryConsumer` on the existing `globalThis` telemetry store while keeping `withTelemetrySpan` single-consumer.
2. **Emitter gating parity (7 call sites):** Switch gated emitters to `hasTelemetryMetricConsumer()` and `recordTelemetryMetric()`, feeding OTel (when enabled) and an APM observer (when registered) independently with zero double-counting. The pool-wait `connect` wrapper is installed at pool creation (below RLS) when telemetry or a declared consumer exists, and never retroactively.
3. **Relocated linear SQL sanitizer (`packages/shared/src/lib/telemetry/sanitize-sql.ts`):** Move zero-dependency `sanitize-sql.ts` into `@open-mercato/shared` and turn `packages/telemetry/src/provider/sanitize-sql.ts` into a `@deprecated` re-export bridge (`earliest-removal=0.13.0`).
4. **Low-allocation `attachPoolQueryObserver` (`packages/shared/src/lib/db/pool-query-observer.ts`):** Attach before `configureDatabasePool` on primary and read-replica pools in `mikro.ts` with idempotent Symbol guards, positional 1–3 arg fast paths, `Promise`/`callback`/`Submittable` handling, O(1) case-insensitive control-statement detection, and lazy attachment to already-created pools if an observer registers later (safe below RLS: it listens to pool events and wraps the physical client, which RLS binds per lease only after `acquire` fires).
5. **Monotonic `ApmRequestTraceContext` (`packages/shared/src/lib/apm/request-context.ts`):** Carried in a dedicated `AsyncLocalStorage` (entered only when an APM observer exists) for `/api/[...slug]` HTTP routes and queue worker jobs, using `performance.now()` consistently across all producers, closing on `Response` return, generating local W3C `traceId`/`spanId` when OTel is off, and supporting strictly authenticated opt-in `Server-Timing`.

### Design Decisions

| Decision | Rationale |
|---|---|
| **Single metric/HTTP/pool observer slot (not N-observer `Set`)** | Avoids array/iterator allocations on every metric/SQL hot-path call. Re-registering over an existing observer logs a throttled warning rather than failing silently. |
| **Keep `withTelemetrySpan` single-consumer** | Multi-observer `withSpan` has undefined return-value and exception semantics; lightweight APM derives breakdown from flat numeric intervals rather than span trees. |
| **Single monotonic clock domain (`performance.now()`) for all intervals** | Prevents silent discarding when `finalize()` clamps intervals to `[startedAtMs, endedAtMs]`. Epoch `Date.now()` is retained separately as `wallStartEpochMs` only for persisted timestamps. |
| **`@deprecated` re-export bridge in `packages/telemetry/src/provider/sanitize-sql.ts` (`earliest-removal=0.13.0`)** | `@open-mercato/telemetry/provider/sanitize-sql` is public through the package's `./*/*` export, and `BACKWARD_COMPATIBILITY.md` §4 requires a moved module's old path to be re-exported with `@deprecated`. Existing consumers keep working for at least one minor release; `otlp-provider.ts` switches to the new path immediately. |
| **Own `AsyncLocalStorage` for `ApmRequestTraceContext` (not `requestScopeSlots`)** | Every real worker job opens its own `runInOwnedRequestScope` (`packages/cli/src/lib/worker-job-handler.ts:48`, `packages/search/src/modules/search/lib/worker-database.ts:13`), which allocates a fresh `RequestDisposals` and therefore an empty slot map, so a slot-stored context opened in `runner.ts` would be invisible to 100% of worker SQL. A dedicated `AsyncLocalStorage` is not shadowed by nested owned scopes, covers the HTTP dispatcher and every job that runs through `packages/queue/src/worker/runner.ts` (job entry points outside it are a known v1 gap, §5 "Queue worker wiring"), and matches how OpenTelemetry JS (`AsyncLocalStorageContextManager`), Sentry Node and `dd-trace` carry trace context. It is entered only when an APM observer is registered, so off/OTLP-only mode pays nothing. |
| **Telemetry-consumer intent declared up front (`declareTelemetryConsumer`)** | pg-pool emits no event when a connection is requested (only `acquire` at hand-out) and has no `diagnostics_channel`, so pool-wait time needs a `pool.connect` wrapper. DI registrars run after `getOrm()` creates the pool (`packages/shared/src/lib/di/container.ts`), so an APM observer always registers too late to decide wrapper installation, and wrapping retroactively lands *above* the Enterprise RLS boundary (it would time RLS's `set_config` round-trip and break RLS `dispose()`'s `pool.connect === connect` restore). A consumer module therefore declares intent from its `generators.ts` `bootstrapRegistration` hook — the same hook RLS uses, guaranteed to run before the first pool (`registerDatabaseRuntimeAdapter` throws otherwise). This generalizes the existing `isTelemetryBackendEnabled()` up-front signal (#12338). Disabled module or no Enterprise → no declaration → no wrapper. |
| **Lazy retroactive attachment via active-pool registry in `pool-query-observer.ts`** | Works for both Enterprise and custom OSS observers regardless of whether `registerPoolQueryObserver` runs before or after `mikro.ts` initializes pools, without referencing Enterprise env flags inside `@open-mercato/shared`. Unlike the `connect` wrapper this stays below RLS: it uses pool `connect`/`acquire` events and wraps the physical client's `query`, which RLS binds per lease after `acquire` fires. |
| **One HTTP-duration recording point in `dispatchRequest` (prerequisite #12700)** | The dispatcher records `http.server.request.duration` at 12 exits today; the two most recent telemetry bugs were missed exits (#12096, #12332). #12700 consolidates OTel recording into one place first (pure refactor); this spec then replaces that single call with `recordTelemetryHttpDuration(...)` instead of touching every exit. |
| **Close HTTP `ApmRequestTraceContext` when `Response` returns** | Matches v1.0 design decision: keeps request wall time deterministic and attributes post-response fire-and-forget SQL (e.g. async access logs) to `background / unattributed`. |
| **Defer `/api/auth/login` HTTP tracking to v1.1** | Keeps v1.0 HTTP dispatcher edits isolated to `apps/mercato/src/app/api/[...slug]/route.ts` (+ `create-app/template` byte-identical mirror). |
| **Explicit `reportError` recursion exemption inside observer catches** | Calling `reportTelemetryError` inside `recordTelemetryMetric` / `recordTelemetryHttpDuration` / `attachPoolQueryObserver` catches could recursively re-enter a failing telemetry sink; those catches log a 30 s-throttled warning and never re-enter `reportError` (matching `telemetry/runtime.ts:144` and `queue-provider-kit/src/metrics.ts:73`). |
| **APM consumer pulls metric collectors only while no OTel runtime is registered** | Collector-backed gauges and coalesced counters reach any consumer only when `collectTelemetryMetrics()` runs, and its only caller today is the OTel sampler. Letting the APM consumer drive the existing `collectTelemetryMetrics()` on its own timer — and skip the tick whenever `getTelemetryRuntime()` is set — needs no new OSS API, leaves the OTel sampling cadence untouched, and guarantees one puller at a time, so draining collectors (`flushEncryptionMetrics`) never splits counts between two pullers. Every collector emits through `recordTelemetryMetric`, which already fans out to the observer, so in dual mode the observer receives the OTel-driven pulls. A shared sampler seam was rejected: it adds a contract surface and changes OTel sampling code for no extra capability. |
| **Request context captured once at call entry for pool producers** | pg invokes query callbacks, `Submittable` `end`/`error` listeners and callback-style `pool.connect` from the socket's or pg-pool's own async context, not the caller's; pg-pool's `pool.query` is itself callback-based. Reading the active `AsyncLocalStorage` context at settle time would attribute those intervals to whichever context created the connection — possibly another request. `wrappedQuery` and `instrumentedConnect` therefore read `getActiveApmRequestContext()` once, synchronously, at entry and record into that captured context with `recordApmContextInterval(ctx, …)`. It is also one ALS read per call instead of one per settle. |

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
        PQO["db/pool-query-observer.ts<br/>attachPoolQueryObserver (below RLS)"]
        CTX["apm/request-context.ts<br/>ApmRequestTraceContext in own AsyncLocalStorage"]
        OBS_STATE["apm/observer-state.ts (internal leaf)<br/>pool-observer slot + hasAnyApmObserver"]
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
    POOL --> CTX
    PQO --> CTX
    PQO --> OBS_STATE
    CTX --> OBS_STATE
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
- `onTelemetryConsumerChange(listener: () => void): () => void` — subscribes to observer/runtime registration changes (notified by `registerTelemetryRuntime`, `registerTelemetryMetricObserver`, `registerTelemetryHttpObserver`, and their disposers, as well as `registerPoolQueryObserver` via a shared notify helper). Each notification also recomputes an internal cached `consumerActive` boolean on the store so per-call hot-path checks are a single property read. Listeners MUST NOT install wrappers on already-created pools; `pool-instrumentation.ts` only uses it to log the one-time "declare the consumer at bootstrap" warning (§2 row 6).
- `declareTelemetryConsumer(id: string): void` — up-front intent: "this process will register a telemetry consumer". MUST be called before the first database pool is created — from a module's `generators.ts` `bootstrapRegistration` hook (the hook Enterprise RLS uses; it runs in web, worker and CLI processes before `getOrm()`). Idempotent per `id` and silent on repeats (duplicated Next.js chunks, HMR). Generic: `@open-mercato/shared` never names Enterprise modules or reads `OM_ENABLE_ENTERPRISE_MODULES*`.
- `hasDeclaredTelemetryConsumer(): boolean` — `true` once any consumer intent was declared.
- `resetTelemetryObserversForTests(): void` — test-only helper clearing `metricObserver`, `httpObserver`, declared consumer ids, consumer-change listeners, the cached `consumerActive` flag, and observer warning throttle state for deterministic Jest isolation.
- `recordTelemetryHttpDuration(event: TelemetryHttpEvent, options?: RecordTelemetryHttpDurationOptions): void` — forwards `(event.method, event.route, event.status, event.wallStartEpochMs)` to `current.active?.recordHttpDuration(...)` AND (unless `options?.skipApmObserver === true`) calls `current.httpObserver?.(event)` inside an isolated `try/catch`.

### 2. Emitter Gating Parity (All 7 Built-In Emitters)

| # | File | Signals | Required OSS Change |
|---|---|---|---|
| 1 | `packages/shared/src/lib/commands/command-bus.ts` | `om.command.duration` | Gate `runObservedCommand` on `if (!getTelemetryRuntime() && !hasTelemetryMetricConsumer()) return fn(NOOP_COMMAND_SPAN)`. Emit `om.command.duration` via `recordTelemetryMetric({ kind: 'histogram', ... })`. Invoke `withTelemetrySpan` only when `getTelemetryRuntime()` is active; otherwise invoke `run(NOOP_COMMAND_SPAN)` directly (zero span overhead in APM-only mode). |
| 2 | `packages/shared/src/lib/crud/enricher-runner.ts` | `om.enricher.duration` | Emit via `recordTelemetryMetric({ kind: 'histogram', name: ENRICHER_DURATION_METRIC, value, labels: { 'enricher.id': enricherId, outcome }, unit: 's' })` instead of `getTelemetryRuntime()?.recordHistogram?.(...)`. |
| 3 | `packages/shared/src/lib/encryption/metrics.ts` | `om.encryption.dek_cache`, `om.encryption.decrypt.duration` | `isEncryptionMetricsActive()` returns `hasTelemetryMetricConsumer()`. `recordDekCacheMetric` replaces its own early return `if (typeof runtime?.recordMetric !== 'function') return` with `if (!isEncryptionMetricsActive()) return`, so the DEK counter path, the decrypt-duration sampler (`tenantDataEncryptionService.ts`) and `flushEncryptionMetrics` share one gate; without this the DEK hit/miss/coalesced counts are never buffered in APM-only mode. Track collector registration via boolean `state.collectorRegistered` (registered once, not `state.registeredRuntime !== runtime`) so the coalesced DEK collector registers in APM-only mode too; reset in `resetEncryptionMetricsForTests()`. |
| 4 | `packages/core/src/bootstrap.ts` | `om.cache.operations`, `om.cache.duration`, `om.cache.fallback_active` | `createCacheTelemetryObserver().isEnabled()` returns `hasTelemetryMetricConsumer() \|\| hasAnyApmObserver()`. In `onOperation(event)`, push monotonic `[endedAtMs - event.durationMs, endedAtMs]` into active `ApmRequestTraceContext` (`cache`) when open via `recordApmRequestInterval('cache', ...)` (using `performance.now()`). |
| 5 | `packages/queue-provider-kit/src/metrics.ts` | `om.queue.wait_time`, `om.queue.job.duration`, `om.queue.job.retries`, `om.queue.job.exhausted` *(note: `om.queue.job.stalled` is already emitted unconditionally via `recordTelemetryMetric` in `packages/queue-provider-bullmq/src/strategy.ts` — no edit needed)* | Replace per-call `if (!recorded) return` early exits with one upfront guard `if (!hasTelemetryMetricConsumer()) return` so all three execution metrics emit independently. |
| 6 | `packages/shared/src/lib/db/pool-instrumentation.ts` | `om.db.pool.connections`, `om.db.pool.pending_requests`, `om.db.pool.max`, `om.db.pool.wait_time` | `isConnectInstrumentationEnabled()` (evaluated once, at pool creation) checks `Boolean(getTelemetryRuntime()) \|\| isTelemetryBackendEnabled() \|\| hasDeclaredTelemetryConsumer()`. The wrapper is installed only then, below RLS, exactly where it is installed today: primary pool in `mikro.ts` before `configureDatabasePool`; replicas in `replica-driver.ts` before the outer `onPoolCreated` → `replicaRegistry.register` → `configureDatabasePool`; secondary pools (pgvector, events publisher, KMS) unchanged. **Never wrap `pool.connect` retroactively.** The per-call check inside `instrumentedConnect` reads the cached `consumerActive` flag (runtime or any observer present) and, when false, calls the original `connect` directly. Subscribe once to `onTelemetryConsumerChange` only to log a single warning per pool when a consumer appears while that pool has no wrapper ("pool wait unavailable; declare the consumer at bootstrap"). `instrumentedConnect` reads `getActiveApmRequestContext()` once at entry (only when `consumerActive`), and `recordWait(startedAtMs, apmCtx)` pushes `[startedAtMs, endedAtMs]` (`performance.now()`) into that captured context via `recordApmContextInterval(apmCtx, 'db_pool_wait', ...)` — never via an ambient lookup at settle time, because the callback form of `connect` settles in pg-pool's internal async context. |
| 7 | `packages/shared/src/lib/crud/conflict-metrics.ts` | `om.crud.conflict` | Keep existing `recordTelemetryMetric` call and additively invoke `markApmRequestConflict(kind)` for all 4 `CrudConflictKind` values (`optimistic_lock`, `record_lock`, `unique_violation`, `foreign_key_violation`). |

Row 4 keeps the ambient `recordApmRequestInterval('cache', ...)`: the cache service invokes `onOperation` from the awaiting caller's own continuation, so the active context is the caller's. Emitters outside these 7 files (`replica-driver.ts` read-routing and replica gauges, `telemetry/pending.ts` audit-log gauges and drops, `ai-assistant` `mcp-audit.ts`) already emit through `recordTelemetryMetric`, so they reach the observer without edits once `recordTelemetryMetric` fans out; their collector-backed gauges depend on the pull ownership below.

**Collector pull ownership (`collectTelemetryMetrics()`):**
- With an OTel runtime registered, the OTel sampler (`packages/telemetry/src/runtime-metrics.ts`) keeps pulling collectors on its own cadence; each collector emits through `recordTelemetryMetric`, so the metric observer receives every pulled point too. No change to `@open-mercato/telemetry`.
- With no OTel runtime registered (APM-only), the APM consumer owns pulling: it calls the existing `collectTelemetryMetrics(onError)` from its own `unref()`'d timer and skips the tick whenever `getTelemetryRuntime()` is set, so at most one puller drains collectors at a time (no split or doubled DEK counts, unchanged OTel cadence). The skip rule assumes a registered OTel runtime always has a running sampler: `initTelemetry` starts `startRuntimeMetrics` right after `registerTelemetryRuntime` (`packages/telemetry/src/init.ts:91-95`) and stops it before disposing the runtime. The JSDoc states this assumption; anything that calls `registerTelemetryRuntime` directly without a sampler leaves collectors unpulled. The consumer clears the timer in its disposer. This is a documented obligation of the observer owner (JSDoc on `registerTelemetryMetricObserver` and the `packages/shared/AGENTS.md` row), not new OSS API.
- Collector registration MUST NOT depend on an OTel runtime: pool, cache, replica and audit-log collectors already register unconditionally; the encryption collector switches to `state.collectorRegistered` (row 3).

### 3. Relocated Linear SQL Sanitizer (`packages/shared/src/lib/telemetry/sanitize-sql.ts`)

- Move the complete zero-dependency implementation from `packages/telemetry/src/provider/sanitize-sql.ts` to `packages/shared/src/lib/telemetry/sanitize-sql.ts`.
- Preserve exact public exports: `REDACTED_SQL_STATEMENT`, `TRUNCATED_SQL_MARKER`, `SanitizeSqlOptions`, `sanitizeSqlStatement`.
- Replace `packages/telemetry/src/provider/sanitize-sql.ts` with a re-export bridge from `@open-mercato/shared/lib/telemetry/sanitize-sql`, each export annotated `/** @deprecated Import from @open-mercato/shared/lib/telemetry/sanitize-sql. earliest-removal=0.13.0 */` (passes `scripts/check-deprecations.mts`). The path is public via `@open-mercato/telemetry`'s `./*/*` export, so `BACKWARD_COMPATIBILITY.md` §4 requires the deprecation bridge for at least one minor release.
- Switch `packages/telemetry/src/provider/otlp-provider.ts` (the only in-repo consumer) to the new shared path in the same change.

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
  /**
   * APM context captured synchronously when the query was issued (never looked up at settle time).
   * `null` when no context was active; `context.closed === true` when the query outlived its
   * request/job — observers classify both as `background / unattributed`.
   */
  readonly context: ApmRequestTraceContext | null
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
- **Why retroactive attach is safe here (unlike `pool.connect`):** the observer never replaces `pool.connect`; it listens to pool `connect`/`acquire` events and wraps the physical client's `query`. pg-pool emits `connect` (new clients) and `acquire` synchronously before it resolves the checkout (`pg-pool/index.js` `_acquireClient`), and Enterprise RLS captures `physical.query.bind(physical)` per lease only after `originalConnect` resolves and never writes `physical.query` (`packages/enterprise/src/lib/rls/runtime/pool.ts:93`), so the wrapper always sits below the RLS facade and survives release. RLS's own `select set_config('app.current_tenant_id', $1, false)` therefore passes through the wrapper and is classified as a control statement (excluded from `db_sql` intervals).
- **Global registry & warm-client retroactive attach:** The observer slot lives in the internal leaf module `packages/shared/src/lib/apm/observer-state.ts` (see §5) on `globalThis[Symbol.for('@open-mercato/shared.poolQueryObserver')]` alongside a `Set` of active runtime pools (disposed on `pool.ended`). When `attachPoolQueryObserver` runs with no observer registered yet, it registers the pool without wrapping clients. When `registerPoolQueryObserver` is called (before or after pool creation), it attaches `pool.on('acquire', wrapClient)` (as well as `pool.on('connect', wrapClient)`) to all active pools so **warm already-connected idle clients** are wrapped on their very next checkout (O(1) Symbol check on already-wrapped clients), and notifies `onTelemetryConsumerChange` listeners.
- **Idempotency guards:** Marks wrapped pools with `Symbol.for('@open-mercato/shared.poolQueryObserver.wrappedPool')` and wrapped `pg.Client` instances with `Symbol.for('@open-mercato/shared.poolQueryObserver.wrappedClient')` so HMR, `'acquire'` + `'connect'`, or repeated calls never double-wrap or double-count.
- **Positional 1–3 arg fast paths (zero `...args`/`apply` on hot path):** `wrappedQuery(a0?: unknown, a1?: unknown, a2?: unknown)` dispatches `arguments.length === 1 | 2 | 3` via direct `originalQuery.call(this, ...)` and falls back to `originalQuery.apply(this, arguments)` only when `arguments.length > 3`.
- **SQL text extraction:** `readQueryText(a0)` extracts `typeof a0 === 'string' ? a0 : (a0 && typeof a0 === 'object' && typeof (a0 as { text?: unknown }).text === 'string' ? (a0 as { text: string }).text : '')`, capped at `POOL_QUERY_RAW_SQL_MAX_CHARS` (`65 536`) to prevent multi-MB bulk-insert string retention.
- **All 3 `pg` execution styles without mutating inputs or leaking rejections (all wrapped in sync-throw `try/catch`):**
  1. **Callback (`typeof a1 === 'function'` or `typeof a2 === 'function'`):** Wraps only the callback parameter with a single `settled` flag inside sync-throw `try { ... } catch (syncErr) { finish(false, syncErr); throw syncErr }`; never allocates a Promise.
  2. **`Submittable` (`a0 && typeof a0 === 'object' && 'submit' in a0`):** Passes `a0` untouched to `originalQuery.call(this, a0)` inside sync-throw `try/catch` (preserving RLS `'submit' in query` semantics); if `typeof (a0 as { on?: unknown }).on === 'function'`, attaches once-guarded `'end'`, `'error'`, and `'close'` listeners (removing all three on first settle so cursors/streams never leak or double-emit). Non-EventEmitter `Submittable` objects complete without throwing.
  3. **Promise:** Calls `originalQuery.call(...)` inside `try { ... } catch (syncErr) { finish(false, syncErr); throw syncErr }`. When the return value is thenable, returns `result.then(onFulfilled, onRejected)` where `onFulfilled` calls `finish(true)` and returns `value`, and `onRejected` calls `finish(false, err)` and **rethrows `err`** — zero extra `async` wrapper, zero `UnhandledPromiseRejection`.
- **Case-insensitive O(1) control-statement detector:** Skips leading ASCII whitespace and leading `-- ...\n` or `/* ... */` comments (bounded scan), then checks case-insensitively with trailing token-boundary verification (`whitespace`, `;`, `(`, or end-of-string) for `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `SET LOCAL`, and `SELECT SET_CONFIG('app.current_tenant_id'` (the only session setting Enterprise RLS issues: `select set_config('app.current_tenant_id', $1, false)`, `pool.ts:38`).
- **Context captured at call entry:** `wrappedQuery` reads `const apmCtx = getActiveApmRequestContext()` once, synchronously, before dispatching to `originalQuery`, and every settle path (`onFulfilled`/`onRejected`, the wrapped callback, `Submittable` `end`/`error`/`close` listeners, sync throw) records into that captured reference. pg invokes callbacks and `Submittable` events from the socket's async context and pg-pool's `pool.query` is callback-based, so an `AsyncLocalStorage` lookup at settle time would return the context that created the connection — possibly another request's. Only the Promise style keeps the caller's context in `.then`, and it uses the captured reference too for one code path.
- **Monotonic interval recording:** Inside `finish(...)`, if `!isControlStatement`, calls `recordApmContextInterval(apmCtx, 'db_sql', startedAtMs, endedAtMs)` (`performance.now()`; no-op when `apmCtx` is `null` or closed) before notifying the observer with `context: apmCtx` in `try/catch`.
- **Known v1 gaps (unobserved pools):** only the ORM primary and read-replica pools in `mikro.ts` are observed. SQL on secondary runtime pools — search pgvector (`packages/search/src/vector/drivers/pgvector/pool.ts`, configured as `'runtime'` in `drivers/pgvector/index.ts`), `vector-store-pgvector`, the Postgres event-transport publisher, the Enterprise KMS key store — does not appear in `db_sql`; its time shows up as `unattributedWallMs`. Attaching the observer to those pools is a follow-up once v1 overhead numbers are in.
- **Recursion immunity:** Dedicated APM storage pools are constructed outside `mikro.ts` and never call `attachPoolQueryObserver` or `instrumentDatabasePool`.

### 5. Monotonic `ApmRequestTraceContext` (`packages/shared/src/lib/apm/request-context.ts`)

Carried in a dedicated `AsyncLocalStorage<ApmRequestTraceContext>` stored on `globalThis[Symbol.for('@open-mercato/shared.apmRequestContextStorage')]` (one instance across duplicated Next.js server chunks). It is deliberately **not** stored in `requestScopeSlots`: `runInOwnedRequestScope` always allocates a fresh `RequestDisposals`, so a nested owned scope (opened per job by `createPerJobWorkerHandler` and `createSearchWorkerHandler`) would hide a slot-stored context. A separate `AsyncLocalStorage` instance is untouched by nested `requestScopeStorage.run(...)` calls.

**Module layout (one-way dependencies, no cycles):** `packages/shared/src/lib/apm/observer-state.ts` is an internal leaf module (not a documented public path) holding the pool-query-observer slot and `hasAnyApmObserver()` (= `hasTelemetryMetricObserver() || hasTelemetryHttpObserver() || <pool observer present>`); it imports only `telemetry/runtime.ts`. `request-context.ts` imports `observer-state.ts` and re-exports `hasAnyApmObserver`. `pool-query-observer.ts` imports `observer-state.ts` (re-exporting `registerPoolQueryObserver` / `hasPoolQueryObserver`) **and** `request-context.ts` (`getActiveApmRequestContext`, `recordApmContextInterval`, type `ApmRequestTraceContext`) — the dependency is one-way PQO → CTX, matching the architecture diagram. `request-context.ts` never imports `pool-query-observer.ts`; `pool-instrumentation.ts` likewise depends one-way on `request-context.ts`.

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
export type ApmRequestContextInput = {
  readonly source: ApmContextSource
  readonly route: string
  readonly method?: string
  readonly moduleId?: string
  readonly tenantId?: string | null
  readonly inboundTraceparent?: string | null
}
/**
 * Runs `fn` inside a new context when an APM observer is registered; otherwise calls
 * `fn(null)` directly with no allocation and no `AsyncLocalStorage.run`.
 */
export function runWithApmRequestContext<T>(
  input: ApmRequestContextInput,
  fn: (ctx: ApmRequestTraceContext | null) => T,
): T
/** Returns the active context, including a closed one (callers check `ctx.closed`). */
export function getActiveApmRequestContext(): ApmRequestTraceContext | null
/**
 * Ambient variant: records into the context active at the call site. Only for producers that
 * run in the caller's own continuation (the cache observer).
 */
export function recordApmRequestInterval(
  category: 'db_sql' | 'db_pool_wait' | 'cache',
  startMs: number,
  endMs: number,
): void
/**
 * Captured-context variant: records into a context obtained earlier with
 * `getActiveApmRequestContext()` at call entry. No-op for `null` or a closed context.
 * Used by `pool-query-observer.ts` (`db_sql`) and `pool-instrumentation.ts` (`db_pool_wait`),
 * whose settle callbacks can run in another async context.
 */
export function recordApmContextInterval(
  ctx: ApmRequestTraceContext | null,
  category: 'db_sql' | 'db_pool_wait' | 'cache',
  startMs: number,
  endMs: number,
): void
export function markApmRequestConflict(
  kind: 'optimistic_lock' | 'record_lock' | 'unique_violation' | 'foreign_key_violation',
): void
export function finalizeApmRequestContext(endedAtMs?: number): ApmRequestBreakdown | null
```

**Behavioral Rules:**
- **Zero-cost when off AND in OTLP-only mode:** `runWithApmRequestContext(...)` allocates a context and enters the `AsyncLocalStorage` ONLY when `hasAnyApmObserver()` is `true`; otherwise it calls `fn(null)` directly, so telemetry-off AND OTLP-only deployments pay zero context allocation, zero `AsyncLocalStorage.run`, and zero interval-union overhead.
- **Closed contexts are inert:** after `finalize()` sets `closed = true`, `recordInterval` and `markConflict` are no-ops. Work that outlives the response (fire-and-forget promises, streamed bodies) still sees the closed context through `AsyncLocalStorage` propagation; its pool observer events carry that closed context (`event.context.closed === true`), so observers report them as `background / unattributed`, never added to the finalized breakdown.
- **W3C `traceId` / `spanId` resolution** (each step falls through to the next when it yields no valid id):
  1. If `getTelemetryRuntime()` is active, read `captureTraceContext().traceparent` (the carrier is a `Record<string, string>` and is `{}` when no span is active) and parse valid `00-<32hex>-<16hex>-<2hex>`.
  2. Else if `TELEMETRY_TRUST_INBOUND_TRACE` is trusted — parsed exactly like `packages/telemetry/src/env.ts` `parseBool` (trimmed, case-insensitive `true`/`1` only; `@open-mercato/shared` cannot import the telemetry package, so a local equivalent is used, **not** `parseBooleanWithDefault`, which would also accept `yes`/`on`/`enabled` and let APM trust a header OTel rejects) — and `input.inboundTraceparent` is a valid non-zero W3C value, adopt the inbound `traceId` and generate a fresh 16-hex `spanId`. The dispatcher passes `inboundTraceparent: req.headers.get('traceparent')`; workers pass none.
  3. Otherwise generate a local random 32-hex `traceId` + 16-hex `spanId` via `node:crypto` `randomBytes(24)`.
- **Flat numeric interval union:**
  - Intervals are pushed into a single flat `number[]` (`[start0, end0, ...]`) up to `APM_MAX_TRACKED_INTERVALS` (`512` pairs).
  - Cumulative category totals (`dbSqlMs`, `dbPoolWaitMs`, `cacheMs`) and `sqlCount` **continue accumulating** even after 512 intervals; once 512 pairs are reached, additional pairs skip the array and set `intervalsTruncated = true`.
  - On `finalize(endedAtMs = performance.now())`: sets `closed = true`, clamps all pairs to `[startedAtMs, endedAtMs]`, sorts pairs by start offset, and merges overlapping intervals linearly → `attributedUnionMs <= wallMs`; `unattributedWallMs = Math.max(0, wallMs - attributedUnionMs)`.
- **HTTP dispatcher wiring (`apps/mercato/src/app/api/[...slug]/route.ts` + byte-identical `packages/create-app/template/src/app/api/[...slug]/route.ts`)** — builds on the single recording point delivered by #12700 (one `try/catch/finally` in `dispatchRequest` fed by the per-request telemetry context; route-label rules `<admission>` / `<unmatched>`, both 404 exits unrecorded, lifecycle events left at their exits):
  - Wraps the `dispatchRequest` body in `runWithApmRequestContext({ source: 'http', route: '<unmatched>', method, inboundTraceparent: req.headers.get('traceparent'), … })` (the dispatcher skips building the input when `hasAnyApmObserver()` is `false`, so OTLP-only and off modes do not read the header). The route is not known when the context opens, so it starts as the `<unmatched>` label and the mutable `ctx.route` is set from `routeContext.routePath` once the route matches (admission rejections keep `<admission>`, matching #12700's labels).
  - The per-request telemetry context is the existing `routeContext` (`AdmittedRouteTelemetryContext` in `route.ts`, already on `main` and extended by #12700). It gains `moduleId`, `tenantId` (bound once auth resolves), `skipApm` (from `methodMetadata.skipApmTracking`, known after route load), `errorClass` and `serverTimingEligible`. `auth` and `methodMetadata` are locals of `routeAdmittedRequest`, so `serverTimingEligible` is set there, once both are known, to the result of conditions 3–5 of the `Server-Timing` gate below; `dispatchRequest` reads only the flag.
  - In the single `finally`, finalizes `ctx` and replaces #12700's `getTelemetryRuntime()?.recordHttpDuration(...)` with `recordTelemetryHttpDuration(event, { skipApmObserver: telemetryContext.skipApm === true })` — still exactly one call, still inside the isolating `try/catch`, so every exit (including `CrudHttpError`, early `401/403/429/503`, and unhandled `5xx` throws) is covered without per-exit edits.
  - `MethodMetadata.skipApmTracking` MUST be added to the `extractMethodMetadata` allowlist normalizer (copied only when `typeof source.skipApmTracking === 'boolean'`); otherwise the flag is silently dropped.
  - **Codemod coupling:** `mercato telemetry init` treats the dispatcher as "already wired" only when it finds the substring `getTelemetryRuntime()?.recordHttpDuration` (`packages/cli/src/lib/telemetry-init.ts:531-537`). Update that detection to also accept `recordTelemetryHttpDuration(`, and update `DISPATCHER_SNIPPET` and `packages/telemetry/README.md`, otherwise running the codemod on a freshly scaffolded app would insert a second recording call (double counting).
  - Classifies `errorClass` on `5xx` using a closed allowlist (`Error`, `TypeError`, `RangeError`, `DatabaseError`, `TimeoutError`, `AbortError`, fallback `'Error'`) — never raw error messages.
  - **Hardened opt-in `Server-Timing` header:** Emitted ONLY when ALL SIX hold:
    1. `parseBooleanWithDefault(process.env.OM_APM_SERVER_TIMING, false) === true`,
    2. `ctx !== null` (an active APM observer opened a context with a valid `traceId`),
    3. `Boolean(auth?.sub)` (verified authenticated principal),
    4. `methodMetadata !== null && methodMetadata.requireAuth !== false`,
    5. Route path does NOT start with `/api/auth/`, `/api/sso/`, `/api/customer_accounts/login`, `/api/customer_accounts/password/`, or `/api/customer_accounts/magic-link/` (defense in depth: conditions 3 and 4 already exclude every `requireAuth: false` route, including `signup`, `email/verify`, `invitations/accept`, the `portal/*` routes and Enterprise `security/portal/mfa/*`; the prefix list additionally covers authenticated session routes such as `/api/auth/logout` and `/api/auth/session/refresh`),
    6. `finalResponse.status < 400`.
    Attaches `Server-Timing: total;dur=<ms>, trace;desc="<traceId>"` using the immutable-header-safe clone pattern (`try { headers.set } catch { new NextResponse(...) }`). Because a `finally` block cannot change the response already being returned, the header is added on the success path of `dispatchRequest` (`return decorateServerTiming(response)`) before the response leaves it. `decorateServerTiming` checks conditions 1, 2 and 6 itself and conditions 3–5 through `routeContext.serverTimingEligible === true`.
- **Queue worker wiring (`packages/queue/src/worker/runner.ts`):** Wraps the job handler passed to `withWorkerGate(...)` (both the external-provider and the local-strategy paths) as `(job, ctx) => runWithApmRequestContext({ source: 'job', route: queueName, tenantId: readJobTenant(job.metadata) ?? null }, (apmCtx) => …handler(job, ctx)… )`, importing `readJobTenant` from `@open-mercato/queue-provider-kit/attribution`, and finalizes the context in `finally`. No `runInOwnedRequestScope` is opened here: the per-job owned scope opened later by `createPerJobWorkerHandler` / `createSearchWorkerHandler` does not hide the `AsyncLocalStorage` context, so worker SQL is attributed to `source: 'job'` and the job's `tenantId` (no separate job-completion observer is needed because queue duration/wait/retry metrics already flow through `recordJobExecution`).
- **Known v1 gap (job entry points outside `runner.ts`):** three paths call a handler without going through `runner.ts` and open no `source: 'job'` context. All three are used only by the local or development queue strategy or the CLI; production `async` workers go through `runner.ts`.
  - Local webhook workers in `packages/webhooks/src/modules/webhooks/lib/queue.ts` (`queue.process` when the strategy is not `async`). The worker starts lazily inside the request that first enqueues a delivery. The local strategy's `process()` runs its first batch before returning (`await pollAndProcess(true)`), so that first batch's SQL is counted in the still-open context of the request that started the worker. Later polls inherit the request's context after it is closed, so their SQL is reported as `background / unattributed`.
  - The workflows CLI one-shot activity processing (`packages/core/src/modules/workflows/cli.ts`).
  - The local scheduler's `setInterval` loop (`packages/scheduler/src/modules/scheduler/services/localSchedulerService.ts`), which runs command targets directly.

  Wiring them is a follow-up.

### New Public Subpath Exports (`packages/shared/package.json`)

Explicitly verify and expose (covered by `./*` or explicit `exports` entries in `packages/shared/package.json`):
- `@open-mercato/shared/lib/telemetry/runtime` *(existing — additive exports)*
- `@open-mercato/shared/lib/telemetry/sanitize-sql` *(new)*
- `@open-mercato/shared/lib/db/pool-query-observer` *(new)*
- `@open-mercato/shared/lib/apm/request-context` *(new)*

`@open-mercato/shared/lib/apm/observer-state` is an internal implementation module and is NOT documented as a public path.

### Commands & Events

N/A — this spec adds zero domain entities, zero database tables, zero user-facing mutations, and zero domain events. All observer registrations return idempotent disposers (`() => void`) for teardown and test isolation.

---

## Data Models

Zero database tables or ORM entities. All structures (`TelemetryHttpEvent`, `ApmRequestBreakdown`, `PoolQueryCompletionEvent`, `ApmRequestTraceContext`) are pure in-memory TypeScript types in `@open-mercato/shared`.

---

## API Contracts

Zero new HTTP endpoints. Additive changes to the shared API dispatcher (`apps/mercato/src/app/api/[...slug]/route.ts` + template mirror):
- Additive `MethodMetadata.skipApmTracking?: boolean` (suppresses APM HTTP observer on self-diagnostic routes while keeping OTLP HTTP duration intact), added to the `extractMethodMetadata` allowlist normalizer.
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
| `TELEMETRY_TRUST_INBOUND_TRACE` | `false` (existing) | Web | Governs whether `ApmRequestTraceContext` adopts inbound W3C `traceparent`; only `true`/`1` (case-insensitive) count as trusted, exactly as in `packages/telemetry/src/env.ts` |

Document `OM_APM_SERVER_TIMING` in `apps/mercato/.env.example` and mirror into `packages/create-app/template/.env.example`.

---

## Migration & Backward Compatibility

- **Database migrations:** None.
- **Backward compatibility (`BACKWARD_COMPATIBILITY.md`):**
  - `@open-mercato/telemetry/provider/sanitize-sql` (§4 Import Paths, public via `./*/*`): moved to `@open-mercato/shared/lib/telemetry/sanitize-sql`; the old path stays as a `@deprecated` re-export with `earliest-removal=0.13.0` (Deprecation Protocol steps 1–3).
  - `TelemetryRuntime` (`@open-mercato/shared/lib/telemetry/runtime.ts`): all existing required/optional methods and signatures unchanged; all new observer and intent hooks are strictly additive.
  - `apps/mercato/src/app/api/[...slug]/route.ts` ↔ `packages/create-app/template/src/app/api/[...slug]/route.ts`: kept byte-identical (`template-api-dispatcher-require-roles.test.ts`).
  - `mercato telemetry init` (§13 CLI Commands): behaviour unchanged for apps it can patch; its "already wired" detection is widened to recognize `recordTelemetryHttpDuration(` so it never double-inserts.
  - Documentation (Deprecation Protocol steps 4–5): ship `upgrade-notes/unreleased/2026-12-15-apm-ingestion-seams.md` (sanitizer move + deprecation, new opt-in `OM_APM_SERVER_TIMING`) and a permanent record `upgrade-notes/compatibility-records/2026-12-15-apm-ingestion-seams.md`. Document the new public paths (`@open-mercato/shared/lib/telemetry/sanitize-sql`, `@open-mercato/shared/lib/db/pool-query-observer`, `@open-mercato/shared/lib/apm/request-context`) in the `packages/shared/AGENTS.md` Library Directory table, which is what makes them STABLE under §4. Do **not** append entries to `BACKWARD_COMPATIBILITY.md` (its CI byte budget is 48,000 bytes and it is already at ~47,200; dated records belong in `compatibility-records/`).

---

## Implementation Plan

### Phase 0 (prerequisite, separate issue): #12700
Consolidate the dispatcher's 12 `recordHttpDuration` call sites into one recording point in `dispatchRequest` (pure refactor, OTel only). Phase 2 step 5 depends on it.

### Phase 1: Metric/HTTP Observer Seams, Intent, Emitter Parity & Shared SQL Sanitizer
1. Move `sanitize-sql.ts` to `packages/shared/src/lib/telemetry/sanitize-sql.ts`, turn `packages/telemetry/src/provider/sanitize-sql.ts` into a `@deprecated` re-export (`earliest-removal=0.13.0`), switch `otlp-provider.ts` to the new path, and verify existing telemetry sanitizer tests pass (plus `scripts/check-deprecations.mts`).
2. Add `registerTelemetryMetricObserver`, `hasTelemetryMetricConsumer`, `registerTelemetryHttpObserver`, `hasTelemetryHttpObserver`, `onTelemetryConsumerChange`, `declareTelemetryConsumer`, `hasDeclaredTelemetryConsumer`, `resetTelemetryObserversForTests`, and `recordTelemetryHttpDuration` to `packages/shared/src/lib/telemetry/runtime.ts` with `recordHistogram` fallback for partial runtimes, isolated observer `try/catch` (preserving active-runtime error propagation), the cached `consumerActive` flag, overwrite warnings, and test reset helpers.
3. Update all 7 emitters (`command-bus.ts`, `enricher-runner.ts`, `encryption/metrics.ts`, `core/bootstrap.ts`, `queue-provider-kit/src/metrics.ts`, `db/pool-instrumentation.ts`, `crud/conflict-metrics.ts`) for APM-only + dual-mode parity; `pool-instrumentation.ts` installs its `connect` wrapper only at pool creation when runtime, `TELEMETRY_BACKEND` or a declared consumer exists, never retroactively.
4. Add unit tests verifying zero-consumer no-op, APM-only reception of every built-in `om.*` metric (all 24, including the collector-backed `om.db.pool.*` gauges, `om.cache.fallback_active`, `om.encryption.dek_cache` counts, `om.db.replica.*` and `om.audit_logs.*` gauges when the test plays the consumer and calls `collectTelemetryMetrics()`), `recordDekCacheMetric` buffering DEK counts with only a metric observer registered (no OTel runtime), the pull-ownership rule (the consumer tick is skipped while an OTel runtime is registered; DEK counts are drained once, never split or doubled), dual OTLP+APM zero double-counting, throwing-observer isolation, and the intent matrix: no declaration → no `connect` wrapper (identity of `pool.connect` unchanged); declaration before pool creation → wrapper installed before `configureDatabasePool` (below a mock RLS adapter) and a late-registered observer receives `om.db.pool.wait_time` without any re-wrap; consumer without declaration → one warning per pool and no wrapper; repeated declarations silent.

### Phase 2: Low-Allocation `attachPoolQueryObserver`, `ApmRequestTraceContext` & Dispatcher/Worker Wiring
1. Implement the internal leaf `packages/shared/src/lib/apm/observer-state.ts` and `packages/shared/src/lib/apm/request-context.ts` (dedicated `AsyncLocalStorage` on `globalThis`, `runWithApmRequestContext`, monotonic `performance.now()` intervals, 512-pair cap with `intervalsTruncated`, clamped interval union, inert closed contexts, lock-conflict marker, W3C `traceId`/`spanId` with the `true`/`1`-only `TELEMETRY_TRUST_INBOUND_TRACE` guard matching `packages/telemetry/src/env.ts`, step fall-through when `captureTraceContext()` has no `traceparent`, and `recordApmContextInterval` for captured contexts).
2. Implement `packages/shared/src/lib/db/pool-query-observer.ts` (global pool registry + retroactive attach, Symbol idempotency guards, positional 1–3 arg fast paths, `Promise`/sync-throw/`callback`/`Submittable` once-guarded handling, case-insensitive comment-skipping control-statement detection, 65,536-char raw SQL cap).
3. Wire `attachPoolQueryObserver` into `packages/shared/src/lib/db/mikro.ts` for primary pool (before `configureDatabasePool`) and read-replica pools (before `replicaRegistry.register`).
4. Wire the job context in `packages/queue/src/worker/runner.ts` via `runWithApmRequestContext` around the handler (external-provider and local-strategy paths); test that SQL issued inside a real `createPerJobWorkerHandler` job (which opens its own `runInOwnedRequestScope`) is attributed to `source: 'job'` and the job tenant.
5. On top of #12700's single recording point: wrap `dispatchRequest` in `runWithApmRequestContext`, replace the single call with `recordTelemetryHttpDuration` (`skipApmObserver`), add `skipApmTracking` to the `extractMethodMetadata` allowlist, closed `errorClass`, and 6-condition guarded `Server-Timing` on the success path; mirror byte-identically into the template; widen the `telemetry init` codemod's "already wired" detection and update `DISPATCHER_SNIPPET` + `packages/telemetry/README.md`.
6. Add the unit and Jest-level integration tests listed under [Integration Test Coverage](#integration-test-coverage): real `mikro.ts` pool attachment (including RLS frozen-facade & `Submittable` compatibility, RLS `set_config` classified as control statement), context attribution in the callback and `Submittable` styles (two concurrent contexts sharing one pooled connection: each interval lands in the context that issued the query, never the one that opened the connection), real `route.ts` dispatch (`Server-Timing` 6-condition security checks, `skipApmTracking` vs OTLP, immutable headers, post-`Response` unattributed SQL), `telemetry-init.test.ts` no-op on the updated template, and a microbenchmark confirming `attachPoolQueryObserver` overhead `< 1.5 µs`/query.
7. Documentation: `packages/shared/AGENTS.md` Library Directory rows for the three new public paths, `upgrade-notes/unreleased/` fragment, `upgrade-notes/compatibility-records/` record, `.env.example` mirrors.

### Integration Test Coverage

No API or UI path changes behavior unless an observer is registered in-process (and, for `Server-Timing`, `OM_APM_SERVER_TIMING=true`). OSS ships no consumer, so a Playwright run against a started app cannot register one; Playwright coverage is therefore N/A and the existing suite doubles as the regression check for the off path. Integration coverage runs at Jest level against the real modules, with a mock observer registered in the test process:

| Path / surface | Harness | Asserts |
|---|---|---|
| `/api/[...slug]` (all methods, via the exported `GET`/`POST`/`PUT`/`PATCH`/`DELETE` handlers) | `apps/mercato/src/__tests__/api-telemetry.test.ts` (introduced by #12701), extended | one `recordTelemetryHttpDuration` per request on every exit (success, `CrudHttpError`, `401/403/429/503`, thrown `5xx`, admission rejection); 404s unrecorded; `skipApmTracking` suppresses only the APM observer; `breakdown` present; post-`Response` SQL arrives with a closed `event.context`; the six `Server-Timing` conditions one by one, including immutable headers; zero `AsyncLocalStorage.run` and no header read with no observer |
| `packages/create-app/template/src/app/api/[...slug]/route.ts` | `template-api-dispatcher-require-roles.test.ts` (byte identity) + `packages/cli/src/lib/__tests__/telemetry-init.test.ts` | template stays byte-identical; the codemod is a no-op on the updated template |
| Queue workers (`packages/queue/src/worker/runner.ts`, external-provider and local-strategy paths) | Jest with the local strategy and a real `createPerJobWorkerHandler` | job SQL attributed to `source: 'job'` and the job tenant through the nested owned scope |
| Primary and replica pools (`packages/shared/src/lib/db/mikro.ts`, `replica-driver.ts`) | Jest with a real `pg-pool` over a fake client and a mock RLS boundary | attach order below RLS, warm-client retroactive wrap, recycle pruning, callback/`Submittable`/Promise attribution with concurrent contexts, control-statement classification |
| Metric fan-out and collectors (`telemetry/runtime.ts` + the 7 emitters) | Jest | APM-only, OTLP-only and dual modes; the consumer-driven `collectTelemetryMetrics()` rule |

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/shared/src/lib/telemetry/sanitize-sql.ts` | Create | Canonical zero-dep linear SQL sanitizer |
| `packages/telemetry/src/provider/sanitize-sql.ts` | Modify | `@deprecated` re-export bridge (`earliest-removal=0.13.0`) |
| `packages/telemetry/src/provider/otlp-provider.ts` | Modify | Import the sanitizer from the new shared path |
| `packages/shared/src/lib/telemetry/runtime.ts` | Modify | Single-slot metric & HTTP observers, `hasTelemetryMetricConsumer()`, `declareTelemetryConsumer()` intent, JSDoc for the consumer-owned `collectTelemetryMetrics()` pull in APM-only mode |
| `packages/shared/src/lib/commands/command-bus.ts` | Modify | Gate on `hasTelemetryMetricConsumer()`, emit via `recordTelemetryMetric` |
| `packages/shared/src/lib/crud/enricher-runner.ts` | Modify | Emit `om.enricher.duration` via `recordTelemetryMetric` |
| `packages/shared/src/lib/crud/conflict-metrics.ts` | Modify | Call `markApmRequestConflict(kind)` for all 4 conflict kinds |
| `packages/shared/src/lib/encryption/metrics.ts` | Modify | Gate `isEncryptionMetricsActive()` and `recordDekCacheMetric` on `hasTelemetryMetricConsumer()` + boolean `collectorRegistered` |
| `packages/core/src/bootstrap.ts` | Modify | Gate `CacheOperationObserver.isEnabled()` + push monotonic cache interval |
| `packages/queue-provider-kit/src/metrics.ts` | Modify | Single upfront `hasTelemetryMetricConsumer()` check; remove early exits |
| `packages/shared/src/lib/db/pool-instrumentation.ts` | Modify | Install `connect` wrapper at pool creation when runtime/env/declared intent; never retroactively; record `db_pool_wait` into the context captured at `connect` entry |
| `packages/shared/src/lib/db/pool-query-observer.ts` | Create | Low-allocation below-RLS `pg.Pool` query observer; context captured at call entry |
| `packages/shared/src/lib/db/mikro.ts` | Modify | Attach query observer on primary & read-replica pools before RLS |
| `packages/shared/src/lib/apm/observer-state.ts` | Create | Internal leaf: pool-observer slot + `hasAnyApmObserver()` (keeps dependencies one-way) |
| `packages/shared/src/lib/apm/request-context.ts` | Create | `ApmRequestTraceContext` in a dedicated `AsyncLocalStorage`, `runWithApmRequestContext`, ambient and captured-context interval recorders |
| `packages/queue/src/worker/runner.ts` | Modify | Run each job handler in `runWithApmRequestContext` (`source: 'job'`) |
| `apps/mercato/src/app/api/[...slug]/route.ts` | Modify | On #12700's single point: `runWithApmRequestContext` (with inbound `traceparent`), `recordTelemetryHttpDuration`, `skipApmTracking` allowlist, hardened `Server-Timing` |
| `apps/mercato/src/__tests__/api-telemetry.test.ts` | Modify | Dispatcher APM coverage (see Integration Test Coverage) |
| `packages/create-app/template/src/app/api/[...slug]/route.ts` | Modify | Byte-identical template mirror |
| `packages/cli/src/lib/telemetry-init.ts` + `packages/cli/src/lib/__tests__/telemetry-init.test.ts` | Modify | Recognize `recordTelemetryHttpDuration(` as "already wired"; update `DISPATCHER_SNIPPET` |
| `packages/telemetry/README.md` | Modify | Dispatcher wiring example |
| `apps/mercato/.env.example` & `packages/create-app/template/.env.example` | Modify | Document `OM_APM_SERVER_TIMING` |
| `packages/shared/AGENTS.md` | Modify | Library Directory rows for the three new public paths, `declareTelemetryConsumer`, and the APM-only collector-pull obligation |
| `upgrade-notes/unreleased/2026-12-15-apm-ingestion-seams.md` | Create | Sanitizer move + deprecation, `OM_APM_SERVER_TIMING` |
| `upgrade-notes/compatibility-records/2026-12-15-apm-ingestion-seams.md` | Create | Permanent compatibility record (no edit to `BACKWARD_COMPATIBILITY.md`) |

---

## Risks & Impact Review

### Data Integrity Failures
- Zero database writes. In-memory request context lives in the dedicated APM `AsyncLocalStorage` store and is unreachable once the `runWithApmRequestContext` callback settles (closed contexts are inert). Query arguments passed to `pg` are never mutated; sync throws and Promise rejections propagate identically to the caller.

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
- **Mitigation**: Attach `attachPoolQueryObserver` before `configureDatabasePool` (including before `replicaRegistry.register` on read replicas) via `pool.on('connect')` and `pool.on('acquire')`; the retroactive path wraps only the physical client's `query`, which RLS binds per lease after `acquire`. The `connect` wrapper is installed at pool creation only (intent-gated), never after RLS replaced `pool.connect`, so RLS's identity-checked restore keeps working. Never mutate `pg` query inputs; verify with unit + mock-RLS integration tests.
- **Residual risk**: Low.

#### APM Consumer Registered Without a Declared Intent
- **Scenario**: A consumer registers a metric observer but its module never called `declareTelemetryConsumer`, and no OTel runtime or `TELEMETRY_BACKEND` exists; pools were created without the `connect` wrapper, so `om.db.pool.wait_time` and `db_pool_wait` intervals are missing.
- **Severity**: Low
- **Affected area**: `packages/shared/src/lib/db/pool-instrumentation.ts`
- **Mitigation**: `onTelemetryConsumerChange` emits one warning per pool naming the missing declaration; all other metrics still flow. Unit test covers the warning and the absence of a retroactive wrap.
- **Residual risk**: Low — degraded data, never incorrect data.

#### Detached Async Work Inheriting a Closed Context
- **Scenario**: Fire-and-forget work started inside a request (`void promise`, timers) runs after the response and records SQL into the request's context.
- **Severity**: Medium
- **Affected area**: `packages/shared/src/lib/apm/request-context.ts`
- **Mitigation**: `finalizeApmRequestContext` marks the context closed; recorders on a closed context are no-ops and the SQL is reported as unattributed. Covered by the post-`Response` SQL test.
- **Residual risk**: Low.

#### Codemod Double-Wiring After the Dispatcher Change
- **Scenario**: `mercato telemetry init` no longer finds `getTelemetryRuntime()?.recordHttpDuration` in an updated app and inserts a second recording call, double-counting `http.server.request.duration`.
- **Severity**: Medium
- **Affected area**: `packages/cli/src/lib/telemetry-init.ts`
- **Mitigation**: Widen the "already wired" detection to `recordTelemetryHttpDuration(` in the same change and add a `telemetry-init.test.ts` case that runs the codemod on the updated template and asserts a no-op.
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
- **Mitigation**: Hard 6-condition gate requiring explicit `OM_APM_SERVER_TIMING=true`, active `ctx !== null`, `Boolean(auth?.sub)`, explicit authenticated metadata, exclusion of `/api/auth/*`, `/api/sso/*`, and `/api/customer_accounts/{login,password/,magic-link/}*`, and `status < 400`.
- **Residual risk**: Low — covered by route integration tests.

#### SQL Time Attributed to the Wrong Request
- **Scenario**: A query issued in the callback or `Submittable` style (or through pg-pool's callback-based `pool.query`) settles in the socket's async context; an `AsyncLocalStorage` lookup at settle time returns the context that opened the connection, so request A's SQL time lands in request B's breakdown.
- **Severity**: Medium
- **Affected area**: `packages/shared/src/lib/db/pool-query-observer.ts`, `packages/shared/src/lib/db/pool-instrumentation.ts`
- **Mitigation**: Capture `getActiveApmRequestContext()` once at call entry and record through `recordApmContextInterval(ctx, …)`; the event carries the captured `context`. Covered by the concurrent-context callback/`Submittable` test.
- **Residual risk**: Low.

#### Collector-Backed Metrics Missing in APM-Only Mode
- **Scenario**: With no OTel runtime, nobody calls `collectTelemetryMetrics()`, so pool, cache-fallback, DEK-cache, replica and audit-log gauges never reach the observer; or two pullers split the drained DEK counts.
- **Severity**: High
- **Affected area**: `packages/shared/src/lib/telemetry/runtime.ts` and every collector owner
- **Mitigation**: The APM consumer pulls on its own timer only while no OTel runtime is registered (one puller at a time); documented on `registerTelemetryMetricObserver` and in `packages/shared/AGENTS.md`; covered by the APM-only and pull-ownership tests.
- **Residual risk**: Low — a consumer that ignores the obligation loses only collector-backed metrics.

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
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching contract surfaces | Compliant | `@deprecated` re-export bridge (`earliest-removal=0.13.0`) per §4 Deprecation Protocol, `upgrade-notes/unreleased/` fragment and `compatibility-records/` record; strictly additive exports on `telemetry/runtime.ts`; `telemetry init` detection widened so the codemod contract keeps working |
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
| Risks cover all runtime hooks | Pass | RLS collision, Promise/Submittable safety, async-context misattribution, collector pull ownership, `Server-Timing` side-channel, clock mismatch, and hot-path allocations covered |
| Commands defined for all mutations | Pass | No persistent state mutations in this spec; all registrations provide disposers |
| Cache strategy covers all read APIs | Pass | No read APIs in this spec |

### Non-Compliant Items
None.

### Verdict
- **Fully compliant after the third audit revision**: second-audit findings F1–F6, the import-direction inconsistency and the third-audit encryption gate finding are addressed; implementation starts after #12700 (PR #12701) lands.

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
- Revision — 2026-12-15 (pre-implementation audit decisions):
  - `ApmRequestTraceContext` moves from `requestScopeSlots` to a dedicated `AsyncLocalStorage` (`runWithApmRequestContext`), so SQL inside nested owned request scopes (worker jobs, search workers) stays attributed; closed contexts are inert.
  - Pool-wait `connect` wrapper: installed at pool creation below RLS only when an OTel runtime, `TELEMETRY_BACKEND` or a declared consumer (`declareTelemetryConsumer` from `generators.ts` `bootstrapRegistration`) exists; never retroactive; undeclared consumers get one warning.
  - Sanitizer bridge becomes `@deprecated` (`earliest-removal=0.13.0`) instead of permanent; documentation moves from `BACKWARD_COMPATIBILITY.md` to `upgrade-notes/compatibility-records/` and the `packages/shared/AGENTS.md` Library Directory.
  - Dispatcher wiring builds on #12700 (single HTTP duration recording point, separate refactor PR); `skipApmTracking` joins the `extractMethodMetadata` allowlist; `Server-Timing` applies on the success path; the `telemetry init` codemod detection is widened in the same change.
  - New internal leaf `apm/observer-state.ts` removes the `request-context` ↔ `pool-query-observer` import cycle.
- Revision — 2026-12-15 (second pre-implementation audit, head `c7c7367`):
  - Collector pull ownership: in APM-only mode the APM consumer calls `collectTelemetryMetrics()` on its own timer and skips the tick while an OTel runtime is registered; collector-backed gauges and DEK counts now reach the observer without a second puller.
  - Pool producers capture the APM context once at call entry and record through the new `recordApmContextInterval(ctx, …)`; `PoolQueryCompletionEvent` carries `context`; `recordApmRequestSqlInterval` is dropped (its only caller now uses the captured variant).
  - Module layout corrected to the real one-way dependency `pool-query-observer.ts` → `request-context.ts` (and `pool-instrumentation.ts` → `request-context.ts`); the diagram gains `POOL --> CTX`.
  - Metric inventory extended to all 24 built-in `om.*` metrics (replica, audit-log and MCP emitters).
  - `TELEMETRY_TRUST_INBOUND_TRACE` parsed as `true`/`1` only, matching `@open-mercato/telemetry`; W3C steps fall through when no `traceparent` is available; the dispatcher passes `req.headers.get('traceparent')`.
  - New Integration Test Coverage section (Jest-level dispatcher, worker, pool and fan-out coverage; Playwright N/A with rationale).
  - Unobserved secondary pools listed as a v1 known gap; `Server-Timing` prefix list drops the non-existent `/api/customer_accounts/reset`; control-statement detector drops `app.current_organization_id`, which RLS never sets; section renamed to "Migration & Backward Compatibility"; companion-spec links annotated.
- Revision — 2026-12-15 (third pre-implementation audit, head `7598c62`):
  - Encryption emitter (§2 row 3): `recordDekCacheMetric` drops its own `runtime.recordMetric` early return and uses `isEncryptionMetricsActive()`, so DEK cache counts are buffered in APM-only mode; unit test added to Phase 1 step 4.
  - Job entry points outside `runner.ts` (local webhook workers, workflows CLI one-shot processing, local scheduler) listed as a v1 known gap; the Design Decisions row no longer claims the dedicated `AsyncLocalStorage` covers every entry point.
  - Dispatcher: `routeContext` (`AdmittedRouteTelemetryContext`, already on `main`) gains `serverTimingEligible`, set in `routeAdmittedRequest` where `auth` and `methodMetadata` are known; the HTTP context opens with route label `<unmatched>` and takes `routeContext.routePath` once the route matches.
  - Collector pull ownership states its assumption: a registered OTel runtime always has a running sampler, because `initTelemetry` starts it right after `registerTelemetryRuntime`.
