# Checkpoint 4 — Phase 4 (Steps 4.1..4.4)

- **Timestamp (UTC):** 2026-12-07T15:52:00Z
- **Step range:** 4.1..4.4 (`8f579b1d96..bb24d72993`)
- **Touched areas:** `FieldDefinitionsEditor` `renderFieldExtras` + `entities/extension-points.ts` (`crud-form:entities:custom_field_definition:fields`), `data_exit` `custom-field-privacy-identifier` injection widget + `widgets/injection-table.ts`, `/backend/config/data-exit/subject` page (`page.meta.ts` + `page.tsx`), 5-locale translations (`en`, `pl`, `de`, `es`, `ko`), and live browser verification on the ephemeral Enterprise runtime.

## Checks

| Check | Status | Notes |
|---|---|---|
| `yarn build:packages && yarn generate && yarn build:packages` | PASS | All 74 packages built + generated artifacts refreshed |
| `yarn i18n:check-sync` + `i18n-check-values.mjs --baseline` | PASS | All 5 locales in sync, zero baseline regressions |
| `yarn eslint` on new/modified UI files | PASS | 0 DS / lint errors |
| `@open-mercato/ui` `FieldDefinitionsEditor.test.tsx` | PASS | 8 passed |
| `@open-mercato/enterprise` `data_exit/__tests__/` (27 suites) | PASS | 197 passed (1 skipped pre-existing live-PG test) |
| Live browser verification & screenshots | PASS | 6 screenshots verified on live ephemeral app (`http://127.0.0.1:54314`) and uploaded to `qa-evidence-pr-11885` |
