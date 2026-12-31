# @open-mercato/perf-seed

Internal developer tool that generates deterministic performance datasets. It is private, never published to npm,
not part of the create-app template, and excluded from the production image. Commands, options and output carry no
backward-compatibility guarantee.

Each seeder lives in `src/modules/<module>/` and builds on `@open-mercato/shared/lib/perfSeed`. The package depends on
`core`; `core` never depends on this package.

## Prerequisites

A built monorepo with generated files (`yarn build:packages && yarn generate && yarn build:packages`), an initialized
database and the app `.env` in `apps/mercato`. Relative `--out-dir` and `--owners-file` paths resolve from `apps/mercato`.

## messages

```bash
# Dry run: no database writes, estimates counts for all 9 messages tables
yarn perf:seed messages --tenant <tenant-uuid> --org <org-uuid> --tier XS --dry-run

# Seed a dedicated tenant/org
yarn perf:seed messages --tenant <tenant-uuid> --org <org-uuid> --tier XS \
  [--owners-file <path>] [--out-dir <dir>] [--seed 42] [--anchor YYYY-MM-DD] [--scale 1] [--resume]

# Reindex search and query_index after seeding
yarn mercato search reindex --tenant <tenant-uuid> --org <org-uuid> --force
yarn mercato query_index reindex --tenant <tenant-uuid> --force
```

### Invariants

- **Encryption at rest:** `messages` (`subject`, `body`, `external_email` + `external_email_hash`, `external_name`, encrypted jsonb `action_data`, `action_result`) and `message_external_participants` (`email` + `email_hash`, `name`) are sealed fail-closed via `createRowEncryptor` when `TENANT_DATA_ENCRYPTION` is enabled.
- **Scoping:** `message_recipients`, `message_objects`, and `message_access_tokens` scope via parent `messages.id`; `message_external_recipient_days` and `message_external_email_windows` are tenant-scoped (`scopeMode: 'tenant'`).
- **Artifacts:** Writes resumable `seed-state.json`, `manifest.json`, and k6-ready `catalog.json` (threads by bucket, messages by type/status/priority/visibility, and `unique`/`common`/`prefix`/`noMatch` search terms).

## catalog

- `yarn perf:seed catalog` — deterministic performance-test dataset seeder (`lib/`), built on `@open-mercato/shared/lib/perfSeed` with profile `perf-v2` and checkpoint format `version: 2` (`sha256` + `mulberry32` PRNG/UUIDv5, PostgreSQL session advisory locks via `withPerfSeedLock`, active tenant/org scope validation, `inspectTableSchemas`-aware Kysely chunked inserts, and `inputsChecksum` + saved-anchor resume). Legacy `perf-v1` profiles and v1 checkpoints are retired and rejected with re-seed guidance. Intended for dedicated test tenants (refuses non-empty tenants unless `--allow-non-empty` or `--resume`, and blocks fresh `id`/`SKU-000001` collisions including soft-deleted rows and across seeds). Bulk-inserts rows honoring fail-closed `TenantDataEncryptionService` (including `jsonb` ciphertext encoding via schema inspection + `CATALOG_FALLBACK_JSONB_COLUMNS`), writes `manifest.json` + `catalog.json`, and verifies counts + decrypted reads + ciphertext at rest; run `mercato search reindex --tenant <id> --org <id> --force` and `mercato query_index reindex --tenant <id> --force` afterwards.

## customers

- `yarn perf:seed customers` generates deterministic CRM fixtures for dedicated test tenants using `@open-mercato/shared/lib/perfSeed` (`sha256` + `mulberry32` PRNG, shared CLI options/checkpoints/locks/fail-closed encryption) with Customers-specific custom-field definition loading (`loadScopedCustomFieldDefs`) and profile generation (`perf-v1`/`perf-v2`). Supply a tenant, an organization within it, and an owners file containing users from that tenant (`--owners-file` is required unless `--dry-run` is set). Use a distinct output directory per dataset and keep it for `--resume`. Reusing an output directory requires the same generation inputs. An existing, unrelated dataset requires explicit `--allow-non-empty`. After seeding, run both `mercato search reindex --tenant <id> --org <id> --force` and `mercato query_index reindex --tenant <id> --force` to populate search and query indexes.

## sales

- `yarn perf:seed sales` — deterministic performance fixtures (`perf-v1`, `XS|S|M|L`, `@open-mercato/shared/lib/perfSeed`, optional `--link-existing` with `--customers-catalog` / `--catalog-catalog`, `manifest.json`/`catalog.json`, `TenantDataEncryptionService`); see `.ai/specs/2026-12-21-sales-performance-seeding.md`. Reindex afterwards (`search reindex` + `query_index reindex`).

## staff

Generate deterministic standalone `perf-v1` datasets (`XS`/`S`/`M`/`L`) covering teams, roles, members, addresses, job histories, comments, activities, encrypted leave requests, custom fields, time-tracking projects/statuses/tasks/support tickets (with encrypted `customer_request_snapshot` JSONB), entries/segments/tags, and draft/closed billing reports:

```bash
yarn perf:seed staff --tenant <tenantId> --org <organizationId> --tier XS --dry-run
yarn perf:seed staff --tenant <tenantId> --org <organizationId> --tier XS [--owners-file owners.json] [--scale 0.1] [--out-dir .mercato/perf-seed/staff/XS]
yarn perf:seed staff --tenant <tenantId> --org <organizationId> --tier XS --resume
```

After seeding, rebuild search and query indexes so `$ilike` filters and global search see the inserted rows:

```bash
yarn mercato search reindex --tenant <tenantId> --org <organizationId> --force
yarn mercato query_index reindex --tenant <tenantId> --force
```

## warranty_claims

Deterministic `perf-v1` dataset seeding (`XS`/`S`/`M`/`L`) via `@open-mercato/shared/lib/perfSeed` lives in `lib/` and `command.ts`:

```bash
# Dry-run counts (no DB writes)
yarn perf:seed warranty_claims --tenant <tenantId> --org <orgId> --tier XS --dry-run

# Standalone seed (synthetic UUIDv5 order/customer links)
yarn perf:seed warranty_claims --tenant <tenantId> --org <orgId> --tier XS --out-dir .mercato/perf-seed/warranty_claims/XS

# Linked seed against real scoped sales_orders & customer_entities (decrypts upstream customer PII before snapshotting)
yarn perf:seed warranty_claims --tenant <tenantId> --org <orgId> --tier XS --link-existing \
  [--sales-catalog <path>] [--customers-catalog <path>] [--owners-file <path>]

# Post-seed reindex for search and query index benchmarks
yarn mercato search reindex --tenant <tenantId> --org <orgId> --force
yarn mercato query_index reindex --tenant <tenantId> --force
```

## ledger

Deterministic performance datasets (`perf-v1` tiers `XS`, `S`, `M`, `L`) are seeded via `@open-mercato/shared/lib/perfSeed`:

```bash
# Preview projected row counts without touching the database
yarn perf:seed ledger --tenant <tenantId> --org <orgId> --tier XS --dry-run

# Standalone run (synthetic invoice/order references)
yarn perf:seed ledger --tenant <tenantId> --org <orgId> --tier XS --out-dir .mercato/perf-seed/ledger/XS

# Link to existing scoped sales_invoices / sales_orders (fails closed if missing)
yarn perf:seed ledger --tenant <tenantId> --org <orgId> --tier XS --link-existing [--sales-catalog <path>]

# Post-seed search & query index refresh
yarn mercato search reindex --tenant <tenantId> --org <orgId> --force
yarn mercato query_index reindex --tenant <tenantId> --force
```
