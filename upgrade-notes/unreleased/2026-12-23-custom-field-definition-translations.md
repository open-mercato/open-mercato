---
spec: .ai/specs/implemented/SPEC-026-2026-02-11-catalog-localization.md
---

## Custom field definitions are returned in the request locale (#14200)

No database migration.

- `GET /api/entities/definitions` now applies translations saved with "Translate field" to `label`, `description` and `options[].label`, using the same locale resolution as CRUD lists (`?locale`, `x-locale`, `locale` cookie, `Accept-Language`). Without a saved translation the response is unchanged.
- Integrations that need the stored text should send the locale it was written in or read `/api/entities/definitions.manage`. Match fields and options by `key` and `value`, never by label.
