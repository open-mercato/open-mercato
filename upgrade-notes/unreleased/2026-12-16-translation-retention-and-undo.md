---
pr: 12788
spec: .ai/specs/implemented/SPEC-026-2026-02-11-catalog-localization.md
---

## Translation retention, undo reindex outbox, and rolling-upgrade scope reconciliation (#8328, #9101)

**Clients.** Treat a `404` from `GET /api/translations/:entityType/:entityId` as no visible translations. Existing target authorization checks the owner's tenant, organization, and deletion state. Once undo restores a soft-deleted owner, the same request reads the retained translations again. Undoing a translation save or delete also refreshes the searchable translation values in `entity_indexes` and search tokens.

**Operators.** Run database migrations (`yarn db:migrate`) as part of the deployment to create the new `entity_translation_reindex_outbox` table (`Migration20261216120000_translation_reindex_outbox`) used for durable post-commit reindex recovery when the event queue is temporarily unavailable. Soft-deleted owners retain their `entity_translations` rows; direct database readers must join the owning record in its tenant and organization and apply that record's visibility and deletion filters. Hard-delete cleanup purges orphaned rows, and the event worker retries failed cleanup (`translations.translation.cleanup_requested`). Keep the event worker and the `translations-reindex-outbox` worker running (registered automatically on new tenants and on `seedDefaults` with a 60s interval when the scheduler module is enabled; for pre-existing tenants, run `yarn mercato seed:defaults --module translations` to register the per-tenant schedule).

**Rolling upgrades.** No pre-upgrade drain of the `events` queue is required. Pre-upgrade `translations.translation.updated` and `translations.translation.deleted` jobs queued without an event scope envelope (or with only a database-inferred tenant) are reconciled automatically against the authoritative owning record's scope in the database, rejecting conflicting payloads and skipping deleted/missing owners cleanly without dead-letter loops. Concurrent `query_index` refreshes are now serialized per `(entity_type, record_id, tenant_id, organization_id)` via `pg_advisory_xact_lock` before reading translations so overlapping refresh deliveries cannot overwrite a newer undo.

**Module authors.** Any custom producer emitting `query_index.delete_one` directly must pass matching authoritative `{ tenantId, organizationId }` in emit options; `translations` cleanup rejects unscoped or scope-mismatched delete events before executing SQL or scheduling retries.
