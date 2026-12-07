# Encryption maintenance hardening

Status: Implemented; independent security re-review pending

## TLDR and problem

Encryption maintenance must not overwrite concurrent edits, miss organizations governed by a global fallback, or retire policies while ciphertext remains. Secrets passed as argv also remain visible in process listings.

## Solution and architecture

Pin tenant/organization scope and compare original column values in each SQL update and fail on a mismatch. Discover global-policy scopes from actual rows, respecting explicit organization policies. Null-organization rows use the aggregate field union from the tenant and organization maps, matching the encryption service; concrete organization scopes use their exact policy or tenant fallback. Read a fallback policy for an organization-only run but never retire the tenant-wide policy from that partial run.

Retirement requires an explicit tenant-scoped offline-maintenance confirmation. A transaction takes database table locks for policies and selected entity tables, refreshes and compares selected policies, scans protected fields again using primary-key keyset batches bounded by --batch-size, and retires exact validated policy IDs only after the sweep is clean. Operators stop all writers before the command and restart every replica before resuming writes.

## Migration & Backward Compatibility

No schema, ciphertext-format, route, key derivation or ordinary-write changes. Existing `--old-key`/`--oldKey` options of `entities rotate-encryption-key` and `auth rotate-encryption-key` are deprecated; the unsafe compatibility bridge remains available through explicit `--allow-unsafe-old-key`. Prefer `TENANT_DATA_ENCRYPTION_OLD_KEY`; no removal date is scheduled. Existing policy-retirement scripts must add `--confirm-offline-maintenance <tenantUuid>` after arranging an actual writer outage. These safety gates intentionally reject unacknowledged risky invocations. Operator and script migration is documented in UPGRADE_NOTES.md.

## Coverage

Unit tests exercise compare-and-swap failures in rotation and decryption, fallback scopes without organization policy rows, organization-only fallback preservation, residual ciphertext at final sweep, explicit unsafe argv bridge (for both `entities` and `auth rotate-encryption-key`), and refusal of online retirement without operator confirmation. Existing CLI redaction, metadata preflight, malformed payload, key failure and dry-run cases remain covered. A self-contained PostgreSQL integration fixture covers multi-organization/global fallback retirement, organization-only fallback preservation, compare-and-swap against an actual concurrent write, and rollback when ciphertext reappears before the locked sweep. Run it with `OM_PG_INTEGRATION=1` and `OM_ENCRYPTION_MAINTENANCE_TEST_DATABASE_URL` pointed at an isolated test database; it creates and removes unique schemas. All eight PostgreSQL scenarios passed locally, including a row moved to another tenant/organization between read and CAS and null-organization aggregate fields declared only by an organization map.

Strict decryption returns empty plaintext only after AES-GCM authentication with the supplied key. Both structural helpers recognize the existing v1 empty plaintext envelope. Strict decryption still rejects nonempty ciphertext text that decodes to zero bytes. AES tests cover empty and nonempty round trips, wrong keys, modified tags and malformed envelopes. A CLI regression decrypts an empty value followed by a nonempty value in the same maintenance batch.

## Risks and unsupported online use

Offline confirmation is operator attestation, not proof that every external process has stopped. Table locks protect the final sweep and policy update but cannot stop a payload encrypted under cached policy before lock acquisition from being written after commit. The installed MikroORM UnitOfWork dispatches onFlush before starting its implicit transaction; the encryption subscriber therefore cannot simply take a transaction-scoped shared lock through ordinary flushes. Safe online retirement needs a reviewed shared writer protocol spanning policy resolution, encryption and actual SQL persistence across ORM and raw writes. This change does not claim that guarantee. The selected contract is offline-only: explicit tenant confirmation requires stopping every writer and restarting replicas before resuming. Online policy retirement remains unsupported; independent review must assess this documented limitation.

## Lookup pepper rotation (#10177)

