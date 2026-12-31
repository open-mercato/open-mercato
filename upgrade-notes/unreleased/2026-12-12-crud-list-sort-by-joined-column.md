---
pr: 12379
---

## CRUD lists can sort by a column of a to-one joined table (#12379)

No database migration. Additive.

- `QueryJoinEdge` accepts an optional `cardinality: 'one' | 'many'`. When every edge from the base table to an alias is `'one'`, both query engines order a `<alias>.<column>` sort by that joined column, so a `makeCrudRoute` `sortFieldMap` entry (or `defaultSort` / `tiebreakSortField` through the map) can point at it. Edges without `cardinality` behave as before.
- A sort that names a declared join alias but cannot be applied (to-many edge, unknown or encrypted column, `fallbackFields`) is still skipped, as before, and now logs `[query] Sort on a joined column skipped` with the field and the reason.
- See "Sorting by a joined column" in `apps/docs/docs/framework/api/crud-factory.mdx`.
