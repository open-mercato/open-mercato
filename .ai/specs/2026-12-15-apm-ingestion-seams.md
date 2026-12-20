# OSS Telemetry, HTTP & Queue Job Observer Seams

Source brief: `.ai/analysis/enterprise-apm-brief.md` (branch `docs/enterprise-apm-research-report`, commit `a3558bbbbf3`) · Open Source Edition  
Supporting measurements: `.ai/analysis/enterprise-apm-research-report.md` (v12.5)  
Downstream Enterprise spec: [`.ai/specs/enterprise/2026-12-20-enterprise-apm.md`](enterprise/2026-12-20-enterprise-apm.md) (Draft PR `#13410`)

## TLDR

**Key Points:**
- Add zero-dependency MIT OSS observer seams in `@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/queue-provider-kit`, `@open-mercato/queue`, `@open-mercato/queue-provider-bullmq`, and `@open-mercato/queue-provider-local` so a lightweight in-process APM consumer (Variant D — without loading `@opentelemetry/sdk-node`) receives built-in `om.*` metrics, HTTP request completions, and queue job executions even when `TELEMETRY_BACKEND=off`.
- Keep all changes strictly additive, zero-overhead when unregistered, and completely decoupled from `@open-mercato/enterprise`, `@opentelemetry/*`, SQL query wrapping, and `AsyncLocalStorage` request-breakdown contexts.

