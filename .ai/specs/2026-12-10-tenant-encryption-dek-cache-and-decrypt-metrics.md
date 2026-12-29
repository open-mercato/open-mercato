# DEK Cache Hit/Miss and Pure-Decryption Duration Metrics for Tenant Data Encryption

Extends: .ai/specs/2026-04-29-telemetry-and-otel.md
Extends: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## 📝 TLDR

Operators and performance engineers currently have no telemetry visibility into tenant data encryption on read hot paths—only error reporting (`reportTelemetryError`) exists. This proposal adds two low-cardinality opt-in metrics via the shared telemetry runtime bridge (`recordTelemetryMetric`): `om.encryption.dek_cache` (counter for DEK cache `hit` / `miss` / `coalesced` across the service cache and derived-key cache) and `om.encryption.decrypt.duration` (histogram in seconds measuring pure synchronous AES-GCM field decryption inside `decryptEntityPayload`). Both metrics are no-ops with zero `performance.now()` calls when telemetry is disabled, and do not alter encryption, caching, or KMS-unavailable behavior.

## 📝 Overview

Tenant data encryption instruments key resolution (`TenantDataEncryptionService` and `deriveTenantKey`) and entity payload decryption (`decryptEntityPayload`) inside `@open-mercato/shared` using the provider-neutral telemetry bridge in `@open-mercato/shared/lib/telemetry/runtime`. Operators and performance engineers running deployments with `TELEMETRY_BACKEND` enabled (Console, OTLP, SigNoz, New Relic, or custom provider) gain direct visibility into DEK cache hit/miss/coalesced ratios and pure AES-GCM CPU cost without adding runtime dependencies to `@open-mercato/shared` or `@open-mercato/kms-driver-vault`, and without affecting deployments where telemetry is off.

## 📝 Problem Statement

Tenant data encryption runs on the hot path of every decrypted read (MikroORM `onLoad` / `afterFind` hooks, query engines, query-index reads, search decryption, audit logs, and dashboards). When list or detail endpoints are slow, operators cannot separate three distinct costs:

1. Database query time,
2. Network/KMS DEK fetches (e.g., HashiCorp Vault lookups or PBKDF2 key derivations),
3. Pure AES-GCM decryption CPU time.

Two low-cardinality signals answer this directly without requiring an external APM agent: the DEK cache hit/miss/coalesced ratio and pure-decryption duration.

## 📝 Proposed Solution

Instrument the exact runtime seams in `@open-mercato/shared/lib/encryption/` using the existing provider-neutral bridge in `@open-mercato/shared/lib/telemetry/runtime.ts`:

| Metric | Kind | Unit | Labels |
|---|---|---|---|
| `om.encryption.dek_cache` | `counter` | `{lookup}` | `cache` = `service`\|`derived`, `outcome` = `hit`\|`miss`\|`coalesced` |
| `om.encryption.decrypt.duration` | `histogram` | `s` | none |

### Key design choices and rejected alternatives

- **Instrument `TenantDataEncryptionService` and `deriveTenantKey`, not `find.ts`:** Most reads decrypt inside MikroORM subscriber hooks (`onLoad` / `afterFind`), while `decryptEntitiesWithFallbackScope` in `find.ts` is only a fallback second pass. Instrumenting `TenantDataEncryptionService` covers all ~40 non-test `decryptEntityPayload` occurrences (15 direct call sites, 6 proxy/bind delegates, plus type declarations across `shared`, `core`, `search`, and `enterprise`) uniformly.
- **Measure synchronous `decryptFields` only, not `decryptEntityPayload` end-to-end:** `decryptEntityPayload` interleaves database I/O (`resolvePolicy`) and KMS/Vault network I/O (`currentReadDek`, `getReadDeks`, `getOtherReadDeks`). Timing only the synchronous `decryptFields` calls and summing them into one histogram sample per `decryptEntityPayload` call isolates pure AES-GCM crypto cost.
- **No labels on `om.encryption.decrypt.duration`:** Keeping the histogram unlabeled avoids cardinality growth from dynamic/custom entity IDs and matches the low-cardinality metric policy in `packages/telemetry/AGENTS.md`.
- **Omit `cache=vault` in `@open-mercato/kms-driver-vault`:** `packages/kms-driver-vault` intentionally declares zero runtime dependencies. Adding `@open-mercato/shared` as a runtime dependency solely for an inner cache counter would widen its dependency graph unnecessarily; `TenantDataEncryptionService` already observes the outer process-wide cache (`cache=service`) for Vault-backed lookups.
- **Per-call histogram recording first:** Recording one histogram sample per `decryptEntityPayload` invocation is simple and exact. Under OTLP, `om.encryption.decrypt.duration` uses the existing shared `SECONDS_HISTOGRAM_BUCKETS` (1 ms … 10 s), which surfaces `>= 1 ms` tail spikes while sub-millisecond average per-call cost and total decrypt CPU time come from `_sum` and `_count`. If high-volume benchmarking (e.g., 100k-record lists with telemetry enabled) shows measurable overhead, a follow-up can introduce a per-unit-of-work accumulator without changing the metric name or unit.

