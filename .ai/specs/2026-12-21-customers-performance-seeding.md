# Deterministic CRM performance fixtures

## Summary

`mercato customers seed-perf` creates repeatable CRM datasets in dedicated performance-test organizations. It emits a manifest and a search catalog so benchmark runs can verify their inputs.

## Problem

Example data is too small for CRM performance tests. Teams need repeatable volumes, relationships, and activity distributions, including when tenant encryption is enabled.

## Implementation

- Built on the shared `@open-mercato/shared/lib/perfSeed` infrastructure kit (`sha256` + `mulberry32` PRNG, deterministic UUIDv5 `seedRecordId`, CLI option parsing, checkpoint/resume state & guards, chunked Kysely insertion & PG advisory locking, and fail-closed `createRowEncryptor`).
- Select a frozen dataset profile (`perf-v1` or `perf-v2`), a tier, a seed, and an anchor date. Use `--dry-run` to compare expected counts without connecting to the database. `--owners-file` is required unless `--dry-run` is set.
- Validate the organization and owners against the tenant before writing. A non-empty organization requires `--allow-non-empty` or its original checkpoint. A fresh run cannot reuse an existing profile and seed in that organization.
- Commit each batch before updating its checkpoint. On resume, verify the run identity and generation inputs (`inputsChecksum`), then replay any uncheckpointed batch by deterministic primary key. Database locks serialize runs for the same scope or output directory. Resuming without an explicit anchor reuses the saved date.
- Inject Customers' scoped custom-field definition loader (`loadScopedCustomFieldDefs`) and fail-closed `encryptCustomFieldValue` into the shared `createRowEncryptor` hook so `packages/shared` remains decoupled from `packages/core`. Refuse unsealed mapped values before insertion. Deal amounts use `Money` and project onto the existing CRM amount and currency columns.
- Verify scoped counts and representative reads. Use the existing search and query-index reindex commands to make the fixtures available in CRM views.

## Contracts and compatibility

The CLI command is additive. It writes existing CRM tables and provides no new HTTP or UI surface. The output directory holds `seed-state.json` (shared `SeedStateFile` layout with `identity.suite: 'customers'` and `progress.nextEntityIndex`), `manifest.json` (`PerfManifestBase` with `suite: 'customers'` and `scale`), and `catalog.json` (with `suite: 'customers'` and `scale`). Pre-migration checkpoints (flat `nextEntityIndex` without `identity.suite`) are explicitly rejected with an upgrade message so interrupted pre-migration datasets are recreated in a fresh test scope; the fresh `--allow-non-empty` collision guard checks both current UUIDv5 and legacy SHA-1 entity-0 IDs to prevent silent duplicate seeding across the upgrade.

## Risks and verification

| Risk | Mitigation and verification |
|---|---|
| An organization or user from another tenant is supplied | Validate before writes. The Customers seed integration spec verifies both refusals against PostgreSQL. |
| A process stops between a commit and a checkpoint write | Replay deterministic IDs and verify counts. The orchestration tests exercise interruption and resume. |
| A KMS error would cause plaintext writes | Refuse mapped values the encryption service did not seal. Unit tests cover the fallback and the integration spec inspects ciphertext at rest. |
| CRM data was inserted without indexing | Run both documented reindex commands. QA verifies people, companies and deals through existing CRM screens. |

## Compliance

No schema, dependency, access-control, or existing CLI changes. The implementation uses `@open-mercato/shared/lib/perfSeed` together with the Customers module’s scoped lookups, custom-field definition loading, encryption, Money, and generated CLI registration.

## Changelog

- 2026-12-26. Migrated `packages/core/src/modules/customers/lib/perfSeed/` onto `@open-mercato/shared/lib/perfSeed` (PR #14210), unifying on the shared `sha256` + `mulberry32` PRNG, shared option/state/insert/encryption wrappers, and `PerfManifestBase` / `suite: 'customers'` artifacts.
- 2026-12-21. Added the performance seeder and documented its scoped writes, replay and verification.
