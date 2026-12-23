---
pr: 12808
spec: .ai/specs/2026-12-16-module-id-rename.md
---

## `journal_entry_line_dimensions` module renamed to `ledger_dimensions` (#12808)

`db migrate` runs the same one-time reconcile step as for `ledger_invoices`; take a `pg_dump` first and stop instances of the old version.

- The module id of the journal entry line dimensions module (`@open-mercato/ledger`) changes from `journal_entry_line_dimensions` to `ledger_dimensions`. The data table `journal_entry_line_dimensions`, its index and constraint names and the migration `Migration20260929130000` are unchanged.
- `src/modules.ts`: replace `{ id: 'journal_entry_line_dimensions', ... }` with `{ id: 'ledger_dimensions', from: '@open-mercato/ledger' }`. Until then `mercato` redirects the legacy entry with a deprecation warning.
- `db migrate` with `ledger_dimensions` enabled renames `mikro_orm_migrations_journal_entry_line_dimensions` to `mikro_orm_migrations_ledger_dimensions` (or copies missing records if both exist) and replaces the module id in the module filter of stored Data Exit runs (enterprise). The module has no ACL features and no `module_configs` rows.
- Command id `journal_entry_line_dimensions.dimensions.set` → `ledger_dimensions.dimensions.set`. Callers using the legacy id and undo/redo of audit log entries written under it keep resolving to the renamed command until 0.13.0. Stored `action_logs` rows are not rewritten.
- Imports: `@open-mercato/ledger/modules/journal_entry_line_dimensions/*` → `@open-mercato/ledger/modules/ledger_dimensions/*`. `journalEntryLineDimensionsMetadata` from `@open-mercato/ledger` is deprecated in favour of `ledgerDimensionsMetadata`.
- i18n keys `journal_entry_line_dimensions.*` → `ledger_dimensions.*`.
- Data Exit: the module's entries in a GDPR return archive and its manifest move from `journal_entry_line_dimensions` to `ledger_dimensions`; the entity id `journal_entry_line_dimensions:journal_entry_line_dimension` becomes `ledger_dimensions:journal_entry_line_dimension`.
- Rollback to the previous version after the reconcile: `ALTER TABLE mikro_orm_migrations_ledger_dimensions RENAME TO mikro_orm_migrations_journal_entry_line_dimensions;`.
