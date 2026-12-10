# DEK Cache Hit/Miss and Pure-Decryption Duration Metrics for Tenant Data Encryption

Extends: .ai/specs/2026-04-29-telemetry-and-otel.md
Extends: .ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md

## 📝 TLDR

Operators and performance engineers currently have no telemetry visibility into tenant data encryption on read hot paths—only error reporting (`reportTelemetryError`) exists. This proposal adds two low-cardinality opt-in metrics via the shared telemetry runtime bridge (`recordTelemetryMetric`): `om.encryption.dek_cache` (counter for DEK cache `hit` / `miss` / `coalesced` across the service cache and derived-key cache) and `om.encryption.decrypt.duration` (histogram in seconds measuring pure synchronous AES-GCM field decryption inside `decryptEntityPayload`). Both metrics will be no-ops with zero timing calls when telemetry is disabled, and will not alter encryption, caching, or KMS-unavailable behavior.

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

- **Instrument `TenantDataEncryptionService` and `deriveTenantKey`, not `find.ts`:** Most reads decrypt inside MikroORM subscriber hooks (`onLoad` / `afterFind`), while `decryptEntitiesWithFallbackScope` in `find.ts` is only a fallback second pass. Instrumenting `TenantDataEncryptionService` covers all ~20 `decryptEntityPayload` call sites uniformly.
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

1. **Internal helper (`packages/shared/src/lib/encryption/metrics.ts`, new):**
   - Exports `@internal`-annotated metric name constants (`om.encryption.dek_cache`, `om.encryption.decrypt.duration`), `isEncryptionMetricsActive()` (`Boolean(getTelemetryRuntime()?.recordMetric)`), `recordDekCacheMetric(cache, outcome)`, and `recordDecryptDurationMetric(durationSeconds)` (not part of the public `@open-mercato/shared` contract).
   - Wraps `recordTelemetryMetric(...)` inside `try { ... } catch (err) { ... }` with a process-level warn-once handler (matching `packages/shared/src/lib/db/mikro.ts`) that reports once through guarded `getTelemetryRuntime()?.reportError(err, { module: 'telemetry', code: 'telemetry.encryption_metric_failed', attributes: { metric } })` and logs a single `logger.warn` so broken sinks remain diagnosable without breaking encryption hot paths or flooding per-row telemetry.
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
     - `lookupCurrentReadDek(keyId)` (strict write resolver read path):
       - When invoked for a read lookup (`recordHit = true`) and `getHeldCurrentDek(keyId)` returns a DEK → `hit`.
       - When `held` is null, emits nothing because `decryptEntityPayload` falls through to `getReadDeks` → `getOtherReadDeks`, which owns the `hit` / `coalesced` / `miss` emission.
       - Post-listing refresh in `getReadDeks` passes `recordHit = false` so a cold listing does not emit a spurious extra `hit`.
     - `getOtherReadDeks(keyId, current)`:
       - When `!this.kms.isHealthy()`: if `current === null` and the KMS uses strict write keys or `getTenantReadDeks`, emit `miss` once before returning `[]` so cold reads during a Vault outage still surface cache misses (matching `lookupCurrentDek`).
       - Fresh matching entry in `this.readDekLists.get(keyId)` → `hit`.
       - Matching in-flight entry in `this.inflightReadDekLists.get(keyId)` → `coalesced`.
       - Starting `this.listOtherReadDeks(keyId, current)` → `miss`.
     - Note on `getReadDeks` / `getCurrentReadDek` under strict write keys: `decryptEntityPayload` calls `currentReadDek` alone on warm reads (emitting one `hit`) and only enters `getOtherReadDeks` when `current` is absent or leaves fields unopened. Direct callers of `getReadDeks` / strict `getCurrentReadDek` consult both the held current key and the secondary read-key list cache, so each cache consultation emits its own outcome.
     - `lookupStrictWriteDek(keyId, createIfMissing)`:
       - Valid DEK entry in `strictWriteDeks`, `getHeldCurrentDek(keyId)`, or remembered-absent cache entry when `!createIfMissing` → `hit`.
       - Matching in-flight entry in `inflightStrictWriteDeks` → `coalesced`.
       - Starting `resolveStrictWriteDek(keyId, createIfMissing)` → `miss`.
   - **Pure-decryption duration (`om.encryption.decrypt.duration`):**
     - Inside `decryptEntityPayload`, check `const metricsActive = isEncryptionMetricsActive()` once before decrypting.
     - Use a local `runDecryptFields(target, rules, deks)` helper that calls `this.decryptFields(target, rules, deks)` directly when `!metricsActive` (zero `performance.now()` calls) and brackets it with `performance.now()` when `metricsActive`, adding `Math.max(0, performance.now() - startedAt)` to `decryptDurationMs` and setting `decryptedAny = true`.
     - Record `recordDecryptDurationMetric(decryptDurationMs / 1000)` exactly once before returning (and in `finally` if `finish()` throws `EncryptionUnavailableError` after crypto ran). Skip recording on early exits where `decryptFields` never ran (encryption disabled, no encrypted fields, or no DEK).