### Non-goals

- No tenant IDs, organization IDs, key IDs, or entity IDs in metric labels.
- No timing around `em.find`, policy SQL lookups, or KMS/Vault I/O.
- No timing of standalone `decryptCustomFieldValue` AES-GCM calls (`customFieldValues.ts`, used by `indexDoc.ts` / `customEntityDoc.ts`), which bypass `decryptEntityPayload` (their DEK lookups through `TenantDataEncryptionService` are still counted by `om.encryption.dek_cache`).
- No changes to `OtlpProvider` histogram bucket boundaries.
- No changes to encryption behavior, cache TTLs, coalescing semantics, or the KMS-unavailable policy.
- No changes to `@open-mercato/kms-driver-vault` dependencies or public APIs.

## 📝 Delta

### Capability: tenant-data-encryption-telemetry

#### ADDED Requirement: DEK cache outcome counter
The system SHALL emit counter increments on `om.encryption.dek_cache` (unit `{lookup}`) with low-cardinality labels `cache` (`service` or `derived`) and `outcome` (`hit`, `miss`, or `coalesced`) when a telemetry runtime with metric recording is active.

##### Scenario: Cold then warm service DEK lookup on decrypt
- WHEN telemetry metrics are active and `decryptEntityPayload` runs for a tenant whose DEK is not cached, followed by a second decrypt for the same tenant within TTL
- THEN the first lookup emits `om.encryption.dek_cache{cache="service",outcome="miss"}` and the second lookup emits `om.encryption.dek_cache{cache="service",outcome="hit"}`

##### Scenario: Concurrent cold service DEK lookups coalesce
- WHEN telemetry metrics are active and two concurrent cold reads share an in-flight service DEK lookup on a coalescing service path (`getOtherReadDeks` / `lookupStrictWriteDek`, such as Vault-backed resolution) for the same tenant
- THEN one lookup emits `om.encryption.dek_cache{cache="service",outcome="miss"}` and the joining lookup emits `om.encryption.dek_cache{cache="service",outcome="coalesced"}`

##### Scenario: Derived env-key cache lookup outcomes
- WHEN telemetry metrics are active and `deriveTenantKey` handles a cold derivation, a concurrent derivation for the same root and tenant, and a subsequent warm lookup within TTL
- THEN it emits `om.encryption.dek_cache` with `cache="derived"` and `outcome` values `miss`, `coalesced`, and `hit` respectively

#### ADDED Requirement: Pure-decryption duration histogram
The system SHALL emit one histogram sample in seconds on `om.encryption.decrypt.duration` (unit `s`, no labels) per `decryptEntityPayload` invocation that executes `decryptFields`, measuring only synchronous `decryptFields` execution time and excluding policy DB and KMS/Vault I/O.

##### Scenario: Pure decryption time excludes KMS and DB wait
- WHEN telemetry metrics are active and `decryptEntityPayload` incurs delayed policy lookup and KMS key resolution before executing `decryptFields` (including optional fallback-key retry)
- THEN `om.encryption.decrypt.duration` is recorded once with the summed synchronous `decryptFields` duration in seconds, excluding policy and KMS wait time

##### Scenario: No timing calls when telemetry is disabled
- WHEN no telemetry runtime (or no `recordMetric` sink) is registered
- THEN `decryptEntityPayload` performs no `performance.now()` calls and records no metrics

#### ADDED Requirement: Metric sink fault isolation
The system SHALL isolate encryption and key-lookup paths from throwing telemetry metric sinks.