**Scope:**
- Single-slot metric observer (`registerTelemetryMetricObserver`), HTTP completion observer (`registerTelemetryHttpObserver`), queue job observer (`registerTelemetryJobObserver`), unified `hasTelemetryMetricConsumer()`, generic worker observer starter (`registerWorkerTelemetryStarter` / `startWorkerTelemetryObservers`), and tracing-suppression bridge (`withTelemetryTracingSuppressed`) in `@open-mercato/shared/lib/telemetry/runtime.ts` (keeping `withTelemetrySpan` single-consumer).
- Emitter gating parity across all 5 runtime-gated built-in `om.*` emitters (`command-bus`, `enricher-runner`, `encryption`, `cache`, `queue-provider-kit`) so APM-only deployments receive built-in metrics with zero double-counting when OTLP runs in parallel; in APM-only mode the observer owner drives the existing pull-based metric collectors (`collectTelemetryMetrics()`).
- Single-point HTTP observer dispatch in `packages/core/src/api/dispatcher.ts` (building on #12701; automatically inherited by both `apps/mercato` and `packages/create-app/template`), including `MethodMetadata.skipApmTracking` and observability-only `tenantId` (never sent to OTel metric labels).
- Lightweight job-completion forwarding in `packages/queue-provider-kit/src/metrics.ts` and its 3 callers (`queue-provider-bullmq`, `queue-provider-local`, `queue/src/driver-runtime.ts`) passing the existing observability-only `metadata._tenant` (#12314) exclusively to the registered job observer (never to OTel metric labels), plus a single `await startWorkerTelemetryObservers()` call in `packages/queue/src/worker/runner.ts` placed unconditionally after the `initTelemetry()` guard block (outside the `if` so APM-only workers start observers too).
- Optional `withTracingSuppressed` method on `TelemetryProvider` (`packages/telemetry/src/types.ts`), forwarded by `createRuntime(provider)` (`packages/telemetry/src/init.ts`), and implemented in `packages/telemetry/src/provider/otlp-provider.ts` (using its existing `@opentelemetry/core` dependency) so external-DB APM writes in dual `OTel + APM` mode never emit self-tracing OTel DB spans without importing `@opentelemetry/*` outside `packages/telemetry/src/provider/otlp-provider.ts`.

**Out of Scope (deferred / not needed for lightweight APM):**
- Per-query SQL observation (`attachPoolQueryObserver`), SQL sanitizer relocation (`sanitizeSqlStatement`), per-request interval-union breakdown (`ApmRequestTraceContext`), `pool.connect` wait-time intent (`declareTelemetryConsumer` / `om.db.pool.wait_time` in APM-only mode), `Server-Timing`, and pluggable storage driver contracts.

**Concerns:**
- **Hot-path overhead budget:** When unregistered, every seam MUST short-circuit on a single global property read with negligible cost (verified by Phase 0 `V4-off`). When registered, observers run synchronously in isolated `try/catch` blocks with no regexes or per-point array allocations.
- **Zero Enterprise/OTel coupling:** No file in this spec may import `@open-mercato/enterprise`, no file outside `packages/telemetry/src/provider/otlp-provider.ts` may import `@opentelemetry/*` (sanctioned by `packages/telemetry/AGENTS.md`), and no OSS helper may hardcode `OM_ENABLE_ENTERPRISE_MODULES*` environment variables.

---

## Overview

Open Mercato already instruments core subsystems via `@open-mercato/shared/lib/telemetry/runtime.ts` (27 built-in `om.*` metrics across commands, enrichers, encryption, cache including `om.cache.sealing_issues`, queues, DB pools, read-replicas, read-routing, CRUD conflicts, audit logs, retention `om.retention.rows_pruned` / `om.retention.duration`, and MCP). Pull-based gauges and coalesced counters (`om.db.pool.connections`, `om.db.pool.pending_requests`, `om.db.pool.max`, `om.db.replica.healthy`, `om.db.replica.lag_ms`, `om.cache.fallback_active`, `om.encryption.dek_cache`, `om.audit_logs.pending_writes`, `om.audit_logs.oldest_pending_age`) are produced by collectors registered via `registerTelemetryMetricCollector`, which run when `collectTelemetryMetrics()` is invoked.

Today, a lightweight in-process APM consumer cannot observe these signals without loading `@opentelemetry/sdk-node` because:

1. `TelemetryRuntime` holds only one `active` provider slot, and 5 emitters check `getTelemetryRuntime()` directly or exit early before recording all metrics when `TELEMETRY_BACKEND=off`.
2. `packages/core/src/api/dispatcher.ts` sends completed HTTP durations only to `getTelemetryRuntime()?.recordHttpDuration(...)`, with no observer hook carrying `moduleId` or observability-only `tenantId`.
3. `recordJobExecution(...)` in `packages/queue-provider-kit/src/metrics.ts` emits only low-cardinality queue metrics (`queue.name`, `outcome`) and has no observer seam to forward `metadata._tenant` (#12314) for per-tenant job health without leaking tenant IDs into OTel metric labels.

> **Market Reference**: Studied **OpenTelemetry JS SDK**, **Node.js `diagnostics_channel`**, and **Laravel Pulse** (`Recorders`).
> - **Adopted:** OTel Semantic Convention metric/attribute names; synchronous low-overhead single-slot observer callbacks decoupling emission from downstream aggregation and storage.
> - **Rejected:** Routing internal APM ingestion through `@opentelemetry/sdk-node` `MetricReader`/`SpanProcessor` (pulls in 19 optional `@opentelemetry/*` packages, adds startup/memory overhead, and OTel JS `View`s apply provider-wide so tenant labels cannot be stripped selectively before OTLP export); adding `pg.Pool` query hooks or `AsyncLocalStorage` request breakdown contexts before there is a consumer requirement.

---

## Problem Statement

1. **Existing `om.*` emitters go silent in APM-only mode:** When `TELEMETRY_BACKEND=off`, `command-bus.ts`, `enricher-runner.ts`, `encryption/metrics.ts`, `core/bootstrap.ts`, and `queue-provider-kit/src/metrics.ts` drop metrics before an in-process observer can receive them.
2. **HTTP completions cannot feed an APM observer without OTel:** `packages/core/src/api/dispatcher.ts` invokes `getTelemetryRuntime()?.recordHttpDuration(...)` directly, omitting `moduleId`, `tenantId`, and per-route `skipApmTracking` suppression.
3. **Queue job tenant attribution has no APM delivery path:** `packages/queue-provider-kit/src/attribution.ts` already resolves `metadata._tenant` (#12314), but `recordJobExecution` runs in `finally` outside `runWithJobTenant(...)` and cannot attach tenant IDs to OTel metrics.

---

## Proposed Solution

Deliver four small, zero-dependency OSS seams with full unit and Jest-level integration coverage:

1. **Single-observer metric, HTTP, job & lifecycle seams (`packages/shared/src/lib/telemetry/runtime.ts`):** Add `registerTelemetryMetricObserver`, `hasTelemetryMetricObserver`, `hasTelemetryMetricConsumer`, `registerTelemetryHttpObserver`, `hasTelemetryHttpObserver`, `recordTelemetryHttpDuration`, `registerTelemetryJobObserver`, `hasTelemetryJobObserver`, `recordTelemetryJobExecution`, `registerWorkerTelemetryStarter`, `startWorkerTelemetryObservers`, `withTelemetryTracingSuppressed` (optional `TelemetryRuntime.withTracingSuppressed`), and `resetTelemetryObserversForTests` on the existing `globalThis` telemetry store while keeping `withTelemetrySpan` single-consumer.
2. **Emitter gating parity (5 files):** Switch runtime-gated emitters to `hasTelemetryMetricConsumer()` and `recordTelemetryMetric()`, feeding OTel (when enabled) and an APM observer (when registered) independently with zero double-counting.
3. **Single-point HTTP dispatcher hook (`packages/core/src/api/dispatcher.ts`):** Extend `AdmittedRouteTelemetryContext` with `moduleId`, `tenantId`, and `skipApm`, add `MethodMetadata.skipApmTracking` to `extractMethodMetadata`, and replace the single `getTelemetryRuntime()?.recordHttpDuration(...)` call from #12701 with `recordTelemetryHttpDuration(...)`.
4. **Queue job observer forwarding & worker starter (`packages/queue-provider-kit/src/metrics.ts`, 3 callers, `packages/queue/src/worker/runner.ts`):** Add optional observability-only `tenantId?: string | null` to `RecordJobExecutionInput`, forward completed job events to `recordTelemetryJobExecution(...)` when a job observer is registered, pass `tenantId: readJobTenant(metadata) ?? null` from BullMQ, local, and external queue driver dispatch paths, and invoke `await startWorkerTelemetryObservers()` unconditionally inside `runWorker()` immediately after the `if (!getTelemetryRuntime() && isTelemetryBackendEnabled()) { ... }` `initTelemetry()` block.
5. **OTLP tracing-suppression bridge (`packages/telemetry/src/types.ts`, `packages/telemetry/src/init.ts`, `packages/telemetry/src/provider/otlp-provider.ts`):** Add optional `withTracingSuppressed?<T>(fn: () => T): T` to `TelemetryProvider`, forward it in `createRuntime(provider)` (`init.ts:163-178`), and implement it on `OtlpProvider` via `context.with(suppressTracing(context.active()), fn)` using its existing `@opentelemetry/api` and `@opentelemetry/core` imports.

### Design Decisions

| Decision | Rationale |
|---|---|
| **Single observer slot per signal (`metricObserver`, `httpObserver`, `jobObserver`)** | Avoids array/iterator allocations on hot paths. Re-registering over an existing distinct observer logs a throttled warning rather than failing silently; reference-checked disposers ensure clean teardown. |
| **Keep `withTelemetrySpan` single-consumer** | Multi-observer `withSpan` has ambiguous return-value and exception semantics; lightweight APM consumes metrics, HTTP completions, and job completions rather than span trees. |
| **Keep `pool-instrumentation.ts` untouched (`om.db.pool.wait_time` stays OTel-only)** | Pool saturation gauges (`om.db.pool.connections`, `pending_requests`, `max`) and replica health/lag (`om.db.replica.healthy`, `om.db.replica.lag_ms`) already register unconditionally via `registerTelemetryMetricCollector` and emit through `recordTelemetryMetric`. Skipping `om.db.pool.wait_time` in APM-only mode avoids `declareTelemetryConsumer`, bootstrap-order coupling, and `pool.connect` wrapping below Enterprise RLS. |
| **Keep `crud/conflict-metrics.ts` untouched** | Already emits `om.crud.conflict{kind}` unconditionally via `recordTelemetryMetric`, so global conflict breakdown flows automatically via `metricObserver`; per-request HTTP status `409` is already present on `TelemetryHttpEvent.status`. |
| **APM consumer pulls metric collectors only while no OTel runtime is registered** | Collector-backed gauges and coalesced DEK counts reach consumers only when `collectTelemetryMetrics()` runs. Letting the APM consumer call `collectTelemetryMetrics(onError)` on its own timer — and skip the tick whenever `getTelemetryRuntime()` is set — keeps one puller active at a time (no split/doubled DEK counts, unchanged OTel cadence). This relies on `initTelemetry` starting `startRuntimeMetrics` right after `registerTelemetryRuntime` (`packages/telemetry/src/init.ts:91-95`), documented in JSDoc. |
| **Wire HTTP observer in `packages/core/src/api/dispatcher.ts` (no app/template or codemod edits)** | Both `apps/mercato/src/app/api/[...slug]/route.ts` and `packages/create-app/template/src/app/api/[...slug]/route.ts` now delegate directly to `createApiDispatcher`, and `mercato telemetry init` already skips apps importing `createApiDispatcher`. |
| **Explicit `reportError` recursion exemption inside observer catches** | Calling `reportTelemetryError` inside `recordTelemetryMetric` / `recordTelemetryHttpDuration` / `recordTelemetryJobExecution` catches could recursively re-enter a failing telemetry sink; those catches log a 30 s-throttled warning and never re-enter `reportError` (matching `telemetry/runtime.ts:144` and `queue-provider-kit/src/metrics.ts:73`). |
| **Optional `tenantId` on `TelemetryHttpEvent` and `TelemetryJobEvent` only (never OTel labels)** | Enables lightweight per-tenant health (HTTP + queue jobs) while preserving the hard guarantee of zero tenant labels on OTel metrics. |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| **Consume signals via `@opentelemetry/sdk-node` `MetricReader`/`SpanProcessor`** | Loads 19 optional `@opentelemetry/*` packages, increases startup/RSS, and cannot selectively strip tenant labels from OTLP export because OTel JS `View`s are provider-wide. |
| **Include SQL pool observer, `sanitizeSqlStatement` move, and `ApmRequestTraceContext` in this spec** | Out of scope for the lightweight health & performance APM brief; SQL observation drove 90–96% of Phase 0 APM CPU and introduced RLS/`Submittable` complexity not needed now. |
| **Skip gating `command-bus`, `enricher-runner`, and `encryption` emitters** | Only 1–3 lines per file (already audited); leaving half of the built-in `om.*` emitters inconsistent with `hasTelemetryMetricConsumer()` would leave a leaky OSS contract. |

---

## User Stories / Use Cases

- **APM or observability runtime author (OSS or Enterprise)** wants to register metric, HTTP, and queue job observers via `@open-mercato/shared/lib/telemetry/runtime` so built-in `om.*`, HTTP, and queue signals arrive with O(1) overhead and zero `@opentelemetry/*` dependency.
- **Operator running APM-only (`TELEMETRY_BACKEND=off`) or dual OTLP + APM** wants built-in `om.*` metrics, HTTP completions, and queue job completions delivered accurately with zero double-counting and zero tenant labels on OTel metrics.

---

## Architecture

```mermaid
flowchart LR
    subgraph Emitters["OSS Emitters (Zero Enterprise / OTel Deps)"]
        HTTP["core/api/dispatcher.ts"]
        CMD["command-bus.ts"]
        ENR["enricher-runner.ts"]
        ENC["encryption/metrics.ts"]
        CAC["core/bootstrap.ts (CacheObserver)"]
        QUE["queue-provider-kit/metrics.ts<br/>(+ bullmq / local / driver-runtime)"]
        PULL["Existing Pull Collectors<br/>(db.pool · db.replica · audit_logs · crud.conflict)"]
    end

    subgraph SharedSeam["@open-mercato/shared/lib/telemetry/runtime.ts (globalThis Symbol.for)"]
        RT["active TelemetryRuntime<br/>+ metricObserver<br/>+ httpObserver<br/>+ jobObserver"]
    end

    subgraph Consumers["Optional Process-Local Consumers"]
        OTLP["@open-mercato/telemetry (OTLP, optional)"]
        OBS["Registered Observer (e.g. Enterprise APM)"]
    end

    HTTP --> RT
    CMD & ENR & ENC & CAC & QUE & PULL --> RT
    RT -.->|"OTLP metrics & HTTP duration (no tenantId)"| OTLP
    RT -.->|"metrics, HTTP & job events (with observability tenantId)"| OBS
```

### 1. Metric, HTTP & Job Observer Seams (`packages/shared/src/lib/telemetry/runtime.ts`)

**Browser-safety constraint:** `packages/shared/src/lib/telemetry/runtime.ts` is imported by browser bundles (`packages/ui/src/backend/*`, `@open-mercato/telemetry/browser`), so it MUST remain strictly free of Node-only imports (e.g. `node:perf_hooks`, `node:async_hooks`). `createLogger` from `../logger` is browser-safe.

Extend the existing `TelemetryRuntimeStore` on `globalThis[Symbol.for('@open-mercato/shared.telemetryRuntime')]` additively:

```typescript
export type TelemetryMetricObserver = (point: TelemetryMetricPoint) => void

export type TelemetryHttpEvent = {
  readonly method: string
  readonly route: string
  readonly moduleId?: string
  readonly status: number
  readonly durationMs: number
  /** Wall-clock `Date.now()` timestamp when the request started (for OTel & logs). */
  readonly wallStartEpochMs: number
  /** Observability-only tenant UUID (never authorization; never emitted to OTel metric labels). */
  readonly tenantId?: string | null
}

export type TelemetryHttpObserver = (event: TelemetryHttpEvent) => void

export type RecordTelemetryHttpDurationOptions = {
  /** Skip notifying the registered HTTP observer (e.g. `/api/apm/*` self-calls) while still recording OTel HTTP duration. */
  readonly skipApmObserver?: boolean
}

export type TelemetryJobEvent = {
  readonly queueName: string
  readonly attemptNumber: number
  readonly durationMs: number
  readonly outcome: 'ok' | 'failed'
  /** Observability-only tenant UUID from `metadata._tenant` (never authorization; never emitted to OTel metric labels). */
  readonly tenantId?: string | null
}

export type TelemetryJobObserver = (event: TelemetryJobEvent) => void
```

**Additive Exports in `@open-mercato/shared/lib/telemetry/runtime`:**
- `registerTelemetryMetricObserver(observer: TelemetryMetricObserver): () => void` — registers the single metric observer slot; logs a 30 s-throttled warning if overwriting a distinct active observer; disposer clears only if still the active reference. JSDoc documents the APM-only `collectTelemetryMetrics()` pull obligation and the OTel sampler assumption (`init.ts:91-95`).
- `hasTelemetryMetricObserver(): boolean` — returns `Boolean(current.metricObserver)`.
- `hasTelemetryMetricConsumer(): boolean` — returns `Boolean(current.active?.recordMetric || current.active?.recordHistogram || current.metricObserver)`.
- `recordTelemetryMetric(point: TelemetryMetricPoint): boolean` — dispatches to `current.active` (preferring `current.active.recordMetric(point)` and falling back to `current.active.recordHistogram(point.name, point.value, point.labels, point.unit)` when `point.kind === 'histogram'` and `recordMetric` is absent, with zero double-counting) AND invokes `current.metricObserver?.(point)` inside an isolated `try/catch` (30 s-throttled `logger.warn` per metric name, **without** calling `reportTelemetryError`). If `current.active` throws, `current.metricObserver` is still notified inside its isolated `try/catch` and the active runtime's error is rethrown so existing caller error-reporting contracts remain intact. Returns `true` only when at least one consumer actually received the point (`false` when `metricObserver` is absent and `current.active` exposes only `recordHistogram` while `point.kind !== 'histogram'`).
- `registerTelemetryHttpObserver(observer: TelemetryHttpObserver): () => void` and `hasTelemetryHttpObserver(): boolean` — single HTTP observer slot with overwrite warning and reference-checked disposer.
- `recordTelemetryHttpDuration(event: TelemetryHttpEvent, options?: RecordTelemetryHttpDurationOptions): void` — forwards `(event.method, event.route, event.status, event.wallStartEpochMs)` to `current.active?.recordHttpDuration(...)` AND (unless `options?.skipApmObserver === true`) calls `current.httpObserver?.(event)` inside an isolated `try/catch` (30 s-throttled warning, no `reportTelemetryError`). If `current.active` throws, `httpObserver` is still notified and the active runtime's error is rethrown.
- `registerTelemetryJobObserver(observer: TelemetryJobObserver): () => void` and `hasTelemetryJobObserver(): boolean` — single queue job observer slot with overwrite warning and reference-checked disposer.
- `recordTelemetryJobExecution(event: TelemetryJobEvent): boolean` — invokes `current.jobObserver?.(event)` inside an isolated `try/catch` (30 s-throttled warning, no `reportTelemetryError`); returns `true` when an observer was registered, `false` otherwise.
- `registerWorkerTelemetryStarter(id: string, starter: (ctx: { role: 'worker' }) => Promise<void> | void): () => void` — registers a lazy, process-wide worker observer starter in a `Map<string, WorkerTelemetryStarter>` on the `globalThis` store (zero I/O at registration time so short CLI commands and web routes pay nothing). If `id` is already registered with a different function reference, logs a 30 s-throttled warning, overwrites the entry, and clears any cached started promise for `id` (identical-reference re-registration is a silent no-op). The returned disposer checks reference identity before deleting `workerStarters.get(id)` and always clears `workerStartedPromises.delete(id)` when it removes the entry.
- `startWorkerTelemetryObservers(): Promise<void>` — invoked unconditionally inside `packages/queue/src/worker/runner.ts` immediately after the `if (!getTelemetryRuntime() && isTelemetryBackendEnabled()) { ... }` block (outside the `if`, so worker observers start in APM-only mode when `TELEMETRY_BACKEND=off` as well as after `initTelemetry()`). Because `mercato queue worker --all` invokes `runWorker()` concurrently for every discovered queue via `Promise.all`, execution is tracked **per `id`** in `workerStartedPromises: Map<string, Promise<void>>`: each starter runs once single-flight while late-registered starters under new `id`s still execute on subsequent calls. All registered starters run via `Promise.all(...)` — each starter catches its own transient errors, while an explicit fatal startup policy error rejects and fails worker startup; a rejected promise remains cached until that starter is disposed/replaced or `resetTelemetryObserversForTests()` runs.
- `withTelemetryTracingSuppressed<T>(fn: () => T): T` — delegates to `current.active?.withTracingSuppressed?.(fn)` when present and calls `fn()` directly otherwise. Optional `withTracingSuppressed?<T>(fn: () => T): T` is added to both `TelemetryRuntime` (`runtime.ts`) and `TelemetryProvider` (`packages/telemetry/src/types.ts`), forwarded by `createRuntime(provider)` (`packages/telemetry/src/init.ts:163-178`), and implemented in `packages/telemetry/src/provider/otlp-provider.ts` via `context.with(suppressTracing(context.active()), fn)` so dual-mode APM DB I/O never emits OTel `pg` spans while keeping `@opentelemetry/*` imports strictly confined to `otlp-provider.ts`.
- `resetTelemetryObserversForTests(): void` — test-only helper clearing `metricObserver`, `httpObserver`, `jobObserver`, `workerStarters`, `workerStartedPromises`, and warning-throttle state for deterministic Jest isolation.

### 2. Emitter Gating Parity (5 Runtime-Gated Emitters)

| # | File | Signals | Required OSS Change |
|---|---|---|---|
| 1 | `packages/shared/src/lib/commands/command-bus.ts` | `om.command.duration` | Gate `runObservedCommand` on `if (!getTelemetryRuntime() && !hasTelemetryMetricConsumer()) return fn(NOOP_COMMAND_SPAN)`. Emit `om.command.duration` via `recordTelemetryMetric({ kind: 'histogram', ... })`. Invoke `withTelemetrySpan` only when `getTelemetryRuntime()` is active; otherwise invoke **`run(NOOP_COMMAND_SPAN)`** directly (which owns timing and `recordCommandDuration(...)` in `finally`, with zero span overhead in APM-only mode). |
| 2 | `packages/shared/src/lib/crud/enricher-runner.ts` | `om.enricher.duration` | Emit via `recordTelemetryMetric({ kind: 'histogram', name: ENRICHER_DURATION_METRIC, value, labels: { 'enricher.id': enricherId, outcome }, unit: 's' })` instead of `getTelemetryRuntime()?.recordHistogram?.(...)`. |
| 3 | `packages/shared/src/lib/encryption/metrics.ts` | `om.encryption.dek_cache`, `om.encryption.decrypt.duration` | `isEncryptionMetricsActive()` returns `hasTelemetryMetricConsumer()`. Replace `recordDekCacheMetric`'s own early return `if (typeof runtime?.recordMetric !== 'function') return` with `if (!isEncryptionMetricsActive()) return` so DEK counting, decrypt sampling, and `flushEncryptionMetrics` share one gate. Track collector registration with boolean `state.collectorRegistered` (reset in `resetEncryptionMetricsForTests()`) instead of `state.registeredRuntime !== runtime` so the coalesced DEK collector registers in APM-only mode too. |
| 4 | `packages/core/src/bootstrap.ts` | `om.cache.operations`, `om.cache.duration`, `om.cache.fallback_active` | `createCacheTelemetryObserver().isEnabled()` returns `hasTelemetryMetricConsumer()`. |
| 5 | `packages/queue-provider-kit/src/metrics.ts` | `om.queue.wait_time`, `om.queue.job.duration`, `om.queue.job.retries`, `om.queue.job.exhausted` + `TelemetryJobEvent` | Gate metric emission on a single upfront `hasTelemetryMetricConsumer()` check (removing `if (!recorded) return` early exits) so all execution metrics emit independently. Add optional `tenantId?: string | null` to `RecordJobExecutionInput` and call `recordTelemetryJobExecution(...)` when `hasTelemetryJobObserver()` is `true` — strictly separate from `recordTelemetryMetric` so `tenantId` never enters OTel metric labels. |

Emitters outside these 5 files (`db/pool-instrumentation.ts` gauges, `db/replica-driver.ts` read-routing and replica gauges, `crud/conflict-metrics.ts`, `core/bootstrap.ts` `om.cache.sealing_issues`, `retention/prune.ts` `om.retention.rows_pruned` / `om.retention.duration`, `telemetry/pending.ts` audit-log gauges/drops, `queue-provider-bullmq` `om.queue.job.stalled`, `ai-assistant` `mcp-audit.ts`) already emit through `recordTelemetryMetric` and reach the observer without edits once `recordTelemetryMetric` fans out and the consumer pulls `collectTelemetryMetrics()`. `om.db.pool.wait_time` intentionally remains OTel-only (`pool.connect` stays unwrapped in APM-only mode).

**Collector pull ownership (`collectTelemetryMetrics()`):**
- With an OTel runtime registered, `@open-mercato/telemetry`'s sampler (`runtime-metrics.ts`) continues pulling collectors on its own cadence; every collector emits through `recordTelemetryMetric`, so the metric observer receives every pulled point with zero double-pulling.
- With no OTel runtime registered (APM-only), the metric observer owner calls `collectTelemetryMetrics(onError)` from its own `unref()`'d timer and skips the tick whenever `getTelemetryRuntime()` is set, guaranteeing at most one puller drains collectors at a time (no split or doubled DEK counts).

### 3. Single-Point HTTP Dispatcher Wiring (`packages/core/src/api/dispatcher.ts`)

Builds directly on the single recording point delivered by #12701 (`dispatchRequest`'s `finally` block):

- Capture `const startedPerfMs = performance.now()` alongside `const startedAt = Date.now()` at `dispatchRequest` entry so `durationMs = Math.max(0, performance.now() - startedPerfMs)` is monotonic while `wallStartEpochMs = startedAt` preserves existing OTel semantics.
- Extend `AdmittedRouteTelemetryContext` with `moduleId: string | null`, `tenantId: string | null`, and `skipApm: boolean` (default `false`):
  - set `routeContext.moduleId = match.route.moduleId ?? null` once `match` resolves;
  - extract `methodMetadata = extractMethodMetadata(routeMetadata, method)` immediately after `normalizeLoadedMetadata(...)` (line 704, **before** `beforeAuth` at lines 705–715) and set `routeContext.skipApm = methodMetadata?.skipApmTracking === true` so early `beforeAuth` responses on `skipApmTracking: true` routes are also suppressed;
  - set `routeContext.tenantId = auth?.tenantId ?? null` once `auth` resolves.
- Add `skipApmTracking?: boolean` to `MethodMetadata` and copy it in `extractMethodMetadata` when `typeof source.skipApmTracking === 'boolean'`.
- Replace line 623 `getTelemetryRuntime()?.recordHttpDuration(method, durationRouteLabel, durationStatus, startedAt)` with:
  ```typescript
  recordTelemetryHttpDuration(
    {
      method,
      route: durationRouteLabel,
      moduleId: routeContext.moduleId ?? undefined,
      status: durationStatus,
      durationMs: Math.max(0, performance.now() - startedPerfMs),
      wallStartEpochMs: startedAt,
      tenantId: routeContext.tenantId,
    },
    { skipApmObserver: routeContext.skipApm },
  )
  ```
- Existing route-label rules (`<admission>`, `<unmatched>`, both 404 exits unrecorded) and `try/catch` isolation around the recording call remain unchanged.

### 4. Queue Job Tenant Forwarding (3 Callers)

In each of the 3 callers of `recordJobExecution(...)`, `readJobTenant` is already in `@open-mercato/queue-provider-kit/attribution` (or `./attribution`) alongside `runWithJobTenant`:
- `packages/queue-provider-bullmq/src/strategy.ts`: pass `tenantId: readJobTenant(jobData.metadata) ?? null`
- `packages/queue-provider-local/src/strategy.ts`: pass `tenantId: readJobTenant(job.metadata) ?? null` (both `ok` and `failed` call sites)
- `packages/queue/src/driver-runtime.ts`: pass `tenantId: readJobTenant(metadata) ?? null`

### Commands & Events

N/A — zero domain entities, zero database tables, zero user-facing mutations, and zero domain events. All observer registrations return idempotent disposers (`() => void`).

---

## Data Models

Zero database tables or ORM entities. All structures (`TelemetryHttpEvent`, `TelemetryJobEvent`, `RecordTelemetryHttpDurationOptions`) are pure in-memory TypeScript types in `@open-mercato/shared/lib/telemetry/runtime.ts`.

---

## API Contracts

Zero new HTTP endpoints. Additive internal metadata field on the shared API dispatcher (`packages/core/src/api/dispatcher.ts`):
- `MethodMetadata.skipApmTracking?: boolean` — suppresses the HTTP observer on self-diagnostic routes (e.g. `/api/apm/*`) while keeping OTLP HTTP duration intact.

---

## Internationalization (i18n) / UI/UX / Configuration

- **i18n / UI/UX:** N/A — zero UI components or user-facing strings. Internal diagnostic logs use `createLogger(...)`.
- **Configuration:** Zero new environment variables.

---

## Migration & Backward Compatibility

- **Database migrations:** None.
- **Backward compatibility (`BACKWARD_COMPATIBILITY.md`):**
  - `@open-mercato/shared/lib/telemetry/runtime`: strictly additive exports (`TelemetryRuntime.withTracingSuppressed?` is optional); existing `TelemetryRuntime` methods, `recordTelemetryMetric`, `registerTelemetryRuntime`, and `collectTelemetryMetrics` signatures are unchanged.
  - `TelemetryProvider` (`packages/telemetry/src/types.ts`, §2 STABLE interface): `withTracingSuppressed?<T>(fn: () => T): T` is strictly additive and optional (matching `reportError?()`), so existing custom `TelemetryProvider` implementations continue compiling and running unchanged.
  - `@open-mercato/queue-provider-kit/metrics`: `RecordJobExecutionInput.tenantId` is optional and additive; existing callers omitting it continue working identically.
  - No public paths moved or deprecated, no runtime/route changes to `apps/mercato/src/app/api/[...slug]/route.ts`, `packages/create-app/template/src/app/api/[...slug]/route.ts`, or `mercato telemetry init` (only 5 dispatcher test mocks in `apps/mercato` and their mirrored copies in `packages/create-app/template` are updated for `recordTelemetryHttpDuration`).
  - Document the additive observer hooks and the APM-only collector-pull obligation in `packages/shared/AGENTS.md`.

---

## Implementation Plan

### Phase 1: Runtime Observer Seams, Bridges & Emitter Gating Parity
1. Add single-slot `metricObserver`, `httpObserver`, and `jobObserver` registries, `hasTelemetryMetricConsumer()`, `recordTelemetryHttpDuration()`, `recordTelemetryJobExecution()`, `registerWorkerTelemetryStarter()`, `startWorkerTelemetryObservers()`, `withTelemetryTracingSuppressed()`, optional `TelemetryRuntime.withTracingSuppressed`, and `resetTelemetryObserversForTests()` to `packages/shared/src/lib/telemetry/runtime.ts` (strictly browser-safe, zero `node:*` imports) with `recordHistogram` fallback, isolated observer `try/catch` (preserving active-runtime error propagation), overwrite warnings, and JSDoc on collector-pull ownership.
2. Add optional `withTracingSuppressed?<T>(fn: () => T): T` to `TelemetryProvider` (`packages/telemetry/src/types.ts`), forward it in `createRuntime(provider)` (`packages/telemetry/src/init.ts`), and implement it on `OtlpProvider` (`packages/telemetry/src/provider/otlp-provider.ts`) via `context.with(suppressTracing(context.active()), fn)`.
3. Update the 5 emitters (`command-bus.ts` using `run(NOOP_COMMAND_SPAN)` in APM-only mode, `enricher-runner.ts`, `encryption/metrics.ts`, `core/bootstrap.ts`, `queue-provider-kit/src/metrics.ts`) for APM-only + dual-mode parity.
4. Pass `tenantId: readJobTenant(...) ?? null` in the 3 queue callers (`queue-provider-bullmq/src/strategy.ts`, `queue-provider-local/src/strategy.ts`, `queue/src/driver-runtime.ts`) and call `await startWorkerTelemetryObservers()` unconditionally inside `packages/queue/src/worker/runner.ts` immediately after the `if (!getTelemetryRuntime() && isTelemetryBackendEnabled()) { ... }` block (outside the `if`).
5. Add unit tests covering: zero-consumer no-op, partial `recordHistogram`-only runtime returning `false` for non-histogram points when no `metricObserver` is registered, APM-only reception of all 26 supported built-in `om.*` metrics (including `om.command.duration` via `run(NOOP_COMMAND_SPAN)`, `recordDekCacheMetric` buffering DEK counts with only a metric observer registered, `om.cache.sealing_issues`, `om.retention.*`, and collector-backed pool/replica/cache/audit gauges when the test pulls `collectTelemetryMetrics()`), pull-ownership rule (skip pull while OTel runtime active), dual OTLP+APM zero double-counting, throwing-observer isolation, `jobObserver` receiving `tenantId` while OTel queue metrics carry zero tenant labels, `registerWorkerTelemetryStarter` / `startWorkerTelemetryObservers` concurrency matrix (concurrent `Promise.all` calls, duplicate `id` overwrite warning + reference-checked disposer, late-registered `id` still executing, rejected fatal promise caching/disposal, plus `runWorker()` invoking starters when `TELEMETRY_BACKEND` is unset), and end-to-end `initTelemetry()` → `withTelemetryTracingSuppressed()` suppressing child spans when OTel is active while acting as a direct pass-through when OTel is off.

### Phase 2: Core API Dispatcher Wiring, Existing Test Mocks & Documentation
1. Update `packages/core/src/api/dispatcher.ts`: capture `startedPerfMs`, extend `AdmittedRouteTelemetryContext` (`moduleId`, `tenantId`, `skipApm`), add `skipApmTracking` to `MethodMetadata` + `extractMethodMetadata`, extract `methodMetadata` / set `routeContext.skipApm` right after `normalizeLoadedMetadata` (before `beforeAuth`), and replace the single `recordHttpDuration` call with `recordTelemetryHttpDuration(...)`.
2. Update the 5 existing dispatcher test mocks in `apps/mercato` (`mfa-enrollment-admission.test.ts`, `request-after-interceptors.test.ts`, `rate-limit-admission.test.ts`, `scim-admission.test.ts`, `api-request-lifetime.test.ts`) and sync their 5 mirrors in `packages/create-app/template` (`yarn template:sync:fix`) so `@open-mercato/shared/lib/telemetry/runtime` mocks include `recordTelemetryHttpDuration` (or spread `jest.requireActual`).
3. Extend `apps/mercato/src/__tests__/api-telemetry.test.ts` to verify: one `recordTelemetryHttpDuration` call per exit (success, `CrudHttpError`, `401/403/429/503`, `beforeAuth` early return, thrown `5xx`, admission rejection), 404 exits unrecorded, `moduleId` and `tenantId` populated on `TelemetryHttpEvent`, `skipApmTracking` suppressing only the HTTP observer (including on `beforeAuth` returns) while OTLP still records, and observer throws isolated without breaking responses or calling `reportError`.
4. Update `packages/shared/AGENTS.md` with the observer seams and APM-only collector-pull obligation.

### Integration Test Coverage

No API or UI path changes observable behavior unless an in-process observer is registered. OSS ships no consumer, so Playwright coverage is N/A and existing E2E suites serve as regression checks for the unregistered path. Integration coverage runs at Jest level against the real modules with mock observers registered in-process:

| Path / surface | Harness | Asserts |
|---|---|---|
| `/api/[...slug]` (via `createApiDispatcher` / `apps/mercato/src/__tests__/api-telemetry.test.ts`) | Jest (extended) | One `recordTelemetryHttpDuration` per request on all exits; 404s unrecorded; `moduleId`/`tenantId` populated; `skipApmTracking` suppresses only the HTTP observer; throwing observer isolated |
| Queue dispatch (`queue-provider-bullmq`, `queue-provider-local`, `queue/src/driver-runtime.ts`) | `packages/queue/src/__tests__/job-execution-metrics.test.ts` (extended) | `jobObserver` receives `queueName`, `durationMs`, `outcome`, and `tenantId` from `metadata._tenant`; OTel queue metrics contain zero tenant labels; throwing observer isolated |
| Metric fan-out & collectors (`telemetry/runtime.ts` + 5 gated emitters + existing collectors) | `packages/shared/src/lib/telemetry/__tests__/` | APM-only, OTLP-only, and dual modes; DEK cache buffering without OTel runtime; consumer-driven `collectTelemetryMetrics()` pull-ownership |

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/shared/src/lib/telemetry/runtime.ts` | Modify | Browser-safe single-slot metric, HTTP & job observers, `hasTelemetryMetricConsumer()`, `recordTelemetryHttpDuration()`, `recordTelemetryJobExecution()`, per-`id` `registerWorkerTelemetryStarter()` / `startWorkerTelemetryObservers()`, `withTelemetryTracingSuppressed()`, `resetTelemetryObserversForTests()` |
| `packages/telemetry/src/types.ts` | Modify | Add optional `withTracingSuppressed?<T>(fn: () => T): T` on `TelemetryProvider` |
| `packages/telemetry/src/init.ts` | Modify | Forward `withTracingSuppressed` in `createRuntime(provider)` |
| `packages/telemetry/src/provider/otlp-provider.ts` | Modify | Implement optional `TelemetryProvider.withTracingSuppressed(fn)` via `@opentelemetry/core` `suppressTracing` |
| `packages/shared/src/lib/commands/command-bus.ts` | Modify | Gate on `hasTelemetryMetricConsumer()`, emit via `recordTelemetryMetric`, call `run(NOOP_COMMAND_SPAN)` in APM-only mode (span only with OTel runtime) |
| `packages/shared/src/lib/crud/enricher-runner.ts` | Modify | Emit `om.enricher.duration` via `recordTelemetryMetric` |
| `packages/shared/src/lib/encryption/metrics.ts` | Modify | Gate `isEncryptionMetricsActive()` & `recordDekCacheMetric` on `hasTelemetryMetricConsumer()` + boolean `collectorRegistered` |
| `packages/core/src/bootstrap.ts` | Modify | Gate `CacheOperationObserver.isEnabled()` on `hasTelemetryMetricConsumer()` |
| `packages/queue-provider-kit/src/metrics.ts` | Modify | Upfront `hasTelemetryMetricConsumer()` check + optional `tenantId` forwarded solely to `recordTelemetryJobExecution()` |
| `packages/queue-provider-bullmq/src/strategy.ts` | Modify | Pass `tenantId: readJobTenant(jobData.metadata) ?? null` to `recordJobExecution` |
| `packages/queue-provider-local/src/strategy.ts` | Modify | Pass `tenantId: readJobTenant(job.metadata) ?? null` to `recordJobExecution` |
| `packages/queue/src/driver-runtime.ts` | Modify | Pass `tenantId: readJobTenant(metadata) ?? null` to `recordJobExecution` |
| `packages/queue/src/worker/runner.ts` | Modify | Invoke `await startWorkerTelemetryObservers()` unconditionally after the `initTelemetry()` guard block (outside the `if`) |
| `packages/core/src/api/dispatcher.ts` | Modify | `moduleId`/`tenantId`/`skipApm` on `routeContext`, extract `methodMetadata` before `beforeAuth`, `skipApmTracking` allowlist, swap single `recordHttpDuration` call to `recordTelemetryHttpDuration` |
| `apps/mercato/src/__tests__/api-telemetry.test.ts` | Modify | HTTP observer, `tenantId`/`moduleId`, `skipApmTracking` (incl. `beforeAuth`), and error-isolation coverage |
| `apps/mercato/src/{app/api/__tests__/{mfa-enrollment-admission,request-after-interceptors,rate-limit-admission,scim-admission},__tests__/api-request-lifetime}.test.ts` & `packages/create-app/template` mirrors | Modify | Update partial `@open-mercato/shared/lib/telemetry/runtime` mocks to include `recordTelemetryHttpDuration` (`yarn template:sync:fix`) |
| `packages/shared/src/lib/telemetry/__tests__/*`, `packages/telemetry/src/__tests__/*`, `packages/queue/src/__tests__/job-execution-metrics.test.ts`, `packages/queue/src/worker/__tests__/runner.test.ts` | Create / Modify | Fan-out, emitter parity, pull-ownership, worker starter concurrency & APM-only `runWorker()` startup, `initTelemetry()` → `withTelemetryTracingSuppressed()` end-to-end, and `jobObserver` coverage |
| `packages/shared/AGENTS.md` | Modify | Document observer seams and APM-only `collectTelemetryMetrics()` pull obligation |

---

## Risks & Impact Review

### Data Integrity & Cascading Failures
- Zero database writes or persistent state mutations.
- Throwing observers cannot disrupt HTTP, command, enricher, encryption, cache, or queue execution because every observer dispatch runs inside an isolated `try/catch` with 30 s-throttled warning logs and explicit exemption from `reportTelemetryError` recursion.

### Tenant & Data Isolation Risks
- `TelemetryHttpEvent.tenantId` and `TelemetryJobEvent.tenantId` are observability-only and are never used for authorization, tenant scoping, or OTel metric labels.

### Operational & Deployment Risks
- Cross-chunk Next.js server bundle duplication is mitigated by storing every observer slot on `globalThis[Symbol.for('@open-mercato/shared.telemetryRuntime')]`.
- Zero DB migrations and strictly additive exports allow independent rollout ahead of any Enterprise APM consumer.

### Risk Register

#### Collector-Backed Metrics Missing or Split in APM-Only Mode
- **Scenario**: With no OTel runtime, nobody invokes `collectTelemetryMetrics()`, leaving pool, replica, cache-fallback, DEK-cache, and audit-log gauges empty; or two pullers drain DEK counts concurrently.
- **Severity**: High
- **Affected area**: `packages/shared/src/lib/telemetry/runtime.ts`, `packages/shared/src/lib/encryption/metrics.ts`
- **Mitigation**: The observer owner pulls on its own timer only while `getTelemetryRuntime()` is unset; documented on `registerTelemetryMetricObserver` and `packages/shared/AGENTS.md` and verified by pull-ownership unit tests.
- **Residual risk**: Low.

#### Tenant ID Leaking into OTel Metric Labels
- **Scenario**: Adding `tenantId` to `RecordJobExecutionInput` or `TelemetryHttpEvent` accidentally passes `tenantId` into `recordTelemetryMetric` or `TelemetryRuntime.recordHttpDuration`.
- **Severity**: High
- **Affected area**: `packages/shared/src/lib/telemetry/runtime.ts`, `packages/queue-provider-kit/src/metrics.ts`
- **Mitigation**: `recordTelemetryHttpDuration` forwards only `(method, route, status, wallStartEpochMs)` to `current.active.recordHttpDuration`; `recordJobExecution` keeps closed OTel labels (`queue.name`, `outcome`) and passes `tenantId` solely to `recordTelemetryJobExecution`. Enforced by unit tests asserting zero tenant labels on OTel metrics.
- **Residual risk**: Low.

#### Unhandled Observer Failure Affecting Hot Paths
- **Scenario**: A misbehaving observer throws synchronously during an HTTP response, cache op, or queue job completion.
- **Severity**: Medium
- **Affected area**: `packages/shared/src/lib/telemetry/runtime.ts`
- **Mitigation**: Isolated `try/catch` per observer invocation with 30 s-throttled warnings and no `reportTelemetryError` re-entry; active OTel runtime behavior and error propagation remain unaffected.
- **Residual risk**: Negligible.

---

## Final Compliance Report — 2026-12-20

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/shared/AGENTS.md`
- `packages/telemetry/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/queue/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | Keep changes minimal, focused; zero Enterprise/OTel coupling in OSS | Compliant | Minimal OSS seam/bridge surface (18 manifest entries incl. mirrored test mocks); zero `@open-mercato/enterprise` imports; zero `@opentelemetry/*` imports outside `packages/telemetry/src/provider/otlp-provider.ts` |
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching contract surfaces | Compliant | Strictly additive exports on `telemetry/runtime.ts`, optional `withTracingSuppressed?` on `TelemetryProvider` (§2 STABLE) and `TelemetryRuntime`, and optional `tenantId` on `RecordJobExecutionInput`; zero moved or deprecated paths |
| `packages/shared/AGENTS.md` | Zero domain dependencies; no `any` in exported interfaces; browser-safe shared runtime | Compliant | Narrow readonly TypeScript types only; zero `node:*` imports in `runtime.ts` |
| `packages/telemetry/AGENTS.md` | Keep metric labels low-cardinality (never tenant/org/user IDs); cross-bundle state on `globalThis`; `@opentelemetry/*` restricted to `otlp-provider.ts` | Compliant | `tenantId` never reaches OTel runtime or OTel metric labels; all slots live on `globalThis[Symbol.for(...)]`; `suppressTracing` stays inside `otlp-provider.ts` |
| `packages/telemetry/AGENTS.md` | Report every recorded error via `reportError` | Compliant (exempted) | Observer catches explicitly exempt `reportTelemetryError` to prevent sink recursion (matching `telemetry/runtime.ts:144` and `queue-provider-kit/src/metrics.ts:73`) |
| `packages/queue/AGENTS.md` | Treat `metadata._tenant` as observability-only; emit queue metrics via `recordJobExecution` | Compliant | `readJobTenant` forwarded solely to `jobObserver`; `recordJobExecution` keeps closed OTel labels |
| `packages/create-app/AGENTS.md` | Keep mirrored template test files in sync (`yarn template:sync:fix`) | Compliant | All 5 updated dispatcher test mocks in `apps/mercato` mirrored to `packages/create-app/template` |
| `packages/core/AGENTS.md` | API routes / UI / Encryption rules | N/A | No new API routes, UI pages, or DB entities |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | In-memory DTOs (`TelemetryHttpEvent`, `TelemetryJobEvent`, `RecordTelemetryHttpDurationOptions`) match dispatcher, queue, and runtime signatures |
| Bridges wired end-to-end across packages | Pass | `TelemetryProvider.withTracingSuppressed?` → `init.ts` `createRuntime` → `TelemetryRuntime` → `withTelemetryTracingSuppressed`; `registerWorkerTelemetryStarter` → `worker/runner.ts` |
| Risks cover all runtime hooks | Pass | Collector pull ownership, tenant-label isolation, and throwing-observer isolation covered |
| Commands / Cache strategy | N/A | Zero persistent mutations or read APIs in this spec |

### Non-Compliant Items
None.

### Verdict
- **Ready for review and implementation** (trimmed to match `.ai/analysis/enterprise-apm-brief.md` and revised for all findings from the `om-pre-implement-spec` audits on `e3f9d7588df` and `2bfd2a7a10a`; prerequisite #12701 is already merged on `main`).

## Changelog

### 2026-12-20
- **Scope trim to match `.ai/analysis/enterprise-apm-brief.md`:**
  - Removed per-query SQL observation (`attachPoolQueryObserver`, `mikro.ts`), `sanitizeSqlStatement` move/deprecation, `ApmRequestTraceContext` / interval union / `Server-Timing`, `declareTelemetryConsumer` + `pool.connect` wait-time intent, `crud/conflict-metrics.ts` edits, and references to the retired storage driver contract spec.
  - Added lightweight `registerTelemetryJobObserver` / `recordTelemetryJobExecution` forwarding `metadata._tenant` (#12314) for per-tenant queue job health without leaking tenant IDs into OTel metrics.
  - Updated HTTP dispatcher target from `apps/mercato/src/app/api/[...slug]/route.ts` (+ template mirror + `telemetry init` codemod) to `packages/core/src/api/dispatcher.ts` (following `createApiDispatcher` extraction and #12701 on `main`).
  - Added two small OSS bridges requested by the Enterprise APM spec review (#13410) so the Enterprise PR stays out of `packages/shared`, `packages/queue`, and `packages/telemetry`: generic `registerWorkerTelemetryStarter` / `startWorkerTelemetryObservers` (invoked in `packages/queue/src/worker/runner.ts`) and `withTelemetryTracingSuppressed` (implemented in `packages/telemetry/src/provider/otlp-provider.ts`).
- **Revision — 2026-12-20 (`om-pre-implement-spec` audit on `e3f9d7588df`):**
  - Wired `withTracingSuppressed?` end-to-end across `TelemetryProvider` (`packages/telemetry/src/types.ts`), `createRuntime(provider)` (`packages/telemetry/src/init.ts`), and `OtlpProvider`, with BC note and end-to-end `initTelemetry()` test.
  - Fixed `command-bus.ts` APM-only path to invoke `run(NOOP_COMMAND_SPAN)` instead of `fn(NOOP_COMMAND_SPAN)` so `om.command.duration` is recorded.
  - Added the 5 existing `apps/mercato` dispatcher test mocks and their 5 `packages/create-app/template` mirrors (`yarn template:sync:fix`) to Phase 2 and the File Manifest.
  - Specified per-`id` single-flight, duplicate-`id` overwrite/disposal, error caching, and `Promise.all` semantics for `registerWorkerTelemetryStarter` / `startWorkerTelemetryObservers`.
  - Moved `extractMethodMetadata` / `routeContext.skipApm` ahead of `beforeAuth` in `packages/core/src/api/dispatcher.ts`.
  - Qualified `@opentelemetry/*` import boundary (`otlp-provider.ts`), updated file and metric counts (27 built-in / 26 supported incl. `om.cache.sealing_issues` and `om.retention.*`), added `Internal Consistency Check`, and documented browser-safety for `runtime.ts`.
- **Revision — 2026-12-20 (`om-pre-implement-spec` audit on `2bfd2a7a10a`):**
  - Clarified that `await startWorkerTelemetryObservers()` runs unconditionally outside the `if (!getTelemetryRuntime() && isTelemetryBackendEnabled())` block in `packages/queue/src/worker/runner.ts` (with APM-only `runner.test.ts` coverage).
  - Clarified `recordTelemetryMetric(point)` returns `true` only when at least one consumer actually received `point` (`false` for non-histogram points on a `recordHistogram`-only runtime without a `metricObserver`).

### 2026-12-15
- Initial specification and three pre-implementation audit revisions (`f05e632`..`05159c3`), preserving the audited `metricObserver`, `httpObserver`, 5-emitter gating parity (including `recordDekCacheMetric`), and consumer-owned `collectTelemetryMetrics()` pull rule.
