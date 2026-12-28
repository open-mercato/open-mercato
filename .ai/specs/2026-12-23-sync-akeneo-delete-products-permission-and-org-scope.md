# Akeneo Sync Permission & Organization Scope Hardening (#13900)

## Problem

1. `POST /api/sync_akeneo/delete-products` checked only `data_sync.configure`, while the background worker executed `catalog.products.delete` without a user principal. A custom role granted only `data_sync.configure` could delete all Akeneo-imported catalog products despite receiving `403` on `DELETE /api/catalog/products`.
2. `delete-products`, `first-import`, `discovery`, and `custom-fields` routes in `packages/sync-akeneo` scoped queries and jobs to `auth.orgId` (home organization) instead of the organization authorized by the API dispatcher. A user homed in organization A whose role was restricted to organization B could trigger deletions and inspect Akeneo metadata in organization A.

## Design

- Require `['data_sync.configure', 'catalog.products.manage']` in `metadata.POST.requireFeatures` on `packages/sync-akeneo/src/modules/sync_akeneo/api/delete-products/route.ts`.
- Resolve the authorized organization via `resolveAuthorizedOrganizationIdForRequest({ container, auth, request })` (through module-local `packages/sync-akeneo/src/modules/sync_akeneo/lib/request-scope.ts`) across:
  - `POST /api/sync_akeneo/delete-products`
  - `GET` / `POST /api/sync_akeneo/first-import`
  - `GET /api/sync_akeneo/discovery`
  - `GET` / `POST /api/sync_akeneo/custom-fields`
- Forward `CrudHttpError` responses (including `403` and `422` with `headers` such as `set-cookie`) and return `organizationScopeRequiredResponse()` (`400`) when no authorized organization resolves.

## Verification

- Unit tests:
  - `packages/sync-akeneo/src/modules/sync_akeneo/__tests__/delete-products-route.test.ts`
  - `packages/sync-akeneo/src/modules/sync_akeneo/__tests__/custom-fields-route.test.ts`
  - `packages/sync-akeneo/src/modules/sync_akeneo/__tests__/discovery-route.test.ts`
  - `packages/sync-akeneo/src/modules/sync_akeneo/__tests__/first-import-route.test.ts`
  - `packages/sync-akeneo/src/modules/sync_akeneo/__tests__/sales-optional.test.ts`
- Playwright integration test:
  - `packages/sync-akeneo/src/modules/sync_akeneo/__integration__/TC-AKENEO-001-delete-products-permission-and-org-scope.spec.ts` covering a role without `catalog.products.manage` (`403`), a role limited to organization B while homed in organization A (never deletes or reads organization A records), and authorized multi-organization controls.

## Migration & Backward Compatibility

- **Surface:** `POST /api/sync_akeneo/delete-products` required features and organization-scope resolution across `sync_akeneo` API routes (`BACKWARD_COMPATIBILITY.md` §7, STABLE).
- **Emergency Security Exception:** Deprecation steps 1–3 cannot be bridged safely because retaining `data_sync.configure`-only bulk deletion or home-organization `auth.orgId` fallback keeps privilege escalation and cross-organization deletion exploitable during the bridge window.
- **Client & operator migration:** Seeded admin roles already hold both `data_sync.configure` and `catalog.products.manage`. Operators with custom integration roles or API keys that must invoke `POST /api/sync_akeneo/delete-products` must add `catalog.products.manage` to those roles and ensure callers operate within an authorized organization scope. No database schema or credential migration is required.
- **Records:** `upgrade-notes/unreleased/2026-12-23-sync-akeneo-delete-products-permission-and-org-scope.md` and `upgrade-notes/security-exceptions/2026-12-23-sync-akeneo-delete-products-permission-and-org-scope.md`.