##### Scenario: Throwing metric sink does not break decryption or key lookups
- WHEN the registered telemetry runtime's `recordMetric` throws an error
- THEN DEK lookup and `decryptEntityPayload` still return the expected decrypted result without throwing

## 📝 Architecture

### Components

1. **Internal helper (`packages/shared/src/lib/encryption/metrics.ts`):**
   - Exports `@internal`-annotated metric name constants (`ENCRYPTION_DEK_CACHE_METRIC = 'om.encryption.dek_cache'`, `ENCRYPTION_DECRYPT_DURATION_METRIC = 'om.encryption.decrypt.duration'`), `DekCacheLayer`, `DekCacheOutcome`, `isEncryptionMetricsActive()` (`typeof getTelemetryRuntime()?.recordMetric === 'function'`), `recordDekCacheMetric(cache, outcome)`, `recordDecryptDurationMetric(durationSeconds)`, and the test seam `resetEncryptionMetricsFailureGuardForTests()` (none are part of the public `@open-mercato/shared` contract).
   - Wraps `recordTelemetryMetric(...)` inside `try { ... } catch (err) { ... }` with a per-metric-name failure guard backed by `globalThis[Symbol.for('@open-mercato/shared/encryption-metric-failure-guard')]` (a shared `Set<string>`, matching sibling `globalThis` `Symbol.for(...)` registries in `kms.ts` and `telemetry/runtime.ts` so duplicated server bundle instances share state).
   - **Deliberate hot-path metric-sink self-failure exception to `packages/telemetry/AGENTS.md:76-78`:** `packages/telemetry/AGENTS.md` forbids suppressing `reportError` on ordinary application errors. Here, however, the failure being caught is a self-failure of `recordMetric` on a per-row decryption hot path, and `reportError` itself invokes both `output.error(...)` and `counter('om.errors', 1, ...)`: calling `reportError` unguarded on every decrypted row would flood error logs and recursively hit the broken metric sink. Instead, `metrics.ts` reports the first failure per metric name (2 bounded names) via guarded `getTelemetryRuntime()?.reportError(err, { module: 'telemetry', code: 'telemetry.encryption_metric_failed', attributes: { metric: point.name } })` and guarded `logger.warn(...)` (swallowing any nested throw from either sink), and clears that metric name from the `globalThis` set on the next successful emit (`if (reportedMetricFailures.size > 0) reportedMetricFailures.delete(point.name)`) so a later regression after recovery reports again without paying a `Set.delete` lookup on the healthy hot path. `@internal resetEncryptionMetricsFailureGuardForTests()` clears the shared `globalThis` set for deterministic unit tests.
   - Zero dependency on `@open-mercato/telemetry` (uses existing `@open-mercato/shared/lib/telemetry/runtime`).

2. **Derived-key cache instrumentation (`packages/shared/src/lib/encryption/kms.ts`):**
   - In `deriveTenantKey(root, rootFingerprint, tenantId)`:
     - Valid entry in `derivedTenantKeys.get(memoKey)` → `recordDekCacheMetric('derived', 'hit')`.
     - Existing promise in `pendingTenantKeyDerivations.get(memoKey)` → `recordDekCacheMetric('derived', 'coalesced')`.
     - Starting `crypto.pbkdf2(...)` → `recordDekCacheMetric('derived', 'miss')`.

