---
pr: 14205
spec: .ai/specs/2026-12-23-sync-akeneo-delete-products-permission-and-org-scope.md
---

## Require `catalog.products.manage` and authorized organization scope on Akeneo sync routes (#14205)

No database migration.

- **Clients.** `POST /api/sync_akeneo/delete-products` now requires both `data_sync.configure` and `catalog.products.manage`. Callers lacking `catalog.products.manage` receive `403 Forbidden` (matching `DELETE /api/catalog/products`). All four Akeneo routes (`delete-products`, `first-import`, `discovery`, and `custom-fields`) now resolve the active organization via `resolveAuthorizedOrganizationIdForRequest` instead of using the caller's home `auth.orgId`; requests with an explicitly empty scope receive `403`, requests targeting an unavailable or unauthorized selected organization receive `422 organization_selection_invalid`, and requests with no resolvable organization receive `400 organization_scope_required`.
- **Operators.** Seeded administrator roles already hold both `data_sync.configure` and `catalog.products.manage`. If you maintain custom integration roles or API keys intended to bulk-delete imported Akeneo catalog products, grant `catalog.products.manage` in addition to `data_sync.configure` for the target organizations. No stored credentials or catalog records need migration.

Deprecation steps 1–3 are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-23-sync-akeneo-delete-products-permission-and-org-scope.md) and [compatibility rationale](../../.ai/specs/2026-12-23-sync-akeneo-delete-products-permission-and-org-scope.md#migration--backward-compatibility).