Persisted lookups include the digest for `LOOKUP_HASH_OLD_PEPPER` when configured, including execution principals, customer account seeding, SSO email linking and SCIM provisioning. New writes retain the existing current-pepper precedence and digest format. `entities rehash-lookups` requires an explicit new `LOOKUP_HASH_PEPPER` and either a tenant UUID or `--tenantless`. It walks registered and effective live lookup maps in primary-key batches, reads encrypted sources with the corresponding existing tenant or system key, and verifies each stored digest against its source before rehashing. Each write compares the original tenant, organization, source and hash. An error may leave completed rows on the new pepper, so keep both read candidates available and retry the same scope. The command leaves null hashes as-is and the preview only reads.

The operator runbook covers a rolling deployment with both read candidates available before any writer switches peppers. Pause writes that assign lookup hashes during the cutover to keep existing unique indexes effective for concurrent creates. The PostgreSQL regression exercises staff email lookup and password verification with an old hash, the new lookup after dropping the old pepper, tenant and tenantless isolation, multiple batches, preview, retry, and concurrent source updates. No HTTP or database schema changes are needed.

## Changelog

- 2026-12-07: Include inner-only integration credential envelopes in the active scoped-map preflight, refusing absent, deleted, inactive, wrong-field and wrong-scope coverage before writes. An optional maintenance-reader row filter now applies the web-search storage predicate to both size checks and every keyset page; existing callers retain their scope and paging behavior. PostgreSQL coverage also excludes oversized unrelated module settings from rotation and verification. The system-scope CLI approval remains a separate unresolved decision.
- 2026-12-06: Filter only known stock map entries outside tenant rotation coverage, preserving errors for unsupported custom maps. Rotate the mapped integration credential envelope with the same tenant-scoped compare-and-swap used for other fields, and verify both layers on the protected path. Report the entity and vector reindex commands without writing projections during rotation (#11662). PostgreSQL fixtures cover persisted stock maps, mixed credential keys, an inner-only envelope, exact JSON, dry run and tenant isolation.
- 2026-11-27: Accept authenticated empty plaintext in strict AES decryption and both structural envelope checks; add negative crypto cases and maintenance batch coverage (#10849).

- 2026-11-21: Add lookup-pepper transition reads and tenant-scoped rehashing with an explicit tenantless sweep (#10177).
- 2026-11-18: Extend compare-and-swap protection to auth email rotation and initial encryption (#9538). Pin the user ID, tenant, organization, original email and null-safe lookup hash in each update; abort on a conflict without overwriting that row. Earlier successful rows remain updated if a later row conflicts. Unit and isolated PostgreSQL regressions cover email/hash changes, moved scopes, deletion, null hashes and dry runs. Command flags, configuration and ciphertext formats remain unchanged.
- 2026-11-14: Apply the same previous-key gate to `auth rotate-encryption-key`: read `TENANT_DATA_ENCRYPTION_OLD_KEY`, refuse argv key material without `--allow-unsafe-old-key`, an empty `--old-key`, an empty or whitespace-only `TENANT_DATA_ENCRYPTION_OLD_KEY`, and an argv value that differs from the environment.
- 2026-11-02: Carry the reviewed maintenance safety fixes forward to main while preserving custom-document rotation; add CAS updates, accurate policy scope discovery, offline confirmation, protected final sweep, and explicit unsafe argv bridge. Document the selected offline-only contract and unsupported online coordination; validate eight real PostgreSQL maintenance scenarios, including a non-null lookup hash selected before CAS and safely cleared, and residual ciphertext beyond the first bounded final-sweep page.

- 2026-12-06: Entity rotation covers standalone custom-field ciphertext, API-key session ciphertext, and web-search adapter configuration. A deployment-wide rotation also covers declared system mappings with their own key IDs. Scope, compare-and-swap readback, and the Enterprise target-only verification remain in force. Known mapped columns with ciphertext and without an active tenant policy fail preflight for manual repair.