3. **Service DEK cache and pure-decrypt timing (`packages/shared/src/lib/encryption/tenantDataEncryptionService.ts`):**
   - **DEK cache (`cache: 'service'`):**
     - `lookupCurrentDek(keyId)`:
       - Valid non-expired `this.dekCache.get(keyId)` → `hit`.
       - Unhealthy KMS cache-only check (`this.kms.getCachedTenantDek?.(keyId)`) → `hit` if held, `miss` if null.
       - When falling through to `this.getLegacyDek(keyId)`, emits nothing in `lookupCurrentDek` so `getLegacyDek` owns the single `miss` emission without double-counting.
     - `getLegacyDek(tenantId)`:
       - Valid non-expired `this.dekCache.get(tenantId)` (direct `getDek()` calls) → `hit`.
       - Before `await this.kms.getTenantDek(tenantId)` → `miss`.
     - `lookupCurrentReadDek(keyId, recordHit = true)` (strict write resolver read path):
       - When invoked for a read lookup (`recordHit = true`) and `getHeldCurrentDek(keyId)` returns a DEK → `hit`.
       - When `held` is null, emits nothing because `decryptEntityPayload` falls through to `getReadDeks` → `getOtherReadDeks`, which owns the `hit` / `coalesced` / `miss` emission.
       - Post-listing refresh in `getReadDeks` passes `recordHit = false` so a cold listing does not emit a spurious extra `hit`.
     - `getOtherReadDeks(keyId, current, options?)`:
       - When `!this.kms.isHealthy()`: emit `miss` once before returning `[]` only when `current === null && this.usesStrictWriteKeys() && options?.recordUnhealthyMiss !== false` (suppressed when called from `getStrictReadDeks` via `{ recordUnhealthyMiss: false }`, and skipped for non-strict KMS implementations with `getTenantReadDeks` where `lookupCurrentDek` already emitted the unhealthy `miss`).
       - `recordMetrics = hasReadList || current === null` (`hasReadList = typeof this.kms.getTenantReadDeks === 'function'`):
         - Fresh matching entry in `this.readDekLists.get(keyId)` → `hit` (when `recordMetrics`).
         - Matching in-flight entry in `this.inflightReadDekLists.get(keyId)` → `coalesced` (when `recordMetrics`).
         - Starting `this.listOtherReadDeks(keyId, current)` → `miss` (when `recordMetrics`).
     - Note on `getReadDeks` / `getCurrentReadDek` under strict write keys: `decryptEntityPayload` calls `currentReadDek` alone on warm reads (emitting one `hit`) and only enters `getOtherReadDeks` when `current` is absent or leaves fields unopened. Under Vault-only strict KMS (`!hasReadList`), `getOtherReadDeks` suppresses secondary-list metric emission when `current` is already held (`recordMetrics === false`), so warm direct calls to `getReadDeks` / `getCurrentReadDek` emit a single `service:hit`; under dual-key KMS (`hasReadList === true`, e.g., `vault+env-fallback`), both the held current key and the secondary read-key list cache are consulted and each consulted layer emits its own outcome.
     - `lookupStrictWriteDek(keyId, createIfMissing)`:
       - Valid DEK entry in `strictWriteDeks`, `getHeldCurrentDek(keyId)`, or remembered-absent cache entry when `!createIfMissing` → `hit`.
       - Matching in-flight entry in `inflightStrictWriteDeks` → `coalesced`.
       - Starting `resolveStrictWriteDek(keyId, createIfMissing)` → `miss`.
   - **Pure-decryption duration (`om.encryption.decrypt.duration`):**
     - Inside `decryptEntityPayload`, check `const metricsActive = isEncryptionMetricsActive()` once before decrypting.
     - Use a local `runDecryptFields(target, rules, deks)` helper that calls `this.decryptFields(target, rules, deks)` directly when `!metricsActive` (zero `performance.now()` calls) and brackets it with `performance.now()` when `metricsActive`, adding `Math.max(0, performance.now() - startedAt)` to `decryptDurationMs` and setting `decryptedAny = true`.
     - Wrap the entire post-policy decrypt section (`currentReadDek`, `getReadDeks`, `getOtherReadDeks`, and `finish()`) in a single outer `try ... finally` block that emits `recordDecryptDurationMetric(decryptDurationMs / 1_000)` exactly once whenever `metricsActive && decryptedAny`. This guarantees pass-1 synchronous `decryptFields` duration is still recorded if `getOtherReadDeks` or `finish()` throws after pass-1 crypto ran, while skipping recording on early exits where `decryptFields` never ran (encryption disabled, no encrypted fields, or no DEK).

4. **Documentation:**
   - `packages/telemetry/README.md`: add `om.encryption.dek_cache` and `om.encryption.decrypt.duration` to the built-in metrics table, and note in the second-scaled histogram buckets paragraph that `om.encryption.decrypt.duration` uses `SECONDS_HISTOGRAM_BUCKETS` (1 ms floor surfaces `>= 1 ms` spikes; sub-millisecond averages derive from `_sum / _count`).
   - `packages/shared/AGENTS.md`: add a concise note under `### Encryption` naming the two metrics and the zero-timing-when-disabled invariant while keeping `packages/shared/AGENTS.md` net-neutral or smaller under `yarn agents:check-budget`.

## 📝 Data Models

None — no database tables, columns, ORM entities, or migrations are added or modified.

## 📝 API Contracts

None (HTTP) — no HTTP endpoints, OpenAPI schemas, request/response shapes, or public `@open-mercato/shared` contract exports are changed.

