# Catalog release transaction prerequisites

## Scope

The v0.10 backport of #10997 uses the already-supported managed transaction lifetime for category writes. Its custom-field helper and DataEngine must use the same EntityManager as the category and hierarchy write; a silently ignored manager leaves custom fields outside that transaction.

Add the source-equivalent optional `transactionalEm` to `setCustomFieldsIfAny` and `DataEngine.setCustomFields`. Validate that an explicit manager has an active managed transaction. Use that manager for sanitation, validation and persistence. Emit requested custom-field update notifications after commit, and discard them on rollback through the existing transaction-lifetime callbacks. Preserve the default manager and notification behavior when no manager is supplied. No ambient DataEngine scopes or unrelated command-runtime changes are included.

## Migration & Backward Compatibility

The option is additive and optional; existing callers and DataEngine implementations remain source compatible. Existing calls use their existing manager. No API route, stored shape, ACL, migration, event identifier or deployment boundary changes. The explicit-manager contract matches the merged source implementation. No migration or operator action is needed.

## Verification

- Shared DataEngine regression tests verify manager forwarding through sanitation, validation and persistence, commit-only notifications, rollback suppression and rejection of unmanaged managers.
- The six PostgreSQL category contention and rollback tests use the real DefaultDataEngine for the custom-field write path, including competing update/delete and undo snapshots.
- Existing focused category atomicity, parent-cycle, events, scope-reindex, custom-field undo and bulk-create tests must pass.
- Category create/update/delete and replay API contracts are unchanged; their command-level transaction and negative cases are covered by those suites. No new HTTP or UI path is introduced.
- Hosted exact-head app typecheck/build and release tests remain required before merge.

## Changelog

- 2026-11-28 — Carry the minimal managed custom-field transaction option required by the v0.10 category backport.
