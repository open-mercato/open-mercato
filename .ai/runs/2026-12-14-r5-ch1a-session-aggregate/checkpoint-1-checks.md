# Checkpoint 1 — Steps 1.1..1.5

- **When:** 2026-12-14T17:35:22Z
- **Steps:** 1.1–1.5 (e906e9c4e6..0c75b14ef4)
- **Touched areas:** checkout entities + migrations + snapshot, encryption map + backfill, privacy (data class, handler, DI), status machine, token, session-event writer, events, ACL + setup, auth i18n labels.
- **Runner:** local (no compose `app` container).

| Check | Result | Notes |
|---|---|---|
| `yarn build:packages` | pass | needed for `db:generate` |
| `yarn db:generate` (throwaway `postgres:16`) | pass | only the checkout migration kept; unrelated forms / query_index / wms drift discarded |
| `yarn workspace @open-mercato/checkout typecheck` | pass | |
| `yarn workspace @open-mercato/checkout test` | pass | 58 suites, 610 tests (2 pg-integration suites skipped without `OM_PG_INTEGRATION`) |
| `yarn generate` | pass | `checkout:checkout_session` / `checkout:checkout_session_event` in entity ids; events, ACL, encryption, privacy discovered through the module registry |
| `yarn i18n:check-sync` | pass | |
| `yarn i18n:check-usage` | pass | advisory unused-key count only |
| core guards: privacy-table-coverage, declared-feature-guards, event-namespace-ownership, module-entity-ids-declare-their-owner, data-exit-declarations, hot-path-indexes, optimistic-lock-editable-entities, record-locks-coverage | pass | 8 suites, 160 tests |
| UI verification | skipped | no UI, no route in this step |