- **Telemetry metric contracts (additive, opt-in via `@open-mercato/shared/lib/telemetry/runtime`):**
  - `om.encryption.dek_cache`: `counter`, unit `{lookup}`, labels `{ cache: 'service' | 'derived', outcome: 'hit' | 'miss' | 'coalesced' }` (max 6 series).
  - `om.encryption.decrypt.duration`: `histogram`, unit `s`, unlabeled (`labels: undefined`).
- **Internal TypeScript helper (`packages/shared/src/lib/encryption/metrics.ts`, all exports `@internal`):**
  - `ENCRYPTION_DEK_CACHE_METRIC`, `ENCRYPTION_DECRYPT_DURATION_METRIC`, `DekCacheLayer`, `DekCacheOutcome`, `isEncryptionMetricsActive()`, `recordDekCacheMetric(cache, outcome)`, `recordDecryptDurationMetric(durationSeconds)`, `resetEncryptionMetricsFailureGuardForTests()`.

## 📝 Edge Cases & Failure Scenarios

- **Telemetry disabled (default):** `getTelemetryRuntime()` is `undefined`. `recordTelemetryMetric` returns `false` on a single `globalThis` lookup, and `decryptEntityPayload` skips `performance.now()` completely.
- **Telemetry runtime without `recordMetric`:** `isEncryptionMetricsActive()` returns `false`, skipping `performance.now()`.
- **Throwing metric sink or logger sink:** Caught inside `metrics.ts`; reported via guarded `reportError` (`code: 'telemetry.encryption_metric_failed'`) and logged via guarded `logger.warn` once per failing metric name across all bundle copies (`globalThis[Symbol.for('@open-mercato/shared/encryption-metric-failure-guard')]`), clearing that metric name on the next successful emit so a later regression reports again. Throws from `recordMetric`, `reportError`, or `logger.warn` are swallowed so decryption and DEK lookups complete normally.
- **Non-strict `getLegacyDek` concurrency:** `getLegacyDek` does not coalesce concurrent `getTenantDek` calls, so two concurrent cold legacy reads emit two `cache="service", outcome="miss"` events; under `DerivedKmsService`, PBKDF2 coalescing is still observed as `cache="derived", outcome="coalesced"`. Service-level coalescing (`cache="service", outcome="coalesced"`) occurs in `getOtherReadDeks` and `lookupStrictWriteDek`.
- **Two-pass fallback decrypt in `decryptEntityPayload`:** When the primary DEK leaves some fields unopened and `getOtherReadDeks` returns fallback DEKs, both synchronous `decryptFields` calls are summed and emitted as one histogram point (excluding the `await this.getOtherReadDeks(...)` wait between them). If `getOtherReadDeks` or `finish()` throws after pass-1 `decryptFields` ran, the outer `try ... finally` still records the pass-1 duration.
- **Early returns (`!isTenantDataEncryptionEnabled()`, empty policy fields, missing DEK):** `decryptFields` does not execute, so no `om.encryption.decrypt.duration` point is recorded.
- **`reopenSealedUnderOtherReadKeys` (encrypt path) and `decryptCustomFieldValue`:** Not inside `decryptEntityPayload`, so neither emits `om.encryption.decrypt.duration`.
- **Expired DEK cache entry:** Treated as a miss (evicted and re-fetched), never as a hit.

## 📝 Risks & Impact Review

- **Hot-path overhead:** With telemetry off, the added cost is one `globalThis` lookup per DEK cache check and per `decryptEntityPayload`, with zero `performance.now()` calls and zero metric-point allocations (only the lightweight local `runDecryptFields` closure inside `decryptEntityPayload`). With telemetry on, per-row histogram recording is minimal; a follow-up accumulator remains straightforward if 100k-row benchmarks justify it.
- **Backward compatibility:** Strictly additive. No existing exported signatures, types, cache TTLs, error semantics, or KMS policies change (`BACKWARD_COMPATIBILITY.md` unaffected).
- **Rollback:** Reverting the commits removes the internal `metrics.ts` helper and the instrumentation calls with zero data or schema impact.

### Risk Register

