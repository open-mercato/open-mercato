# Cache Operation Metrics for the Shared App Cache

Status: Accepted
Extends: .ai/specs/2026-04-29-telemetry-and-otel.md

## 📝 TLDR

Operators and performance engineers currently have no visibility into shared application cache effectiveness, operation latency, or silent fallbacks to in-memory storage. This proposal adds an optional, exception-safe `observer?: CacheOperationObserver` hook to `@open-mercato/cache` and wires it in `@open-mercato/core`'s bootstrap path so enabled telemetry backends receive three bounded-cardinality metrics (`om.cache.operations`, `om.cache.duration`, `om.cache.fallback_active`). When telemetry is disabled, the hot path costs at most one global runtime lookup per operation with zero timing or allocation overhead, and no cache keys, tags, or tenant identifiers ever appear in metric labels.

## 📝 Overview

This specification defines the observer contract inside `@open-mercato/cache`, the telemetry metric bridge and process-wide fallback gauge collector inside `@open-mercato/core`, and the accompanying documentation and verification plan for the shared application cache (`cache` DI token). It preserves the existing package dependency DAG (`@open-mercato/shared` → `@open-mercato/cache`) and introduces no breaking changes, schema migrations, or new environment variables.

## 📝 Problem Statement

`packages/cache` currently emits no telemetry metrics. In production and load-testing environments, three operational questions cannot be answered from OTel/Grafana dashboards or console telemetry:

1. **Hit ratio** — whether tag-invalidated CRUD caches and shared lookups actually hit or miss.
2. **Operation latency** — how fast `get`, `set`, `delete`, and `deleteByTags` complete across `memory`, `redis`, `sqlite`, `jsonfile`, and pluggable cache providers.
3. **Fallback visibility** — whether a configured persistent/remote backend (`redis`, `sqlite`, `jsonfile`) silently fell back to the in-memory strategy due to a missing dependency or initialization error.

Tracking issue: #12173.

## 📝 Prior spec drift

- **`.ai/specs/2026-04-29-telemetry-and-otel.md` (Built-in metrics table, line 366)** lists a future placeholder row `om.cache.hits` / `om.cache.misses` (`counter`, labels `layer, namespace`, note `needs a core cache hook`).
- **Actual code**: `packages/cache` currently emits no metrics at all (`packages/cache/src/service.ts`), and the application uses a single shared cache service (`CacheStrategy` with stock strategies and pluggable providers) rather than distinct `layer`/`namespace` cache tiers.
- **Resolution**: This spec supersedes that single placeholder row with the unified three-metric design (`om.cache.operations`, `om.cache.duration`, `om.cache.fallback_active`) using low-cardinality `op`, `outcome`, and `strategy` labels. Implementation updates the telemetry docs and that metric table row to stay in sync.

## 📝 Proposed Solution

### Dependency boundary (blocking constraint)

`@open-mercato/shared` depends on `@open-mercato/cache` (`packages/shared/package.json`), whereas `@open-mercato/cache` has no dependency on `@open-mercato/shared`. Importing `@open-mercato/shared/lib/telemetry/runtime` inside `packages/cache` would introduce a circular workspace dependency.

Instead, invert the dependency via an injected observer:

1. **Observer contract in `@open-mercato/cache`** (`packages/cache/src/types.ts`, re-exported from `packages/cache/src/index.ts`):
   - `CacheObservedOperation = 'get' | 'set' | 'delete' | 'delete_by_tags'`
   - `CacheOperationOutcome = 'hit' | 'miss' | 'ok' | 'error'`
   - `CacheOperationEvent = { op: CacheObservedOperation; outcome: CacheOperationOutcome; strategy: string; durationMs: number }`
   - `CacheFallbackChangeEvent = { strategy: string; active: boolean }`
   - `CacheOperationObserver = { isEnabled?(): boolean; onOperation(event: CacheOperationEvent): void; onFallbackChange?(event: CacheFallbackChangeEvent): void }`
   - Optional `observer?: CacheOperationObserver` on `CacheServiceOptions`.