4. **Documentation:**
   - `packages/telemetry/README.md`: add `om.encryption.dek_cache` and `om.encryption.decrypt.duration` to the built-in metrics table, and note in the second-scaled histogram buckets paragraph that `om.encryption.decrypt.duration` uses `SECONDS_HISTOGRAM_BUCKETS` (1 ms floor surfaces `>= 1 ms` spikes; sub-millisecond averages derive from `_sum / _count`).
   - `packages/shared/AGENTS.md`: add a concise note under `### Encryption` naming the two metrics and the zero-timing-when-disabled invariant.

## 📝 Edge Cases & Failure Scenarios

- **Telemetry disabled (default):** `getTelemetryRuntime()` is `undefined`. `recordTelemetryMetric` returns `false` on a single `globalThis` lookup, and `decryptEntityPayload` skips `performance.now()` completely.
- **Telemetry runtime without `recordMetric`:** `isEncryptionMetricsActive()` returns `false`, skipping `performance.now()`.
- **Throwing metric sink:** Caught inside `metrics.ts`; reported and logged once per process (guarded against recursive throws), while decryption and DEK lookups complete normally.
- **Non-strict `getLegacyDek` concurrency:** `getLegacyDek` does not coalesce concurrent `getTenantDek` calls, so two concurrent cold legacy reads emit two `cache="service", outcome="miss"` events; under `DerivedKmsService`, PBKDF2 coalescing is still observed as `cache="derived", outcome="coalesced"`. Service-level coalescing (`cache="service", outcome="coalesced"`) occurs in `getOtherReadDeks` and `lookupStrictWriteDek`.
- **Two-pass fallback decrypt in `decryptEntityPayload`:** When the primary DEK leaves some fields unopened and `getOtherReadDeks` returns fallback DEKs, both synchronous `decryptFields` calls are summed and emitted as one histogram point (excluding the `await this.getOtherReadDeks(...)` wait between them).
- **Early returns (`!isTenantDataEncryptionEnabled()`, empty policy fields, missing DEK):** `decryptFields` does not execute, so no `om.encryption.decrypt.duration` point is recorded.
- **`reopenSealedUnderOtherReadKeys` (encrypt path) and `decryptCustomFieldValue`:** Not inside `decryptEntityPayload`, so neither emits `om.encryption.decrypt.duration`.
- **Expired DEK cache entry:** Treated as a miss (evicted and re-fetched), never as a hit.

## 📝 Risks & Impact Review

- **Hot-path overhead:** With telemetry off, the added cost is one `globalThis` lookup per DEK cache check and per `decryptEntityPayload`, with zero `performance.now()` calls or object allocations. With telemetry on, per-row histogram recording is minimal; a follow-up accumulator remains straightforward if 100k-row benchmarks justify it.
- **Backward compatibility:** Strictly additive. No existing exported signatures, types, cache TTLs, error semantics, or KMS policies change (`BACKWARD_COMPATIBILITY.md` unaffected).
- **Rollback:** Reverting the commits removes the internal `metrics.ts` helper and the instrumentation calls with zero data or schema impact.

## 📋 Phasing

- **Phase 1:** Implement `om.encryption.dek_cache` and `om.encryption.decrypt.duration` metrics, unit tests, documentation updates, and capability archive.

## 📋 Implementation Plan

### Phase 1: DEK cache and pure-decryption duration metrics

1. **Step 1.1 — Add internal encryption metrics helper and derived-key instrumentation:** Create `packages/shared/src/lib/encryption/metrics.ts` and instrument `deriveTenantKey` in `packages/shared/src/lib/encryption/kms.ts` with `cache: 'derived'` (`hit`, `coalesced`, `miss`).
2. **Step 1.2 — Instrument `TenantDataEncryptionService` DEK caches and `decryptEntityPayload` timing:** Add `cache: 'service'` outcome metrics at the service DEK cache seams without double-counting, and add no-telemetry-guarded synchronous `decryptFields` timing summed into one `om.encryption.decrypt.duration` sample per `decryptEntityPayload` call.
3. **Step 1.3 — Add unit tests and verify existing encryption suite:** Add `packages/shared/src/lib/encryption/__tests__/encryption-metrics.test.ts` covering cold miss → warm hit, concurrent cold coalescing (`miss` + `coalesced`), derived-key `hit`/`miss`/`coalesced`, fake-clock pure-decrypt duration excluding DB/KMS I/O (including two-pass fallback), zero `performance.now()` calls when telemetry is off, and throwing metric sink fault isolation. Verify all existing encryption tests pass unchanged.
4. **Step 1.4 — Update documentation:** Add both metrics to the metric catalog and histogram note in `packages/telemetry/README.md`, add a concise line under `### Encryption` in `packages/shared/AGENTS.md`, and run `yarn agents:check-budget`.
5. **Step 1.5 — Archive the Delta:** Write `.ai/specs/capabilities/tenant-data-encryption-telemetry.md` capturing the implemented capability requirements and scenarios.