| Scenario | Severity | Affected area | Mitigation | Residual risk |
|---|---|---|---|---|
| Broken telemetry `recordMetric`, `reportError`, or `logger.warn` sink throws on decryption hot path | High | `TenantDataEncryptionService`, `kms.ts` (all encrypted reads/writes) | `metrics.ts` catches all sink throws and guards nested `reportError`/`logger.warn` calls inside separate `try/catch` blocks; per-metric-name failure guard suppresses per-row error floods | Low — first failure per metric name (and per regression after recovery) is still reported and logged without impacting decryption |
| Duplicated server bundle instances in standalone apps diverge on metric-failure guard state | Medium | `@open-mercato/shared` in standalone `create-mercato-app` builds | Failure guard `Set<string>` is stored on `globalThis[Symbol.for('@open-mercato/shared/encryption-metric-failure-guard')]` and cleared via `@internal resetEncryptionMetricsFailureGuardForTests()` | Low — verified by `jest.isolateModules` cross-bundle unit test |
| High-cardinality metric labels or secret/tenant leakage into telemetry | Medium | OTLP / Prometheus / SigNoz metric backends | `om.encryption.dek_cache` restricts labels to fixed `cache` (`service`\|`derived`) × `outcome` (`hit`\|`miss`\|`coalesced`) = 6 series max; `om.encryption.decrypt.duration` is unlabeled; unit tests assert no tenant, entity, or key values appear in labels | Low — bounded by TypeScript union types and test assertions |
| Hot-path overhead when telemetry is disabled or under 100k-row encrypted list reads | Low | Read endpoints using `decryptEntityPayload` | Disabled path does one `globalThis` lookup with zero `performance.now()` calls and zero metric-point allocations; happy path checks `reportedMetricFailures.size > 0` before `Set.delete` | Low — if 100k-row telemetry-enabled benchmarks show histogram contention, a per-unit-of-work accumulator can be added without changing metric contracts |
| Double-counted DEK cache outcomes on strict/non-strict unhealthy or warm paths | Low | `om.encryption.dek_cache` accuracy | `lookupCurrentDek` defers `miss` to `getLegacyDek`; `getOtherReadDeks` restricts unhealthy `miss` to `current === null && usesStrictWriteKeys() && recordUnhealthyMiss !== false` and suppresses secondary-list metrics on Vault-only warm reads (`!hasReadList && current !== null`) | Low — pinned by unit tests across legacy, strict Vault-only, dual-key, and unhealthy modes |

## 📋 Phasing

- **Phase 1:** Implement `om.encryption.dek_cache` and `om.encryption.decrypt.duration` metrics, unit tests, documentation updates, and capability archive.

## 📋 Implementation Plan

### Phase 1: DEK cache and pure-decryption duration metrics

1. **Step 1.1 — Add internal encryption metrics helper and derived-key instrumentation:** Create `packages/shared/src/lib/encryption/metrics.ts` (using `globalThis[Symbol.for('@open-mercato/shared/encryption-metric-failure-guard')]`, `.size > 0` hot-path guard, and `@internal resetEncryptionMetricsFailureGuardForTests()`) and instrument `deriveTenantKey` in `packages/shared/src/lib/encryption/kms.ts` with `cache: 'derived'` (`hit`, `coalesced`, `miss`).
2. **Step 1.2 — Instrument `TenantDataEncryptionService` DEK caches and `decryptEntityPayload` timing:** Add `cache: 'service'` outcome metrics at the service DEK cache seams without double-counting, and add no-telemetry-guarded synchronous `decryptFields` timing inside a single outer `try ... finally` summed into one `om.encryption.decrypt.duration` sample per `decryptEntityPayload` call.
3. **Step 1.3 — Add unit tests and verify existing encryption suite:** Add `packages/shared/src/lib/encryption/__tests__/encryption-metrics.test.ts` covering cold miss → warm hit, concurrent cold coalescing (`miss` + `coalesced`), derived-key `hit`/`miss`/`coalesced`, fake-clock pure-decrypt duration excluding DB/KMS I/O (including two-pass fallback and `getOtherReadDeks` / `finish()` throws), zero `performance.now()` calls when telemetry is off, `globalThis` `Symbol.for` sharing across `jest.isolateModules`, failure → recovery → re-failure behavior, and `recordMetric` / `reportError` / `logger.warn` throw isolation. Verify all existing encryption tests pass unchanged.
4. **Step 1.4 — Update documentation:** Add both metrics to the metric catalog and histogram note in `packages/telemetry/README.md`, add a concise line under `### Encryption` in `packages/shared/AGENTS.md` without increasing the `yarn agents:check-budget` chain size, and run `yarn agents:check-budget`.
5. **Step 1.5 — Archive the Delta:** Write `.ai/specs/capabilities/tenant-data-encryption-telemetry.md` capturing the implemented capability requirements and scenarios.

