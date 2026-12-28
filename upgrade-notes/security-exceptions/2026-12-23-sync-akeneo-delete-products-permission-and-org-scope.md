---
pr: 14205
surface: "POST /api/sync_akeneo/delete-products required features and sync_akeneo route organization scope resolution (STABLE §7)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-12-23-sync-akeneo-delete-products-permission-and-org-scope.md
---

## Akeneo delete-products permission and organization-scope enforcement (2026-12-23)

Previously, `POST /api/sync_akeneo/delete-products` required only `data_sync.configure` (intended for field mappings and schedules) while its background worker executed `catalog.products.delete` without a user context, allowing an integration-only actor without `catalog.products.manage` to delete all Akeneo-imported catalog products (#13900). Additionally, all four `sync_akeneo` API routes (`delete-products`, `first-import`, `discovery`, and `custom-fields`) read `auth.orgId` (the caller's home organization) directly instead of the organization authorized by the API dispatcher, allowing a role restricted to another organization to delete or inspect home-organization records. Retaining either behavior behind a deprecation bridge or toggle would keep both the privilege escalation and cross-organization deletion flaw exploitable throughout the deprecation window.

The correction adds `catalog.products.manage` alongside `data_sync.configure` on `POST /api/sync_akeneo/delete-products` and resolves the acting organization with `resolveAuthorizedOrganizationIdForRequest` across `delete-products`, `first-import`, `discovery`, and `custom-fields` (returning `400 organization_scope_required`, `403`, or `422 organization_selection_invalid` when no authorized organization resolves). No other routes, payloads, or seeded admin permissions change.

A named core-team maintainer's waiver of deprecation steps 1–3 is pending on PR #14205 (`security` label applied) and its `release/v0.9.x`, `release/v0.10.x`, and `release/v0.11.x` backports. See the [upgrade note](../unreleased/2026-12-23-sync-akeneo-delete-products-permission-and-org-scope.md) and [specification](../../.ai/specs/2026-12-23-sync-akeneo-delete-products-permission-and-org-scope.md#migration--backward-compatibility).
