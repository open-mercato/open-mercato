---
spec: .ai/specs/2026-09-30-forms-module-into-core.md
---

## Disallow `uniqueItems` in form schemas and enforce array item limits before AJV (#14958)

No database migration.

Form schemas can no longer declare the JSON Schema `uniqueItems` keyword on draft save, version update, publish, or runtime compilation, and `SubmissionService` now enforces `maxItems` / `x-om-max-items` array item limits before invoking AJV on `save()` and prefill seeding.

- **Operators.** Form Studio never emits `uniqueItems`, so studio-authored forms are unaffected. Before or after upgrading, operators who created API-authored forms can check for any stored form versions referencing `uniqueItems` with:
  ```sql
  SELECT id, form_id, version_number, status
  FROM forms_form_version
  WHERE schema::text LIKE '%"uniqueItems"%';
  ```
  For any matching active form, fork a new draft version, remove `uniqueItems`, and publish it.
- **API consumers.** Draft saves or compiles containing `uniqueItems` now fail closed (`400 forms.errors.invalid_payload` / `FormCompilationError` with `INVALID_SCHEMA_SHAPE`). Submissions exceeding `maxItems` or `x-om-max-items` return `422 VALIDATION_FAILED` before AJV runs.