2. **Outermost single-count wrapper in `packages/cache/src/service.ts`**:
   - Wrap the strategy returned by `createConfiguredTenantAwareStrategy(options)` (which backs both `createCacheService(options)` and `new CacheService(options)`), **above** `withDependencyFallback` and **above** `createTenantAwareWrapper`.
   - Derive `strategy` from the resolved selection (`describeCacheSelection()` / `EffectiveCacheSelection`) into a closed set: `memory | redis | sqlite | jsonfile | provider:<id>`. For stock strategies, normalize via `isCacheStrategyName(selection.strategy) ? selection.strategy : 'memory'` (and guard against `['memory', 'redis', 'sqlite', 'jsonfile']` in `bootstrap.ts` as defense-in-depth) so invalid programmatic `options.strategy` inputs cannot leak arbitrary or prototype-property strings into metric labels. For pluggable providers, validate programmatic `options.provider.id` against `PROVIDER_ID_PATTERN` (`/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$/`) via the exported helper in `packages/cache/src/provider.ts`, falling back to `'provider:invalid'` on mismatch so arbitrary or high-cardinality strings cannot leak into metric labels.
   - Record exactly one `onOperation` event per caller-level `get`, `set`, `delete`, or `deleteByTags` (`op: 'delete_by_tags'`) call.
   - Measure elapsed time with `performance.now()` only when an observer is provided and enabled (`observer.isEnabled?.() ?? true`). When no observer is provided, return the unwrapped strategy with zero overhead.
   - Wrap every observer callback (`isEnabled`, `onOperation`, `onFallbackChange`) in `try/catch` so telemetry errors can never fail or mask a cache operation.
   - Emit `onFallbackChange({ strategy, active: false })` once at construction for every strategy (including `memory` and `provider:<id>`, which never fall back by design, so dashboards always have a baseline series).
   - Emit `onFallbackChange({ strategy, active: true })` exactly once inside `withDependencyFallback`'s `ensureFallback` transition.

3. **Telemetry wiring in `packages/core/src/bootstrap.ts`**:
   - Construct a `CacheOperationObserver` via `createCacheTelemetryObserver()` (exported for direct unit testing) and pass `{ observer }` to `createCacheService(...)` in both `getCachedCacheService()` and `bootstrap()`'s non-singleton path.
   - When `createCacheService({ observer })` throws a non-provider synchronous initialization error and `bootstrap.ts` falls back to `createCacheService({ strategy: 'memory', observer: fallbackObserver })`:
     - Report the initialization error through guarded `getTelemetryRuntime()?.reportError(err, { module: 'core', code: 'core.cache_init_failed' })` alongside `logger.warn(...)` (matching sibling `core.event_bus_init_failed`), catching and logging any telemetry reporter failure so fallback construction never breaks.
     - Derive the originally configured strategy defensively via `typeof describeCacheSelection === 'function' ? describeCacheSelection() : undefined` inside `try/catch` (keeping partial `@open-mercato/cache` mocks in `cache-bootstrap-fallback.test.ts` and `process-root-bootstrap.test.ts` working without requiring extra stubs), validating provider IDs against `PROVIDER_ID_PATTERN` (`provider:invalid` on mismatch) and stock strategy names against `['memory', 'redis', 'sqlite', 'jsonfile']`.
     - When `configuredStrategy` is resolved and is not `'memory'`, pass a wrapped `fallbackObserver` that suppresses the memory fallback instance's initial `onFallbackChange({ active: false })`, emits `onFallbackChange({ strategy: configuredStrategy, active: true })` once after fallback construction succeeds, and rewrites `onOperation` events' `strategy` to `configuredStrategy` — so `om.cache.operations`, `om.cache.duration`, and `om.cache.fallback_active` stay on the configured strategy series with no spurious `strategy="memory", active=0` point.
   - **Gauge collection continuity**: Maintain one process-wide fallback value for the configured strategy. Seed the value at `0` on its first baseline notification. On the first fallback notification, latch it at `1` for the process lifetime. The shared cache has no recovery transition, and a fresh request-local cache cannot clear an earlier fallback. With `OM_CACHE_SINGLETON=off`, `1` means at least one request-local cache has fallen back in this process. Update the stored value before recording it immediately via `recordTelemetryMetric`. Use a single `globalThis`-backed `registerTelemetryMetricCollector(...)` registration for both modes so periodic collection reports the stored value after pre-telemetry bootstrap and across OTLP collection intervals. Repeated construction emits no duplicate baseline and allocates no additional collectors.
   - Map observer events to `recordTelemetryMetric` from `@open-mercato/shared/lib/telemetry/runtime`:

| Metric | Kind | Unit | Labels | Notes |
|---|---|---|---|---|
| `om.cache.operations` | counter | `{operation}` | `op`, `outcome`, `strategy` | `op` in `get\|set\|delete\|delete_by_tags`; `outcome` is `hit\|miss\|error` for `get` and `ok\|error` for writes/deletes |
| `om.cache.duration` | histogram | `s` | `op`, `strategy` | `Math.max(0, durationMs) / 1_000` so `OtlpProvider`'s `SECONDS_HISTOGRAM_BUCKETS` applies |
| `om.cache.fallback_active` | gauge | `1` | `strategy` | `0` on first baseline; `1` after the process observes fallback; `strategy` stays the configured backend |

   - `isEnabled: () => Boolean(getTelemetryRuntime()?.recordMetric)` ensures that when `TELEMETRY_BACKEND` is off, each cache operation performs one global lookup and skips `performance.now()` and event allocation.

### Alternatives considered

- **Direct telemetry import in `packages/cache`**: rejected — creates a circular dependency `@open-mercato/cache` → `@open-mercato/shared` → `@open-mercato/cache`.
- **Instrumenting lower layers (`createTenantAwareWrapper` or individual stock strategies)**: rejected — split layouts (`redis`, `sqlite`, `jsonfile`) turn one `set`/`delete` into two base calls (value + meta), and `withDependencyFallback` re-dispatches failed calls to memory inside one caller operation, causing double counting.
- **Switching `strategy` label to `memory` after fallback**: rejected — mutates the time-series label mid-process and splits hit/latency graphs across two series. Keeping `strategy` as the configured backend while `om.cache.fallback_active` transitions `0 → 1` keeps labels stable and makes fallback alerting unambiguous.

### Non-goals