## ✅ Final Compliance Report — 2026-12-10

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/shared/AGENTS.md`
- `packages/telemetry/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| Root `AGENTS.md` | Instruction budget (`yarn agents:check-budget`) | Compliant | `packages/shared/AGENTS.md` updated net-negative (-68 bytes vs baseline) |
| `packages/shared/AGENTS.md` | Zero domain dependencies; no `any`; preserve `requireWriteDek` / `runWithPinnedWriteDek` | Compliant | Imports only `@open-mercato/shared/lib/telemetry/runtime` and `../logger`; zero dependency on `@open-mercato/telemetry` or `@open-mercato/core` |
| `packages/telemetry/AGENTS.md` | Built-in metrics synced with `packages/telemetry/README.md`; low-cardinality labels; enumerated `module.reason` `code` | Compliant | Catalog updated in `packages/telemetry/README.md`; max 6 series on `om.encryption.dek_cache`, unlabeled histogram, `telemetry.encryption_metric_failed` error code |
| `packages/telemetry/AGENTS.md` | Never store cross-bundle runtime state only in a module local | Compliant | `reportedMetricFailures` uses `globalThis[Symbol.for('@open-mercato/shared/encryption-metric-failure-guard')]` |
| `packages/telemetry/AGENTS.md` | Never add suppression to `reportError` | Compliant (Documented Exception) | Deliberate hot-path metric-sink self-failure exception documented in § Architecture (Component 1) with per-metric-name recovery reset |
| `BACKWARD_COMPATIBILITY.md` | Categories 1–14 contract surfaces | Compliant | Strictly additive; `metrics.ts` is `@internal`; no public signatures, types, cache TTLs, or KMS-unavailable semantics changed |
| `.ai/specs/AGENTS.md` | Required spec sections, Risk Register, and Changelog | Compliant | Includes `Overview`, `Data Models`, `API Contracts`, structured Risk Register, `Final Compliance Report`, and `Changelog` |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Architecture matches merged implementation (`metrics.ts`, `kms.ts`, `tenantDataEncryptionService.ts`) | Pass | All cache seams, unhealthy-miss gating, Vault-only warm suppression, outer `try ... finally`, and `globalThis` guard match code |
| Metric catalog in spec matches `packages/telemetry/README.md` and `metrics.ts` | Pass | Names, kinds, units, and label domains identical |
| Data models and API contracts reflect zero schema / HTTP impact | Pass | Explicitly documented as None / additive internal & telemetry contracts |
| Risk register covers failure modes, isolation, cardinality, and overhead | Pass | 5 concrete risks with severity, affected area, mitigation, and residual risk |
| Integration test coverage | Pass (N/A) | No HTTP API or UI surfaces changed; comprehensive unit test suite covers all runtime paths |

### Non-Compliant Items

None.

### Verdict

- **Fully compliant**: Implemented and aligned with all repository rules and audit findings.

## 📝 Changelog

### 2026-12-10
- Initial specification for `om.encryption.dek_cache` and `om.encryption.decrypt.duration` metrics (PR #12189, Refs #12176).
- Implemented Phase 1 metrics, KMS/service instrumentation, unit tests, documentation updates, and `.ai/specs/capabilities/tenant-data-encryption-telemetry.md` (PR #12190, Fixes #12176).
- Follow-up hardening and spec sync (Refs #12176, #12189, #12190): moved `reportedMetricFailures` to `globalThis[Symbol.for('@open-mercato/shared/encryption-metric-failure-guard')]` with `.size > 0` hot-path guard; added unit tests for cross-bundle `globalThis` sharing, failure → recovery → re-failure, `logger.warn` throw isolation, and `getOtherReadDeks` throw pass-1 duration recording; aligned spec wording with merged implementation (`metrics.ts` exception vs `mikro.ts`, `getOtherReadDeks` unhealthy-miss narrowing and Vault-only warm suppression, outer `try ... finally`, allocation qualification, ~40 call-site occurrences); added required `Overview`, `Data Models`, `API Contracts`, structured Risk Register, `Final Compliance Report`, and `Changelog` sections.
