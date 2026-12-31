---
spec: .ai/specs/2026-09-30-forms-module-into-core.md
---

## Slice public form distribution and invitation definitions by actor role (#14633)

No database migration.

`GET /api/forms/public/distributions/[slug]` and `GET /api/forms/public/invitations/[token]` now slice `schema`, `ui_schema`, and `fieldIndex` to the resolved actor role (explicit invitation `role`, else `x-om-default-actor-role`, else the first declared role), matching `/api/forms/by-key/[key]/active`.

- **Clients.** Anonymous or public clients reading a form distribution or personal invitation context will no longer receive staff-only fields (fields whose `x-om-visible-to` and `x-om-editable-by` do not include the resolved role) in `schema.properties`, `schema.required`, `schema['x-om-sections']`, `ui_schema`, or `fieldIndex`. Invitations explicitly assigned a staff role continue receiving fields visible/editable by that role.
- **Operators.** No configuration change or migration is required.
