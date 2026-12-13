---
pr: 9683
spec: .ai/specs/implemented/SPEC-026-2026-02-11-catalog-localization.md
---

## Translation retention and undo (#9683)

**Clients.** Treat a 404 from `GET /api/translations/:entityType/:entityId` as no
visible translations. The existing target authorization checks the owner's
tenant, organization and deletion state. Once undo restores a soft-deleted
owner, the same request can read the retained translations again. Undoing a
translation edit also refreshes the searchable translation values.

**Operators.** Deploy the update as-is. Soft-deleted owners retain their
`entity_translations` rows. Direct database readers must join the owning record
in its tenant and organization and apply that record's visibility and deletion
filters. Hard-delete cleanup still purges orphaned rows. Keep the event worker
running to retry failed cleanup. Recover translations already lost to an earlier
delete-and-undo from a backup or re-enter them.

Drain the events queue before upgrading if it contains translation refresh jobs
queued by an older version. The worker now requires trusted tenant and
organization scope on those events. If it rejects an old unscoped refresh after
the upgrade, reindex the affected records after confirming their owner state.

For backports, verify the release line already hides missing and soft-deleted
owners through #9970 or equivalent scoped authorization before retaining their
translations. Older clients that could see a 200 for a deleted owner must
handle a 404 as described above.
