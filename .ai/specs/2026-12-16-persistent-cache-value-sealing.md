# Seal persistent cache entries

Status: Implemented as an opt-in fleet rollout; default `write` for fresh installs is a follow-up (see Decisions after review)
Issue: [#10179](https://github.com/open-mercato/open-mercato/issues/10179)

Extends: .ai/specs/2026-11-24-pluggable-cache-providers.md
Extends: .ai/specs/2026-10-15-cache-zstd-value-compression.md
Extends: .ai/specs/2026-12-10-tenant-encryption-dek-cache-and-decrypt-metrics.md

## TLDR

Seal cache values and logical keys before the tenant-aware service hands records to a persistent backend. Reuse existing tenant data keys and make an unavailable or unreadable cache entry a miss. Deploy compatible readers first, then cut over to sealed writes and retire the legacy plaintext store.

## Overview and Problem Statement

When enabled, the shared CRUD response cache receives decrypted data from the request path. Customer details and other read-through handlers use the same service. The tenant-aware wrapper persists a logical key alongside each entry or in a separate metadata record. A logical key can contain user input. Redis, SQLite, JSON-file storage and installed providers may retain these records after requests complete. Entries without TTL require deliberate removal. [Issue scope and decision](https://github.com/open-mercato/open-mercato/issues/10179#issuecomment-7768767040)

## Proposed Solution

Protect records once in the tenant-aware cache wrapper, before backend encoding or provider dispatch. Reuse the repository’s authenticated AES-256-GCM helpers and the tenant encryption service. [Queue payload sealing](2026-12-01-queue-payload-encryption.md) provides the rollout precedent. Cache entries are disposable, so failed opens fall through to the source and legacy records can be evicted during cutover.

### Resolved assumptions (autonomous defaults)

| Decision | Proposal | Approval needed |
| --- | --- | --- |
| Key source | Reuse existing tenant data encryption keys. The process receives access to key resolution through host wiring. | Core and CLI provide a lazy key resolver through an optional Cache service hook. |
| Activation | Deploy compatibility readers first. Make sealed-write mode an explicit deployment cutover. In that mode persistent operations without a valid tenant key miss or skip the fill. | Operator cutover accounts for legacy purge and cold-cache impact. |

### Decisions after review ([#12779](https://github.com/open-mercato/open-mercato/pull/12779#pullrequestreview-6373507609), [#12785](https://github.com/open-mercato/open-mercato/pull/12785#pullrequestreview-6373651783))

1. **Compression order: seal, then compress.** The wrapper seals first, and the backend codec (`CACHE_COMPRESSION`) compresses the stored record. Compress-then-seal would keep the JSON savings, but ciphertext length would then depend on content. A cache entry can mix caller input (search terms, filters) with tenant data, which is a compression-oracle shape for anyone who can read the store, the same reader this change defends against. Sealed records therefore compress only back to about the plaintext JSON size. The codec still recompresses sealed records: on the benchmark below it removes the ~25% base64 overhead (42.7 KB → 32.4 KB for a 50-row list) at no measurable hit cost, so it is kept rather than skipped. Memory impact: with compression off (the compose default) sealed entries are ~1.35× the legacy size; with `zstd` they are ~7× the compressed legacy size, i.e. about the uncompressed JSON size. Size Redis for that before `write` (compose default `--maxmemory 512mb` under `noeviction`, where a full store rejects writes).
2. **Global scope: explicit allowlist of non-personal global callers in the legacy format (option b).** A system-scope cache key (option a) needs its own provisioning, Vault binding and rotation story and is left as a follow-up. In `write` mode, an unscoped write whose logical key matches `CacheServiceOptions.unsealedGlobalKeyPatterns` keeps the legacy format and stays readable; every other unscoped fill is skipped (miss) and reported as `reason=unscoped`. Core wires the list in `packages/core/src/bootstrap.ts`: legal-document routing (`content:legal-documents:*`, `content:legal-document-domains:*`, public legal text), `domain_routing:*`, `sso:scim-admission:*`, `database_usage:*`, `module-config:*`, ACL caches (`rbac:*`, `customer_rbac:*`, `org-scope:*`), the tenantless super-admin sidebar `nav:sidebar:*`, custom-field definition indexes (`crud:cf-def-index:*`, `query_index:cf-defs:*`, `query_index:cf-kinds:*`), and cache-backed limits and leases whose miss would change behaviour (`inbox_ops:rate_limit:*` — without it the public inbound-webhook limiter fails open — `communication_channels:poll-lease:*`, `*:sync_akeneo:media-rejection:*`). Deliberately **not** allowlisted because they can hold personal or tenant business data: command operation records (`om:cmd-op:*`, in-memory fallback on miss), the CRUD list cache and enrichers for a tenantless super-admin (`crud:*`), web-search results (`webresearch:*`) and storefront resolution (`ecommerce:resolution:*`, store contact details). They lose persistent hits in `write` mode until a system-scope key exists. A new global caller is skipped by default; add it to the list only when its values carry no personal or tenant business data, and always when the cache entry is a limit or lease.
3. **Default mode.** This change keeps `off` as the default and does not close #10179. Proposed next step, to be confirmed in #12779: start fresh installs and single-fleet compose stacks (`docker-compose.fullapp.yml`: tenant encryption on, `CACHE_STRATEGY=redis`, CRUD cache on) in `write` when tenant data encryption is enabled — a fresh store holds no legacy entries, and an unreadable sealed entry is only a miss, unlike an unreadable sealed queue job — and flip the default for all deployments in the next minor release. The startup warning and `om.cache.sealing_issues` metric below make a misconfigured `write` deployment visible first.
4. **Performance budget.** Acceptance on a local Redis, measured by the opt-in benchmark in `packages/cache/src/__tests__/redis.performance.live.test.ts` (`OM_CACHE_SEALING_BENCHMARK=1 CACHE_REDIS_URL=…`): sealed cache-hit p95 within +1 ms of legacy for list entries up to 64 KB JSON; seal and open p95 under 0.2 ms at 64 KB; stored size at most 1.4× legacy with compression off; cold key resolution paid once per tenant and process.
5. **Observability.** `CacheServiceOptions.onSealingIssue` receives every skipped seal and failed open (`operation`, `reason`, `strategy`, and `error` only when the sealer threw) without keys, values or tenant ids. Core counts them as `om.cache.sealing_issues{operation,reason,strategy}`, reports thrown errors to `reportError` (`cache.seal_failed`, `cache.open_failed`) unthrottled, and logs at most one warning per minute per operation, reason and strategy (`unscoped` is counted only). With `write` and tenant data encryption disabled, Core logs one startup warning because every tenant fill would be skipped.

#### Measured results (2026-12-16, local Redis 7 in Docker, Apple Silicon, Node 24)

People-like list payloads; times in ms; stored bytes are the value plus metadata records.

| Entry | JSON | Compression | Legacy stored | Sealed stored | Legacy hit p50/p95 | Sealed hit p50/p95 | Seal p50/p95 | Open p50/p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Detail (1 row) | 0.7 KB | off | 1.5 KB | 2.3 KB | 0.23 / 0.32 | 0.26 / 0.39 | 0.011 / 0.014 | 0.010 / 0.014 |
| List, 50 rows | 31 KB | off | 31.8 KB | 42.7 KB | 0.28 / 0.49 | 0.46 / 0.87 | 0.023 / 0.032 | 0.022 / 0.031 |
| List, 50 rows | 31 KB | zstd | 4.7 KB | 32.4 KB | 0.24 / 0.34 | 0.47 / 0.76 | 0.023 / 0.032 | 0.022 / 0.031 |
| List, 100 rows | 62 KB | off | 62.7 KB | 83.9 KB | 0.50 / 1.12 | 0.69 / 1.47 | 0.042 / 0.057 | 0.054 / 0.168 |
| List, 100 rows | 62 KB | zstd | 8.2 KB | 63.4 KB | 0.37 / 0.51 | 0.75 / 1.31 | 0.042 / 0.057 | 0.054 / 0.168 |

Cold key resolution through `TenantDataEncryptionService` with the env-derived key: p50 62 ms, p95 69 ms (PBKDF2 derivation), once per tenant and process; the same key then serves the data path. With Vault, the first operation after a cold start or the 15-minute DEK expiry adds one Vault round trip, not measured here. Steady-state reads try the current key first and walk the other permitted read keys only when it fails; writes seal value and metadata concurrently. The sealer builds its key service lazily on first use and reuses the process KMS.

### Feasibility within the current package boundaries

The [cache wrapper](../../packages/cache/src/service.ts) has the tenant context and both record layouts. [Core bootstrap](../../packages/core/src/bootstrap.ts) owns the cache instance and tenant encryption registration. An app or worker resolver can bridge those owners, but the [post-generation maintenance path](../../packages/cli/src/lib/post-generate-invalidation.ts) also needs a resolver because it runs outside request DI. A request-only hook would leave that path unable to match encrypted logical keys. Provider-level encoding also falls short because installed providers may supply their own storage and encoding. The wrapper is the common point for protection, and the two host paths must supply the approved key access.

## Delta

### Capability: persistent-cache-value-sealing

#### ADDED Requirement: Persistent writes in sealed mode contain authenticated ciphertext

When an in-scope persistent entry has a usable tenant data key, then the backend receives versioned ciphertext for the cache value and logical key. When a usable key cannot be resolved, then the fill is skipped and the source response still succeeds.

Frozen by: Planned recording-provider and stock-backend storage regressions.

#### MODIFIED Requirement: Persistent cache read and invalidation during rollout

When an upgraded compatibility reader sees a legacy or sealed record, then it can return a valid entry in either format. When sealed-write mode is active, then a legacy entry, absent key, unknown envelope or failed authentication returns a miss. When an entry is invalidated, then tag and exact-key deletion can remove both formats without loading a DEK.

Frozen by: Planned compatibility, tenant isolation, and invalidation tests.

## Architecture

- **Cache boundary.** The wrapper applies the sealer to split records for Redis, SQLite and JSON file, and to combined records for installed providers. Treat selected providers as persistent even when they advertise local placement. The in-process memory path keeps its existing behavior. Cache continues to own storage keys, TTL, scoped tags and legacy codec handling.
- **Key resolution.** Core installs an optional per-instance sealer when constructing the cache used by the app and workers. Data-plane operations take the active tenant from `runWithCacheTenant`, never from caller-controlled key text or stored ciphertext. Resolve the writer key with `requireWriteDek(tenantId, { createIfMissing: false, secret: true })`. A null return or error skips the fill. Reads use the existing permitted read keys, with no provisioning. Use the existing process-wide caches and KMS policy. Cache owns neither KMS initialization nor a new credential. Confirm that read and write key resolution do not use the protected cache instance recursively.
- **Enumeration and maintenance.** Scoped `keys(pattern)` and `stats()` open metadata for the active tenant and omit unreadable records. Preserve exact and tag invalidation without a key. The maintenance path must scan both physical key families during the rollout. The post-generation structural purge currently scans logical keys across tenants from a CLI process without application DI. To preserve its pattern matching, the authorized maintenance path must explicitly supply the key resolver and read only canonical platform tenant identifiers from the physical scope. Verify metadata scope against the physical record before matching. Surface a sanitized maintenance failure if the sweep cannot open metadata and therefore cannot be confirmed complete. Upgrade CLI maintenance processes before enabling sealed writes.
- **Availability.** A seal or open failure affects cache operations only. Storage connection and provider initialization errors retain their existing handling. Keep established database encryption policy on the source read. Existing telemetry can record an outcome without including cache keys, values, tenant IDs, or key material.

## Data Models and Persistence Format

| Layout | Legacy records | Proposed sealed records |
| --- | --- | --- |
| Split | Value and logical-key metadata under separate physical keys | Separate versioned value and metadata keys with envelopes. The metadata body contains the logical key and expiry. |
| Combined provider | One record with value, logical key and expiry | One versioned provider record with an envelope containing those three fields. |
| Memory | In-process record | Same in-process record. |

Use an unambiguous versioned physical key family under the current tenant scope, preserving hashed identifiers and scoped tags. Use an outer envelope with a format version and ciphertext. HKDF derives a cache-specific AES key from each permitted tenant data key. The authenticated body binds the record type, format, exact physical key and tenant to the payload. On open, validate the envelope, enforce size bounds, authenticate, then verify the expected record identity and shape before interpreting it as a hit. Older binaries cannot interpret the envelope as an ordinary cache value. Disk or provider expiry metadata still has to support backend cleanup. Physical tenant prefixes, hashes, tags, expiry and ciphertext size remain observable. Deterministic hashes can reveal a guessed logical key. Keys and values still exist in application memory.

Seal both split records before writing either one. A transport failure can leave half an entry, so enumeration and deletion must tolerate either record missing and must never publish a plaintext replacement. Avoid deleting a replacement entry merely because an earlier read of the same key failed.

## API Contracts

Keep HTTP responses, `CacheStrategy`, provider registration, and provider method signatures compatible. Deployment-wide strategy selection remains under the existing settings. Any new cache service hook is optional and receives a narrow sealer interface. In sealed-write mode, `get` returns the established null miss and `has` returns false for entries that cannot be opened. Successfully opened values preserve type, expiry behavior and `returnExpired`. Exact deletion, scoped clear, and tag invalidation continue to use physical keys and scoped tags. No database schema change.

## Migration & Backward Compatibility

1. **Upgrade readers.** `CACHE_PERSISTENCE_ENCRYPTION_MODE` defaults to `off` for existing deployments. With `read-only`, upgraded readers try the matching legacy entry only when the sealed record is absent. A sealed record that fails to open is a cache miss. Writers still use the legacy format in this phase. Deploy this phase to HTTP, worker and maintenance processes. During old/new binary overlap, use only the legacy write format.
2. **Cut over writers.** Once every process that uses the target store can read sealed records and invalidate both formats, quiesce legacy writers and switch all processes using that store to `write`. This mode reads only sealed records, keeps allowlisted global entries in the legacy format, and skips other unscoped and missing-key fills. Discard the deployment’s old cache namespace or purge its legacy cache records with an operator-approved, cache-only procedure. Cover split metadata, no-TTL records, snapshots/replicas, SQLite or JSON files and backups according to deployment retention policy. The cache’s normal TTL or a mode change alone does not remove plaintext copies.
3. **Rollback.** For a binary rollback, isolate the old fleet from the sealed store. Operators who require continued at-rest protection can use existing memory settings while rolling back. Returning to read-only on a persistent store resumes legacy plaintext writes and requires a separate deployment decision. Use a fresh cache namespace to prevent sealed entries from masking later legacy fills.

New entries use the current DEK. Existing sealed entries remain usable with permitted read keys. Retired or unavailable keys turn old entries into misses and the next successful fill uses the current key. Key eviction and deletion protection follow the configured KMS and process-cache rules. Environment-derived keys and retained backup keys do not provide tenant-specific key destruction guarantees.

## Risks & Impact Review

| Risk | Mitigation | Residual risk |
| --- | --- | --- |
| Old writers leave readable plaintext | Coordinate the cutover and verify removal from every affected cache namespace. | Historical backups follow their own retention. |
| KMS outage or key loss depresses hit rates | Treat cache key resolution failures as misses, reuse existing key caches and validate load during cutover. | Database load can rise. An independent database encryption failure still follows the database policy. |
| Structural refresh fails while keys are unavailable | Preserve the key-aware maintenance path and surfaced failure. Verify invalidation across tenant scopes before enabling sealed writes. | An operator may need to rerun maintenance after key recovery. |
| Payload envelope grows beyond provider item limits | Verify bounded payloads and provider conformance using the shared cache path. | Oversized fills can reduce hit rates. |

## Implementation Plan

### Phase 1 — Characterize the boundary and add compatible reads

1. Freeze the current cache shapes, expiry and pattern invalidation with disposable fixtures. Add tests for malformed and misplaced sealed records, typed values, sealed/legacy reads and rejection of legacy in sealed-write mode.
2. Add the wrapper codec and the optional tenant sealer. Wire the approved Core and maintenance integrations. Verify raw storage for Redis, SQLite, JSON file and a recording provider, with memory and provider conformance checks.

### Phase 2 — Verify rollout and document operation

1. Exercise CRUD list and customer detail, aggregate, messages and notifications read-through paths against disposable persistent stores. Use synthetic values and query strings. Confirm a repeat hit equals the original response, key failures reload from the source, and edits invalidate both layouts. Exercise tenant isolation, key rotation, a missing split record, no-TTL eviction and provider failures.
2. Verify a staged upgrade, scoped purge and rollback with legacy fixtures. Document the cutover and retention limits in an upgrade note. Update the spec evidence and archive after deployment.

## Final Compliance Report

The implementation preserves provider methods and HTTP contracts and reuses the established tenant key policy. Runtime rollout is opt-in. Authorization to change application code does not perform the fleet cutover or delete legacy records.

Local baseline verification passed 116 existing cache tests across service, provider, codec, SQLite adapter and JSON-file concurrency suites. The two existing write-key and fallback read-key suites passed 45 tests with the Vault client mapped to workspace source. These checks cover present storage and key APIs. The proposed integration and migration still require verification.

## Changelog

- 2026-12-16 — Proposed and implemented opt-in persistent-boundary sealing with tenant key resolution and compatible maintenance.
- 2026-12-16 — Review follow-up: recorded the compression-order, global-scope, default-mode and performance decisions with benchmark results; added the global allowlist, sealing-issue reporting and the `write`-without-encryption startup warning.
