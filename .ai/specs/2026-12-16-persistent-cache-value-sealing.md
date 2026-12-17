# Seal persistent cache entries

Status: Implemented. New installs and compose stacks start in `write`; existing deployments keep `off` until they follow the rollout; the code default flips to `write` in 0.13.0 (see Decisions after review, item 3)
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

### Decisions after review ([#12779](https://github.com/open-mercato/open-mercato/pull/12779#pullrequestreview-6373507609), [#12785](https://github.com/open-mercato/open-mercato/pull/12785#pullrequestreview-6373651783), [#12785 re-review](https://github.com/open-mercato/open-mercato/pull/12785#pullrequestreview-6375377957))

This file is the single spec for persistent cache sealing; the design-only copy proposed in #12779 is superseded by it.

1. **Compression order: seal, then compress.** The wrapper seals first, and the backend codec (`CACHE_COMPRESSION`) compresses the stored record. Compress-then-seal would keep the JSON savings, but ciphertext length would then depend on content. A cache entry can mix caller input (search terms, filters) with tenant data, which is a compression-oracle shape for anyone who can read the store, the same reader this change defends against. Sealed records therefore compress only back to about the plaintext JSON size. The codec still recompresses sealed records: on the benchmark below it removes the ~25% base64 overhead (42.7 KB → 32.4 KB for a 50-row list) at no measurable hit cost, so it is kept rather than skipped. Memory impact: with compression off (the compose default) sealed entries are ~1.35× the legacy size; with `zstd` they are ~7× the compressed legacy size, i.e. about the uncompressed JSON size. Size Redis for that before `write` (compose default `--maxmemory 512mb` under `noeviction`, where a full store rejects writes).
2. **Global scope: explicit allowlist of non-personal global callers in the legacy format (option b).** A system-scope cache key (option a) needs its own provisioning, Vault binding and rotation story and is left as a follow-up. In `write` mode, an unscoped write whose logical key matches `CacheServiceOptions.unsealedGlobalKeyPatterns` keeps the legacy format and stays readable; every other unscoped fill is skipped (miss) and reported as `reason=unscoped`. Core wires the list in `packages/core/src/bootstrap.ts`: legal-document routing (`content:legal-documents:*`, `content:legal-document-domains:*`, public legal text), `domain_routing:*`, `sso:scim-admission:*`, `database_usage:*`, `module-config:*`, ACL caches (`rbac:*`, `customer_rbac:*`, `org-scope:*`), the tenantless super-admin sidebar `nav:sidebar:*`, custom-field definition indexes (`crud:cf-def-index:*`, `query_index:cf-defs:*`, `query_index:cf-kinds:*`), and cache-backed limits and leases whose miss would change behaviour (`inbox_ops:rate_limit:*` — without it the public inbound-webhook limiter fails open — and `communication_channels:poll-lease:*`). Every pattern starts with a fixed module prefix: `*` also matches `:`, and CRUD list keys embed caller-controlled query text, so a pattern starting with `*` would let a tenantless caller (super-admin or tenantless API key) steer a CRUD list key into the legacy format. The Akeneo media-rejection marker, the only former wildcard entry, is now written inside `runWithCacheTenant(tenantId)` and sealed like any tenant entry. Deliberately **not** allowlisted because they can hold personal or tenant business data: command operation records (`om:cmd-op:*`, in-memory fallback on miss), the CRUD list cache and enrichers for a tenantless super-admin (`crud:*`), web-search results (`webresearch:*`) and storefront resolution (`ecommerce:resolution:*`, store contact details). They lose persistent hits in `write` mode until a system-scope key exists. A new global caller is skipped by default; add it to the list only when its values carry no personal or tenant business data, and always when the cache entry is a limit or lease.
3. **Default mode — one plan in three steps.**
   - *New installs (this release, 0.12.0).* `apps/mercato/.env.example` and the create-app template set `CACHE_PERSISTENCE_ENCRYPTION_MODE=write`. Both already ship `CACHE_STRATEGY=sqlite` and `TENANT_DATA_ENCRYPTION=yes`, and a new store holds no legacy entries. Existing checkouts keep their own `.env`, so they stay `off`.
   - *Compose stacks (this release).* `docker-compose.fullapp.yml`, `docker-compose.fullapp.dev.yml` and their create-app copies pass `CACHE_PERSISTENCE_ENCRYPTION_MODE: ${CACHE_PERSISTENCE_ENCRYPTION_MODE:-write}` through the shared tenant-encryption environment, so app, MCP and collaboration sidecar always run the same mode. A compose stack replaces all its containers on upgrade, so there is no mixed fleet. The stack's tenant encryption defaults to on. An operator who sets `TENANT_DATA_ENCRYPTION=false` must also set `CACHE_PERSISTENCE_ENCRYPTION_MODE=off` in the `.env` next to the compose file; otherwise Core logs the startup warning and every tenant fill is skipped. An upgraded compose stack ignores its old plaintext entries (they read as misses) but still has to remove them, as the upgrade note describes.
   - *Everyone else (0.13.0).* The code default flips from `off` to `write` in the next minor release. The 0.12.0 upgrade note tells fleets that set no value to set `read-only` explicitly first if they cannot switch every process at once. #10179 stays open until that flip lands.

   An unreadable sealed entry is only a miss, unlike an unreadable sealed queue job, so starting in `write` cannot lose data. The startup warning and the `om.cache.sealing_issues` metric make a misconfigured `write` deployment visible.
