# Execution Plan: DEK Cache Hit/Miss and Pure-Decryption Duration Metrics

Source doc: .ai/specs/2026-12-10-tenant-encryption-dek-cache-and-decrypt-metrics.md
Issue: #12176
Spec PR: #12189
Engine: om-auto-create-pr (steps: 5, --loop: no)

## Goal

Instrument tenant data encryption DEK cache lookups (`om.encryption.dek_cache`) and pure synchronous AES-GCM field decryption duration (`om.encryption.decrypt.duration`) via the shared telemetry runtime bridge, with zero timing overhead when telemetry is disabled, full unit-test coverage, documentation updates, and capability Delta archival.

## Scope

- `packages/shared/src/lib/encryption/metrics.ts` (new `@internal` helper)
- `packages/shared/src/lib/encryption/kms.ts` (`deriveTenantKey` `cache=derived` outcomes)
- `packages/shared/src/lib/encryption/tenantDataEncryptionService.ts` (`cache=service` outcomes across service DEK caches and summed synchronous `decryptFields` timing inside `decryptEntityPayload`)
- `packages/shared/src/lib/encryption/__tests__/encryption-metrics.test.ts` (unit tests for every metric, fast path, and fault-isolation scenario)
- `packages/telemetry/README.md` and `packages/shared/AGENTS.md`
- `.ai/specs/capabilities/tenant-data-encryption-telemetry.md` (capability Delta archive)

## Non-goals

- No tenant IDs, organization IDs, key IDs, or entity IDs in metric labels.
- No timing around `em.find`, policy SQL queries, KMS/Vault I/O, or `decryptCustomFieldValue`.
- No changes to encryption behavior, cache TTLs, coalescing behavior, `OtlpProvider` bucket boundaries, or `@open-mercato/kms-driver-vault`.

## Implementation Plan

### Phase 1: DEK cache and pure-decryption duration metrics

1. **1.1 Add internal encryption metrics helper and derived-key instrumentation**
   Create `packages/shared/src/lib/encryption/metrics.ts` and instrument `deriveTenantKey` in `packages/shared/src/lib/encryption/kms.ts` (`cache=derived`: `hit`, `coalesced`, `miss`).
2. **1.2 Instrument TenantDataEncryptionService DEK caches and decryptEntityPayload timing**
   Emit `cache=service` (`hit`, `coalesced`, `miss`) across `TenantDataEncryptionService` DEK cache lookups without double-counting, and measure summed synchronous `decryptFields` duration inside `decryptEntityPayload` with zero `performance.now()` calls when telemetry is off.
3. **1.3 Add unit tests and verify existing encryption suite**
   Add `packages/shared/src/lib/encryption/__tests__/encryption-metrics.test.ts` covering all required scenarios and verify existing encryption tests pass unchanged.
4. **1.4 Update telemetry and shared encryption docs**
   Update `packages/telemetry/README.md` metric catalog + histogram note and `packages/shared/AGENTS.md` Encryption section; check `yarn agents:check-budget`.
5. **1.5 Archive capability Delta**
   Write `.ai/specs/capabilities/tenant-data-encryption-telemetry.md` from the spec's Delta section.

## Risks

- Hot-path overhead when telemetry is disabled: mitigated by gating `performance.now()` on `isEncryptionMetricsActive()` (`Boolean(getTelemetryRuntime()?.recordMetric)`).
- Double-counting on multi-layer service DEK lookups (`lookupCurrentDek` → `getLegacyDek`, `getReadDeks` post-listing sync): mitigated by clear ownership of each cache check and unit test assertions on exact emitted metric lists.
- Throwing metric sinks breaking decryption: mitigated by `try/catch` + once-throttled guarded `reportError` and `logger.warn`.

## Progress

PR: #12190

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: DEK cache and pure-decryption duration metrics

- [x] 1.1 Add internal encryption metrics helper and derived-key instrumentation — daed566c62
- [x] 1.2 Instrument TenantDataEncryptionService DEK caches and decryptEntityPayload timing — f432218a63
- [x] 1.3 Add unit tests and verify existing encryption suite — 6edda0dbdc
- [x] 1.4 Update telemetry and shared encryption docs — 307af6a7db
- [x] 1.5 Archive capability Delta — 6f3de55a48
