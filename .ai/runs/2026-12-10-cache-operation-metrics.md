# Execution Plan: Cache Operation Metrics for the Shared App Cache

Source doc: .ai/specs/2026-12-10-cache-operation-metrics.md
Spec PR: #12186
Issue: #12173
Branch: feat/cache-operation-metrics

## Goal

Add optional, exception-safe operation and fallback observability to `@open-mercato/cache` and wire it in `@open-mercato/core`'s bootstrap path so enabled telemetry backends receive `om.cache.operations`, `om.cache.duration`, and `om.cache.fallback_active` metrics with bounded cardinality and zero timing overhead when telemetry is off.

## Scope

- **`packages/cache/src/types.ts`**: Additive `CacheObservedOperation`, `CacheOperationOutcome`, `CacheOperationEvent`, `CacheFallbackChangeEvent`, `CacheOperationObserver`, and optional `observer?: CacheOperationObserver` on `CacheServiceOptions`.
- **`packages/cache/src/provider.ts` & `packages/cache/src/service.ts`**: Outermost strategy wrapper in `createConfiguredTenantAwareStrategy`, closed `strategy` label normalization (`memory|redis|sqlite|jsonfile|provider:<id>` with `PROVIDER_ID_PATTERN` sanitization to `provider:invalid`), construction baseline `onFallbackChange(false)`, single-fire `onFallbackChange(true)` in `withDependencyFallback.ensureFallback`, exception-safe observer calls, zero-timing fast path when no observer is provided or `observer.isEnabled?.() === false`.
- **`packages/cache/src/__tests__/service.test.ts`**: Unit tests for hit/miss/error outcomes across memory/split/provider strategies, single counting on split-layout `set`/`delete` and dependency fallback, fallback via uninstrumented `has()`/`keys()`, omitted optional methods (`healthcheck`/`cleanup`/`close`), uninstrumented `purgeConfiguredCachePatternsAcrossTenantScopes()`, throwing observer resilience, invalid strategy and `provider.id` sanitization, and zero `performance.now` overhead when disabled.
- **`packages/core/src/bootstrap.ts`**: `createCacheTelemetryObserver()` mapping to `recordTelemetryMetric` with `isEnabled: () => Boolean(getTelemetryRuntime()?.recordMetric)`, unified `globalThis`-backed per-strategy latching and single idempotent `registerTelemetryMetricCollector` for `om.cache.fallback_active` in both singleton (`getCachedCacheService()`) and request-local (`bootstrap()` / `OM_CACHE_SINGLETON=off`) modes, guarded `reportError` (`core.cache_init_failed`) on synchronous init fallback, and configured `strategy` preservation without spurious `memory` series.
- **`packages/core/src/__tests__/cache-bootstrap-fallback.test.ts` & `packages/core/src/__tests__/cache-telemetry.test.ts`**: Updated fallback characterization assertions and dedicated telemetry metric mapping / per-strategy latching / collector recovery / `reportError` / `bootstrapProcessRoot` / disabled-fast-path unit tests.
- **Docs**: `apps/docs/docs/framework/runtime/telemetry.mdx`, `packages/telemetry/README.md`, `.ai/specs/2026-04-29-telemetry-and-otel.md` metric row update, `.ai/specs/2026-12-10-cache-operation-metrics.md` audit alignment, and `packages/cache/AGENTS.md` observability note.

## Non-goals

- No cache keys, tags, tenant IDs, or values in metric labels.
- No instrumentation of `has()`, `keys()`, `stats()`, `healthcheck()`, `clear()`, `cleanup()`, `close()`, or `purgeConfiguredCachePatternsAcrossTenantScopes()`.
- No fix for split-layout cached-`null` vs miss ambiguity (#12099); documented in code.
- No generic APM or observer abstraction in `@open-mercato/shared`.

## Risks

- Hot-path latency when telemetry is disabled (mitigated by skipping wrapper when `observer` is absent and gating `performance.now()` on `isEnabled()`).
- Partial `@open-mercato/cache` Jest mocks in `packages/core` tests omitting `describeCacheSelection` (mitigated by defensive `typeof describeCacheSelection === 'function'` guard).
- `packages/cache/src/__tests__/cache-di-contract-docs.test.ts` regex on `packages/cache/AGENTS.md` (mitigated by verifying package test suite and `yarn agents:check-budget`).

## Progress

PR: #12188

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Cache observer contract and instrumentation

- [x] 1.1 Add CacheOperationObserver types and optional observer option in packages/cache/src/types.ts — 1b80119420
- [x] 1.2 Wrap outermost cache strategy and wire fallback notifications in packages/cache/src/service.ts — 1b80119420
- [x] 1.3 Add observer and fallback unit tests in packages/cache/src/__tests__/service.test.ts — 1b80119420

### Phase 2: Core bootstrap telemetry wiring

- [x] 2.1 Implement createCacheTelemetryObserver and wire cache creation in packages/core/src/bootstrap.ts — 4926b5cfaa
- [x] 2.2 Update fallback tests and add telemetry mapping tests in packages/core/src/__tests__/ — 4926b5cfaa

### Phase 3: Documentation and verification

- [x] 3.1 Update runtime telemetry docs, telemetry spec table, and packages/cache/AGENTS.md — 53c5ac79fc
- [x] 3.2 Run console-backend manual check and full validation gate — ec12d56854
