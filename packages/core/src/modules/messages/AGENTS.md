# Messages Module (`packages/core/src/modules/messages`)

Internal and external messaging module: threads, recipients, channel inbox states, linked objects, access tokens, confirmations, external email participants, and rate-limit tracking.

## Performance Fixture Seeder (`seed-perf`)

Generate deterministic benchmark datasets (`perf-v1`, tiers `XS` / `S` / `M` / `L`) on top of `@open-mercato/shared/lib/perfSeed`:

```bash
# Dry run (no database writes; estimates counts for all 9 messages tables)
yarn mercato messages seed-perf --tenant <tenant-uuid> --org <org-uuid> --tier XS --dry-run

# Seed a dedicated tenant/org (optional --owners-file <path> overrides tenant user pool)
yarn mercato messages seed-perf --tenant <tenant-uuid> --org <org-uuid> --tier XS \
  [--owners-file <path>] [--out-dir <dir>] [--seed 42] [--anchor YYYY-MM-DD] [--scale 1] [--resume]

# Reindex search and query_index after seeding
yarn mercato search reindex --tenant <tenant-uuid> --org <org-uuid> --force
yarn mercato query_index reindex --tenant <tenant-uuid> --force
```

### Invariants

- **Encryption at rest:** `messages` (`subject`, `body`, `external_email` + `external_email_hash`, `external_name`, encrypted jsonb `action_data`, `action_result`) and `message_external_participants` (`email` + `email_hash`, `name`) are sealed fail-closed via `createRowEncryptor` when `TENANT_DATA_ENCRYPTION` is enabled.
- **Scoping:** `message_recipients`, `message_objects`, and `message_access_tokens` scope via parent `messages.id`; `message_external_recipient_days` and `message_external_email_windows` are tenant-scoped (`scopeMode: 'tenant'`).
- **Artifacts:** Writes resumable `seed-state.json`, `manifest.json`, and k6-ready `catalog.json` (threads by bucket, messages by type/status/priority/visibility, and `unique`/`common`/`prefix`/`noMatch` search terms).
