# Capability: tenant-data-encryption-telemetry

Allows operators and performance engineers to separate DEK cache/KMS lookup overhead from pure AES-GCM decryption CPU time on tenant data encryption hot paths using opt-in low-cardinality telemetry metrics.

## Requirement: DEK cache outcome counter
The system SHALL emit counter increments on `om.encryption.dek_cache` (unit `{lookup}`) with low-cardinality labels `cache` (`service` or `derived`) and `outcome` (`hit`, `miss`, or `coalesced`) when a telemetry runtime with metric recording is active.

### Scenario: Cold then warm service DEK lookup on decrypt
- WHEN telemetry metrics are active and `decryptEntityPayload` runs for a tenant whose DEK is not cached, followed by a second decrypt for the same tenant within TTL
- THEN the first lookup emits `om.encryption.dek_cache{cache="service",outcome="miss"}` and the second lookup emits `om.encryption.dek_cache{cache="service",outcome="hit"}`

### Scenario: Concurrent cold service DEK lookups coalesce
- WHEN telemetry metrics are active and two concurrent cold reads share an in-flight service DEK lookup on a coalescing service path (`getOtherReadDeks` / `lookupStrictWriteDek`, such as Vault-backed resolution) for the same tenant
- THEN one lookup emits `om.encryption.dek_cache{cache="service",outcome="miss"}` and the joining lookup emits `om.encryption.dek_cache{cache="service",outcome="coalesced"}`

### Scenario: Derived env-key cache lookup outcomes
- WHEN telemetry metrics are active and `deriveTenantKey` handles a cold derivation, a concurrent derivation for the same root and tenant, and a subsequent warm lookup within TTL
- THEN it emits `om.encryption.dek_cache` with `cache="derived"` and `outcome` values `miss`, `coalesced`, and `hit` respectively

Source: .ai/specs/2026-12-10-tenant-encryption-dek-cache-and-decrypt-metrics.md

## Requirement: Pure-decryption duration histogram
The system SHALL emit one histogram sample in seconds on `om.encryption.decrypt.duration` (unit `s`, no labels) per `decryptEntityPayload` invocation that executes `decryptFields`, measuring only synchronous `decryptFields` execution time and excluding policy DB and KMS/Vault I/O.

### Scenario: Pure decryption time excludes KMS and DB wait
- WHEN telemetry metrics are active and `decryptEntityPayload` incurs delayed policy lookup and KMS key resolution before executing `decryptFields` (including optional fallback-key retry)
- THEN `om.encryption.decrypt.duration` is recorded once with the summed synchronous `decryptFields` duration in seconds, excluding policy and KMS wait time

### Scenario: No timing calls when telemetry is disabled
- WHEN no telemetry runtime (or no `recordMetric` sink) is registered
- THEN `decryptEntityPayload` performs no `performance.now()` calls and records no metrics

Source: .ai/specs/2026-12-10-tenant-encryption-dek-cache-and-decrypt-metrics.md

## Requirement: Metric sink fault isolation
The system SHALL isolate encryption and key-lookup paths from throwing telemetry metric sinks.

### Scenario: Throwing metric sink does not break decryption or key lookups
- WHEN the registered telemetry runtime's `recordMetric` throws an error
- THEN DEK lookup and `decryptEntityPayload` still return the expected decrypted result without throwing

Source: .ai/specs/2026-12-10-tenant-encryption-dek-cache-and-decrypt-metrics.md