- Never place cache keys, tags, tenant IDs, organization IDs, or cached values in metric labels (PII-adjacent and unbounded cardinality).
- Do not instrument `has()`, `keys()`, `stats()`, `healthcheck()`, `clear()`, `cleanup()`, `close()`, or `purgeConfiguredCachePatternsAcrossTenantScopes()` (`has()` is a probe that would skew hit ratio; maintenance scans are out of scope).
- Do not change `CacheStrategy.get()` semantics for cached literal `null` values (`get()` returning `null` counts as `miss` across all layouts; split-layout ambiguity is tracked separately in #12099), documented inline in code.
- Do not add a generic APM or observer abstraction to `@open-mercato/shared`.

## 📝 Delta

### Capability: cache-operation-metrics

#### ADDED

- **Requirement: Optional cache operation observer in `@open-mercato/cache`**
  - WHEN `createCacheService(options)` or `new CacheService(options)` is called without `options.observer`
  - THEN the returned strategy is unwrapped and executes no `performance.now()` timing calls.
  - WHEN `options.observer` is provided and enabled, and `get`, `set`, `delete`, or `deleteByTags` completes or rejects
  - THEN `observer.onOperation` is called exactly once per caller-level invocation with `{ op, outcome, strategy, durationMs }`, and any error thrown by the observer is swallowed without altering the cache return value or original rejection.

- **Requirement: Single-count accuracy across split layouts and dependency fallbacks**
  - WHEN a split-layout strategy (`redis`, `sqlite`, `jsonfile`) executes `set` or `delete` (which writes/deletes both value and metadata keys underneath)
  - THEN `observer.onOperation` is invoked once (not twice).
  - WHEN a stock strategy hits `CacheDependencyUnavailableError` and `withDependencyFallback` retries on in-memory storage
  - THEN `observer.onFallbackChange` is invoked once with `{ strategy: <configured>, active: true }` and `observer.onOperation` is invoked once for the caller operation.

- **Requirement: Baseline and fallback state notifications**
  - WHEN a cache service is constructed with an observer
  - THEN `observer.onFallbackChange` is invoked once with `{ strategy, active: false }` for every selection (`memory`, `redis`, `sqlite`, `jsonfile`, `provider:<id>`).

- **Requirement: Core bootstrap telemetry emission**
  - WHEN `packages/core` creates the application cache via `getCachedCacheService()` or `bootstrap()` and a telemetry runtime with `recordMetric` is registered
  - THEN cache operations emit `om.cache.operations` (`{operation}`), `om.cache.duration` (`s`), and `om.cache.fallback_active` (`1`) with bounded labels (`op`, `outcome`, `strategy`) and zero key/tag/tenant data.
  - WHEN no telemetry runtime is registered
  - THEN cache operations perform one global runtime lookup via `isEnabled` and skip `performance.now()` timing and metric recording.

## 📝 Architecture

```mermaid
flowchart LR
  Caller["App / Module Caller"] --> Observed["Observed Cache Wrapper (new, outermost)"]
  Observed --> Fallback["withDependencyFallback (existing)"]
  Fallback --> Tenant["createTenantAwareWrapper (existing)"]
  Tenant --> Backend["Stock Strategy / Cache Provider (existing)"]
  Observed -. "onOperation / onFallbackChange" .-> Observer["createCacheTelemetryObserver (new, core/bootstrap.ts)"]
  Fallback -. "onFallbackActivated (once)" .-> Observer
  Observer --> Runtime["recordTelemetryMetric (existing, shared/telemetry/runtime)"]
  Runtime --> Provider["OtlpProvider / ConsoleProvider (existing, telemetry)"]
```

**Takeaway:** Instrumentation sits at the outermost cache service boundary inside `@open-mercato/cache`, while `@open-mercato/core` injects the `@open-mercato/shared` telemetry bridge—preserving the existing package dependency DAG and guaranteeing one metric event per caller operation.

## 📝 Contracts & Compatibility

### Public contract changes

- **`packages/cache/src/types.ts`** (re-exported by `@open-mercato/cache` and `@open-mercato/cache/types`):
  - Adds optional `observer?: CacheOperationObserver` to `CacheServiceOptions`.
  - Exports `CacheObservedOperation`, `CacheOperationOutcome`, `CacheOperationEvent`, `CacheFallbackChangeEvent`, and `CacheOperationObserver`.
- **`packages/core/src/bootstrap.ts`**:
  - Passes `{ observer }` when constructing the shared or per-request cache service.
  - Exports `createCacheTelemetryObserver()` helper for deterministic unit testing.

### Migration & Backward Compatibility

Per `BACKWARD_COMPATIBILITY.md`, all type additions are strictly **ADDITIVE-ONLY**:
- Existing callers of `createCacheService()`, `createCacheService(options)`, and `new CacheService(options)` require no changes and experience zero behavior change or timing overhead.
- `CacheStrategy` method signatures and the DI token `'cache'` are untouched (`packages/cache/src/__tests__/cache-di-contract-docs.test.ts` continues to pass).
- No database migrations, environment variables, or configuration changes are introduced.
- Rollback is a single revert with no persistent state or schema impact.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Expected Behavior |
|---|---|
| Observer throws in `onOperation`, `onFallbackChange`, or `isEnabled` | Caught and swallowed inside `packages/cache/src/service.ts`; cache operation result or original cache error is preserved unchanged. |
| Underlying cache `get`/`set`/`delete`/`deleteByTags` rejects | `onOperation` is called once with `outcome: 'error'` and elapsed `durationMs`, then the original error is rethrown. |
| `get()` returns a stored literal `null` | Treated as `outcome: 'miss'` across layouts. The split-layout ambiguity is tracked in #12099. |
| Concurrent calls hit `CacheDependencyUnavailableError` simultaneously | `withDependencyFallback`'s `ensureFallback` guards notification with a boolean flag so `onFallbackChange({ strategy, active: true })` fires exactly once. |
| Synchronous `createCacheService` construction throws in `bootstrap.ts` (non-provider error) | `bootstrap.ts` resolves the originally configured strategy defensively (guarding `typeof describeCacheSelection === 'function'`), emits `onFallbackChange({ strategy: configuredStrategy, active: true })` once when non-memory, suppresses the fallback instance's initial `active: false` for `memory`, and rewrites fallback `onOperation` events to `strategy: configuredStrategy` so no series split occurs. |
| A cache falls back before `initTelemetry()` or a later request creates a fresh cache with `OM_CACHE_SINGLETON=off` | The process state retains `1`. The next periodic collection emits `1` and the fresh instance baseline leaves the state intact. |
| Invalid programmatic `options.strategy` or `options.provider.id` string (e.g. `'constructor'` or malformed provider ID) | Stock strategies normalize through `isCacheStrategyName` to `'memory'` (and are guarded against `['memory', 'redis', 'sqlite', 'jsonfile']` in `bootstrap.ts`); programmatic `options.provider.id` is validated against `PROVIDER_ID_PATTERN` and falls back to `'provider:invalid'`, preserving the closed label set. |
| Pluggable cache provider (`CACHE_PROVIDER=<id>`) | Strategy label is `provider:<id>`; emits `active: false` once at construction; never falls back to memory (provider errors propagate unchanged and record `outcome: 'error'`). |
| `purgeConfiguredCachePatternsAcrossTenantScopes` called during CLI maintenance | Bypasses the observer wrapper intentionally and stays uninstrumented (noted in JSDoc). |
| `TELEMETRY_BACKEND` unset or `noop` | `isEnabled()` returns `false` on one global lookup; no `performance.now()` calls and no metric points emitted. |

## 📝 Risks & Impact Review

| Risk | Severity | Affected Area | Mitigation | Residual Risk |
|---|---|---|---|---|
| Hot-path latency regression when telemetry is disabled | Medium | Every cache `get`/`set`/`delete`/`deleteByTags` | Skip wrapper when `observer` is omitted; check `isEnabled()` before `performance.now()` when wired from `bootstrap.ts` | Low — one `globalThis` property lookup per call |
| Telemetry sink bug breaking application cache calls | High | All request paths using `cache` DI service | Wrap all observer invocations in `try/catch`; unit test with throwing observer | Negligible |
| Double counting on split layouts or dependency fallbacks | Medium | `redis`/`sqlite`/`jsonfile` hit ratio & op counters | Instrument strictly at outermost wrapper in `createConfiguredTenantAwareStrategy`, verified by split-layout and fallback unit tests | Negligible |
| High-cardinality metric explosion / PII leakage | High | OTel collector / Grafana storage & privacy | Closed strategy label set (`memory\|redis\|sqlite\|jsonfile\|provider:<id>`); keys/tags/tenants never passed to observer | Negligible |
| Package dependency cycle (`cache` ↔ `shared`) | High | Monorepo build & package publishing | Observer types live in `@open-mercato/cache`; `@open-mercato/shared` telemetry bridge is injected from `@open-mercato/core` | None |

## 📋 Phasing

- **Phase 1: Cache observer contract and outermost instrumentation (`@open-mercato/cache`)** — add observer types, provider ID label sanitizer, outermost wrapper, fallback state notifications, and unit tests.
  - *Dependencies*: None.
  - *Exit gate*: `yarn workspace @open-mercato/cache build` and `yarn workspace @open-mercato/cache test` pass with full observer, fallback, sanitization, and zero-timing coverage.
- **Phase 2: Core bootstrap telemetry wiring (`@open-mercato/core`)** — wire `createCacheTelemetryObserver` into `getCachedCacheService` and `bootstrap` (with unified per-strategy fallback latching, single collector registration, and guarded `core.cache_init_failed` error reporting), update fallback characterization tests, and add dedicated telemetry mapping unit tests.
  - *Dependencies*: Phase 1 (`CacheOperationObserver`, `CacheServiceOptions.observer`, and provider ID sanitizer helper exported from `@open-mercato/cache`).
  - *Exit gate*: `yarn build:packages` and `yarn workspace @open-mercato/core test packages/core/src/__tests__/cache-telemetry.test.ts packages/core/src/__tests__/cache-bootstrap-fallback.test.ts` pass.
- **Phase 3: Documentation and verification** — document the three cache metrics in runtime telemetry docs, `packages/telemetry/README.md`, the telemetry spec table, and `packages/cache/AGENTS.md`, and run a console-backend verification check plus the full validation gate.
  - *Dependencies*: Phase 2.
  - *Exit gate*: `yarn typecheck`, `yarn lint`, `yarn agents:check-budget`, and package tests (`service.test.ts`, `cache-di-contract-docs.test.ts`, `cache-telemetry.test.ts`) pass.

## 📋 Implementation Plan

### Phase 1: Cache observer contract and instrumentation

1. **Step 1.1**: Add `CacheObservedOperation`, `CacheOperationOutcome`, `CacheOperationEvent`, `CacheFallbackChangeEvent`, `CacheOperationObserver`, and optional `observer?: CacheOperationObserver` on `CacheServiceOptions` in `packages/cache/src/types.ts`, and export `PROVIDER_ID_PATTERN` validation/sanitization helpers in `packages/cache/src/provider.ts`.
2. **Step 1.2**: Wrap the outermost strategy in `packages/cache/src/service.ts` (`createConfiguredTenantAwareStrategy`), derive the closed `strategy` label from selection (`isCacheStrategyName` normalization to `memory|redis|sqlite|jsonfile`, or `formatCacheProviderStrategyLabel` normalizing to `provider:<id>` / `provider:invalid`), emit initial `onFallbackChange(false)` at construction, wire single-fire `onFallbackChange(true)` in `withDependencyFallback.ensureFallback`, ensure exception safety and zero-timing fast path when no observer is provided or `isEnabled()` returns `false`, and document the cached-`null`-as-`miss` caveat and uninstrumented `purgeConfiguredCachePatternsAcrossTenantScopes`.
3. **Step 1.3**: Add unit tests in `packages/cache/src/__tests__/service.test.ts` covering: `get` hit/miss (memory and split strategy), single event for split-layout `set`/`delete`, `deleteByTags` (`delete_by_tags`), error outcomes, provider strategy label (`provider:<id>`) and invalid programmatic `provider.id` sanitization (`provider:invalid`), invalid programmatic `strategy` normalization to `memory`, `CacheDependencyUnavailableError` fallback transition (one `onFallbackChange(true)` + one op event per call, and fallback via uninstrumented `has()`/`keys()` with zero op events), omitted optional methods (`healthcheck`, `cleanup`, `close`) remaining `undefined`, uninstrumented `purgeConfiguredCachePatternsAcrossTenantScopes()`, throwing observer safety, uninstrumented methods (`has`/`keys`/`stats`/`clear`), and zero `performance.now` calls when no observer is passed or `isEnabled()` is `false`.

### Phase 2: Core bootstrap telemetry wiring

4. **Step 2.1**: Implement `createCacheTelemetryObserver()` in `packages/core/src/bootstrap.ts` mapping observer events to `om.cache.operations`, `om.cache.duration` (in seconds), and `om.cache.fallback_active` via `recordTelemetryMetric` with `isEnabled: () => Boolean(getTelemetryRuntime()?.recordMetric)`, register one `globalThis`-backed `registerTelemetryMetricCollector` with strict per-strategy latching for the process fallback gauge in both singleton and request-local modes, report synchronous cache-init failures via guarded `getTelemetryRuntime()?.reportError(err, { module: 'core', code: 'core.cache_init_failed' })`, and wire it into both `getCachedCacheService()` and `bootstrap()` (wrapping the synchronous-init memory fallback observer to preserve `configuredStrategy` guarded against `['memory', 'redis', 'sqlite', 'jsonfile']` / `PROVIDER_ID_PATTERN` and avoid a spurious `strategy="memory", active=0` point, with defensive `typeof describeCacheSelection === 'function'` guard).
5. **Step 2.2**: Update `packages/core/src/__tests__/cache-bootstrap-fallback.test.ts` for the observer option and add unit tests in `packages/core/src/__tests__/cache-telemetry.test.ts` verifying exact metric names, kinds, units, labels, second conversion, fallback gauge values (immediate emission and periodic collection, repeated `bootstrap()` under `OM_CACHE_SINGLETON=off`, pre-telemetry fallback followed by a fresh request-local cache baseline, latched `1` retention, and collector recovery after `resetTelemetryMetricCollectors()`), `core.cache_init_failed` error reporting and resilience, `bootstrapProcessRoot` singleton cache wiring, synchronous-init fallback strategy preservation, no key/tag leakage, and disabled-telemetry / shipped `noop` fast path (`performance.now` not called and `getTelemetryRuntime()` undefined).

### Phase 3: Documentation and verification

6. **Step 3.1**: Document `om.cache.operations`, `om.cache.duration`, and `om.cache.fallback_active` in `apps/docs/docs/framework/runtime/telemetry.mdx` and `packages/telemetry/README.md` (including adding `om.cache.duration` to the second-scaled OTLP histogram bucket list), update the cache row in `.ai/specs/2026-04-29-telemetry-and-otel.md`, and add a concise observability line to `packages/cache/AGENTS.md` (preserving `cache-di-contract-docs.test.ts` and `yarn agents:check-budget`).
7. **Step 3.2**: Run a live verification script with `TELEMETRY_BACKEND=console` proving metrics print with no key/tag/tenant values, then run the full configured validation gate (`validation.commands`).

## Resolved assumptions (non-blocking question from #12173)

- **Strategy label after fallback**: Use the **configured** backend (`redis`, `sqlite`, `jsonfile`, `memory`, `provider:<id>`) on `om.cache.operations`, `om.cache.duration`, and `om.cache.fallback_active`, while `om.cache.fallback_active` transitions `0 → 1` to report fallback state. Matches the issue's metric table and recommendation; reversible without schema or breaking contract impact.

## 📝 Final Compliance Report

| Check | Status | Notes |
|---|---|---|
| Backward compatibility (`BACKWARD_COMPATIBILITY.md`) | Pass | Strictly additive types/options in `@open-mercato/cache`; `CacheStrategy` and `'cache'` DI token unchanged. |
| Dependency boundary (`@open-mercato/shared` → `@open-mercato/cache`) | Pass | Observer injected from `@open-mercato/core`; zero telemetry dependency added to `@open-mercato/cache`. |
| Label cardinality & PII safety | Pass | Closed stock strategy set (`memory\|redis\|sqlite\|jsonfile`), `PROVIDER_ID_PATTERN` validation (`provider:invalid` fallback), zero keys/tags/tenants in labels. |
| Error reporting & fault isolation | Pass | Observer calls wrapped in `try/catch`; synchronous init fallback reports `core.cache_init_failed` via guarded `reportError`. |
| Zero-overhead disabled path | Pass | Unwrapped when `observer` omitted; `isEnabled()` gates `performance.now()` and event allocation (verified under `TELEMETRY_BACKEND=noop`). |
| Documentation & contract audits | Pass | `telemetry.mdx`, `packages/telemetry/README.md`, `2026-04-29-telemetry-and-otel.md`, and `packages/cache/AGENTS.md` updated; `cache-di-contract-docs.test.ts` passes. |

## Changelog

- **2026-12-10**: Initial specification authored for issue #12173.
- **2026-12-10**: Defined the process fallback gauge across request-local cache instances and clarified disabled observers and literal null outcomes.
- **2026-12-10**: Resolved pre-implementation audit findings (F1–F11): documented guarded `core.cache_init_failed` error reporting, programmatic `provider.id` sanitization against `PROVIDER_ID_PATTERN`, `packages/telemetry/README.md` histogram bucket list update, cached-`null` phrasing cleanup, and template metadata/exit-gate/compliance sections.
