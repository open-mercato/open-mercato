---
pr: 14131
spec: .ai/specs/2026-08-28-search-presenter-badge-deprecation.md
---

## Removed `SearchResultPresenter.badge` and `VectorResultPresenter.badge` (#14131)

No database migration.

- **Breaking type removal (previously deprecated in `0.9.x` / `0.10.0` with `earliest-removal=0.11.0`):** `badge?: string` has been removed from `SearchResultPresenter` (`@open-mercato/shared/modules/search`), `VectorResultPresenter` (`@open-mercato/shared/modules/vector`), and the search OpenAPI schema (`searchResultPresenterSchema`). No search UI (`GlobalSearchDialog`, `TopbarSearchInline`, or `/backend/search`) ever rendered this field.
- **Migration for custom modules:** remove any `badge` property returned from `search.ts` / `vector.ts` `buildSource` or `formatResult` presenters:
  - For an **entity-type label**, declare a `search.entityType.<module>.<entity>` translation key in your module's `i18n/*.json` (module dictionaries merge flat, so `search.*` keys resolve from any module). All search surfaces already render that label beside the result title.
  - For **per-record detail** (such as a status, counterparty, or date), append it to `subtitle`, which is rendered across all search surfaces.
- **Storage columns unchanged:** the existing `result_badge` vector index column and encryption/rotation metadata are retained as soft-deprecated (stopped writing new values; column retirement is tracked separately).
