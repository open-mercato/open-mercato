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