4. **Performance budget.** Acceptance on a local Redis, measured by the opt-in benchmark in `packages/cache/src/__tests__/redis.performance.live.test.ts` (`OM_CACHE_SEALING_BENCHMARK=1 CACHE_REDIS_URL=…`): sealed cache-hit p95 within +1 ms of legacy for list entries up to 64 KB JSON; seal and open p95 under 0.2 ms at 64 KB; stored size with compression off at most 1 KB fixed overhead per entry plus 1.4× the legacy size (the envelope, IV, tag, base64 and the sealed metadata record cost a constant ~0.8 KB that dominates small entries); cold key resolution paid once per tenant and process. Measured against that budget: all list entries pass (1.34×), and the 1-row detail entry passes the fixed-overhead form (2.3 KB ≤ 1 + 1.4 × 1.5 KB) although its plain ratio is 1.53×. The benchmark prints numbers and does not assert the budget, and it resolves keys through a stub key service. A second opt-in benchmark, `packages/core/src/modules/customers/api/people/__tests__/cache-sealing.benchmark.pg.test.ts` (`OM_PG_INTEGRATION=1 OM_CACHE_SEALING_BENCHMARK=1`), measures end-to-end people list latency through the route and key resolution through a real Vault ([#12848](https://github.com/open-mercato/open-mercato/issues/12848)). Sealing adds no latency on the route beyond run-to-run noise, and a Vault key lookup costs ~1–2 ms once per tenant and process and again after each DEK cache expiry (results below).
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

Cold key resolution through `TenantDataEncryptionService` with the env-derived key: p50 62 ms, p95 69 ms (PBKDF2 derivation), once per tenant and process; the same key then serves the data path. With Vault, the first operation after a cold start or the 15-minute DEK expiry adds one Vault round trip, measured below. Steady-state reads try the current key first and walk the other permitted read keys only when it fails; writes seal value and metadata concurrently. The sealer builds its key service lazily on first use and reuses the process KMS.

#### End-to-end and Vault results (2026-12-17, #12848)

Measured by `cache-sealing.benchmark.pg.test.ts`: the production people list route (`GET /api/customers/people?pageSize=50`, 50 encrypted people) runs against Postgres 16, Redis 7 and a HashiCorp Vault 1.18 dev server in local Docker containers (Apple Silicon, Node 24), with tenant data encryption on, `ENABLE_CRUD_API_CACHE=true` and compression off. Auth, organization scope and DI are mocked as in the other people `.pg` suites, so Next.js routing and the auth lookup are excluded; both modes pay them equally. Modes alternate over 3 rounds; times in ms.

| Mode | Stored (list entry + metadata) | Miss p50 / p95 (n=90) | Hit p50 / p95 (n=300) |
| --- | --- | --- | --- |
| `off` | 62.1 KB | 54.8 / 62.2 | 44.3 / 49.3 |
| `write` | 79.0 KB | 54.9 / 60.1 | 44.5 / 50.2 |

The sealing cost on the route is lost in run-to-run noise: +0.3 ms p50 and +0.9 ms p95 on a hit, and no measurable difference on a miss, where the database read and row decryption dominate. Earlier runs on the same, busier machine gave hit p50 45.8 (`off`) / 46.4 (`write`) and 44.9 / 44.8, and miss p50 56.7 / 55.2 and 58.4 / 60.8 (with noisier p95 values on the busy machine, so only the p50 deltas are meaningful at this sample size). A hit still costs ~45 ms because the people route's `afterList` hook re-reads and decrypts the listed entities and profiles on every request, cached or not. That cost is independent of sealing.

First sealed cache operation through the same Vault, 15 fresh processes per operation (new ORM, KMS and key caches, Redis already connected). The 15-minute `get` and `set` cases each advance the clock past `DEFAULT_VAULT_DEK_TTL_MS` in a separate warm process so both hit Vault:

| Case | p50 / p95 |
| --- | --- |
| Cold start, first `get` (sealed hit) | 1.6 / 2.4 |
| Cold start, first `set` | 2.4 / 3.0 |
| Warm `get`, same process | 0.4 / 0.7 |
| After DEK cache expiry, first `get` | 1.4 / 2.4 |
| After DEK cache expiry, first `set` | 2.1 / 2.9 |

A local Vault round trip adds ~1–2 ms at p50, paid once per tenant and process and again after each expiry. A remote Vault adds its network round trip to these figures once per tenant every 15 minutes, which the budget's once-per-tenant-and-process rule allows.

### Feasibility within the current package boundaries

The [cache wrapper](../../packages/cache/src/service.ts) has the tenant context and both record layouts. [Core bootstrap](../../packages/core/src/bootstrap.ts) owns the cache instance and tenant encryption registration. An app or worker resolver can bridge those owners, but the [post-generation maintenance path](../../packages/cli/src/lib/post-generate-invalidation.ts) also needs a resolver because it runs outside request DI. A request-only hook would leave that path unable to match encrypted logical keys. Provider-level encoding also falls short because installed providers may supply their own storage and encoding. The wrapper is the common point for protection, and the two host paths must supply the approved key access.

## Delta

### Capability: persistent-cache-value-sealing

#### ADDED Requirement: Persistent writes in sealed mode contain authenticated ciphertext

When an in-scope persistent entry has a usable tenant data key, then the backend receives versioned ciphertext for the cache value and logical key. When a usable key cannot be resolved, then the fill is skipped and the source response still succeeds.

Frozen by: `packages/cache/src/__tests__/persistent-record-sealing.test.ts` (JSON-file, SQLite and a recording provider assert that raw storage holds neither the logical key nor the value, and that a record copied to another physical key does not open), `packages/shared/src/lib/crud/__tests__/crud-factory.redis.live.test.ts` (live Redis, both compression settings) and `packages/core/src/__tests__/cache-record-sealing-bootstrap.test.ts` (Core wiring, skipped fills and the global allowlist).

#### MODIFIED Requirement: Persistent cache read and invalidation during rollout

When an upgraded compatibility reader sees a legacy or sealed record, then it can return a valid entry in either format. When sealed-write mode is active, then a legacy entry, absent key, unknown envelope or failed authentication returns a miss. When an entry is invalidated, then tag and exact-key deletion can remove both formats without loading a DEK.

Frozen by: `persistent-record-sealing.test.ts` (legacy and sealed reads in `read-only`, `has`/`keys`/`stats` across both layouts, legacy ignored in `write`, tag invalidation without a key, structural purge with and without keys, key rotation, tenant scopes) and `packages/cli/src/lib/__tests__/post-generate-invalidation.test.ts` (the bootstrap-free `yarn generate` key resolver).

## Architecture

- **Cache boundary.** The wrapper applies the sealer to split records for Redis, SQLite and JSON file, and to combined records for installed providers. Treat selected providers as persistent even when they advertise local placement. The in-process memory path keeps its existing behavior. Cache continues to own storage keys, TTL, scoped tags and legacy codec handling.
- **Key resolution.** Core installs a per-instance sealer (`createTenantCacheRecordSealer`, `packages/shared/src/lib/cache/tenant-record-sealer.ts`) when it constructs the cache used by the app and workers. Data-plane operations take the active tenant from `runWithCacheTenant`, never from caller-controlled key text or stored ciphertext. The writer key comes from `requireWriteDek(tenantId, { createIfMissing: false, secret: true })`; a null return or error skips the fill. Reads try the current read key, then the other permitted read keys, with no provisioning. The sealer reuses the process-wide key caches and KMS policy and builds its key service lazily; Cache owns neither KMS initialization nor a credential, and key resolution does not go through the protected cache instance.
- **Enumeration and maintenance.** Scoped `keys(pattern)` and `stats()` open metadata for the active tenant and omit unreadable records. Exact and tag invalidation work without a key. The structural purge after `yarn generate` scans both physical key families in every mode. `generate` runs without application bootstrap, so its key resolver (`packages/cli/src/lib/post-generate-invalidation.ts`) prepares the KMS driver, loads the generated ORM entities and registers them before opening the ORM; it does so lazily, only when the sweep meets a sealed record. The sweep reads the tenant only from the canonical physical scope and verifies the physical key bound inside the record before matching. A sealed record the sweep cannot open (key unavailable, retired or tampered) is deleted rather than kept: its logical key is unknown, so it may be a stale navigation entry, and dropping a cache entry only costs a refill. The sweep therefore always completes; during a key outage it degrades to clearing every sealed entry.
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
| Structural refresh cannot open sealed records (keys unavailable) | The sweep deletes every sealed record it cannot open, so no stale navigation entry survives; with keys available it deletes only matching entries. | During a key outage `yarn generate` clears all sealed entries, and the following requests refill them from the database. |
| Payload envelope grows beyond provider item limits | Verify bounded payloads and provider conformance using the shared cache path. | Oversized fills can reduce hit rates. |
| Sealed entries fill Redis | Sealed entries are ~1.35× the legacy size with compression off and ~7× the compressed legacy size with `zstd` (e.g. 4.7 → 32.4 KB for a 50-row list). In compose the same Redis (`--maxmemory 512mb`, `noeviction`) also backs document collaboration (`REDIS_URL`) and the queue when configured, so a full store rejects writes beyond the cache. Size `maxmemory` before `write`, set `CACHE_TTL` so entries expire, or give the cache its own Redis. | A store sized for compressed legacy entries can fill after the cutover; monitor Redis memory. |

## Implementation

### Phase 1 — Boundary and compatible reads (shipped in #12785)

1. Tests in `persistent-record-sealing.test.ts` cover malformed and misplaced sealed records, typed values, sealed and legacy reads, and legacy entries ignored in `write`.
2. The wrapper codec (`packages/cache/src/record-sealing.ts`, `service.ts`) and the tenant sealer are wired into Core bootstrap and the `yarn generate` purge. Raw storage is checked for SQLite, JSON file, a recording provider and live Redis.

### Phase 2 — Rollout (shipped in #12785, except the 0.13.0 default flip)

1. The live Redis CRUD suite (`crud-factory.redis.live.test.ts`) runs list reads through sealed entries under both compression settings and checks invalidation. Key rotation, tenant scopes and structural purge are covered in the cache suite.
2. The upgrade note documents the staged rollout, legacy cleanup and rollback. New installs and compose stacks start in `write`. End-to-end CRUD latency and Vault cold-start key resolution are measured (#12848, results above). Still to do: flip the code default in 0.13.0 (#10179), then archive this spec.
3. If lazy initialization of the key service fails, cache operations share the failure for one second before retrying. Reads with unavailable keys report `key_unavailable` (#12846). New ciphertext envelopes use a version marker and a random 32-byte HKDF salt for each record (#12847). The physical key format stays the same, so cache invalidation works across both ciphertext versions. Readers accept the original unsalted envelopes until they expire. During a mixed-version rollout, older readers treat newer ciphertext as a miss.

## Final Compliance Report

The implementation preserves provider methods and HTTP contracts and reuses the established tenant key policy. Runtime rollout is opt-in. Authorization to change application code does not perform the fleet cutover or delete legacy records.

The cache, Core bootstrap, CLI and Akeneo importer suites listed under the requirements pass, as do the live Redis CRUD tests. The two opt-in benchmarks supply the measurements above, including people list latency through the route and Vault key resolution (#12848). Not covered: Next.js routing and auth on top of the route handler, and a remote Vault's network latency.

## Changelog

- 2026-12-16 — Proposed and implemented opt-in persistent-boundary sealing with tenant key resolution and compatible maintenance.
- 2026-12-16 — Review follow-up: recorded the compression-order, global-scope, default-mode and performance decisions with benchmark results; added the global allowlist, sealing-issue reporting and the `write`-without-encryption startup warning.
- 2026-12-16 — Re-review follow-up: the `yarn generate` purge registers the generated entities before resolving keys and drops sealed records it cannot open instead of aborting; the Akeneo media-rejection marker is tenant-scoped and the last wildcard allowlist pattern is gone; new installs and compose stacks start in `write` and the code default flips in 0.13.0; budget restated as fixed overhead plus ratio; Risks table gains Redis growth; requirement evidence and implementation text describe the shipped code.
- 2026-12-17 — Added key-service retry backoff, distinct read-outage telemetry and per-record HKDF salt with compatible reads.
- 2026-12-17 — Measured end-to-end people list latency through the route (miss and hit, `off` vs `write`) and Vault cold-start and DEK-expiry key resolution with a new opt-in benchmark (#12848).
