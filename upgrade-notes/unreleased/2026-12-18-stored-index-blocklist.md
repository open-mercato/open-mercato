---
kind: upgrade-note
---

## Stored query-index field exclusions (#9182)

New and rebuilt query-index documents omit top-level fields on the global search blocklist, including lookup fields generated during encryption. Entity-specific entries still limit token indexing only. Custom fields and translations keep their `cf:` and `l10n:` document keys.

Search presenters that read excluded fields from the indexed record must use permitted display fields. This change does not alter source records or their encrypted exact-match lookups. Run `yarn mercato query_index rebuild --entity <entityType>` for affected types and scopes to refresh live source records. The rebuild skips soft-deleted source records by default and does not remove projections with no source record. Inventory such projections separately when checking historical exposure. Treat credentials previously copied into query-index documents or their backups according to your credential rotation and incident-handling procedures.
