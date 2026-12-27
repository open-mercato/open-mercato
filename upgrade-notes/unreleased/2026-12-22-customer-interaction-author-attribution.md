---
spec: .ai/specs/2026-12-22-customer-interaction-author-attribution.md
---

## Preserve CRM interaction author attribution during ordinary updates (#13211)

No database migration.

`PUT /api/customers/interactions`, `PUT /api/customers/activities`, and the `customers.interactions.update` command now preserve the existing `authorUserId` on non-email CRM interactions during ordinary edits, matching `customers.interactions.create` and `customers.comments.update` (#8759). Only an authenticated non-API-key superadmin session may explicitly change or clear `authorUserId` on non-email interactions. Email interactions remain governed by the existing email privacy rules, and `ownerUserId` assignment is unchanged.

- **Clients.** Omit `authorUserId` when performing ordinary edits to CRM interactions or legacy activities. Ordinary staff users, regular API keys, and API keys with superadmin privileges will still receive HTTP `200` for valid payloads, but any supplied `authorUserId` will no longer overwrite the stored author. Use an authenticated non-API-key superadmin session for intentional attribution corrections or explicit clearing (`authorUserId: null`).
- **Operators.** Existing stored `customer_interactions` rows and audit logs are not modified automatically. If historical CRM interaction attribution is sensitive in your deployment, review past `customers.interactions.update` / `customers.activities.update` audit entries against independent records, as non-superadmin callers could previously reassign `authorUserId`.

Deprecation steps 1–3 are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-22-customer-interaction-author-attribution.md) and [compatibility rationale](../../.ai/specs/2026-12-22-customer-interaction-author-attribution.md#migration--backward-compatibility).
