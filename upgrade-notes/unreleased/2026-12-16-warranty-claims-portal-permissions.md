---
pr: 12788
spec: .ai/specs/2026-07-03-warranty-rma-claims-desk.md
---

## Warranty portal customer-role permissions (#9110)

All 15 `warranty_claims` portal route methods and portal claim pages now enforce live customer RBAC instead of checking only customer account linkage, and evidence replacement/deletion (`PUT`/`DELETE /api/warranty_claims/portal/attachments`) is atomically restricted to `draft`, `submitted`, and `info_requested` claims under a `PESSIMISTIC_WRITE` claim lock.

**Operators.** Before enabling the updated portal for existing tenants, run `yarn mercato customer_accounts sync-customer-role-acls`. The command adds `portal.warranty_claims.view` and `portal.warranty_claims.manage` to the built-in `buyer` role and `portal.warranty_claims.view` to the built-in `viewer` role without removing customized grants. Review custom customer roles and grant `portal.warranty_claims.view` and, for writers, `portal.warranty_claims.manage`. Order and order-line pickers also require `portal.orders.view`. Existing users without these features now receive `403`. No database migration or startup/environment configuration change is required.

**Clients and module authors.** Keep the current endpoint URLs and response schemas, and handle `403` for missing permissions. Viewers can read company claims, timeline events, and attachments. Creation, submission, withdrawal, comments, and attachment writes require the manage grant. Warranty portal broadcasts also require the view grant. Customers with the view grant can read organization-level options and troubleshooting without a CRM link. Replacing or deleting evidence outside `draft`, `submitted`, and `info_requested` now returns `400` (including when a claim enters review concurrently); request staff assistance for later evidence changes. New uploads retain existing behavior. The one-argument `resolveLinkedCustomerAuth(req)` export remains compatible; claim-scoped routes use `resolveAuthorizedLinkedCustomerAuth(req, requiredFeature, container)`. Historical claims and files are retained; this change does not undo prior unauthorized actions.

See the [security exception](../security-exceptions/2026-12-16-warranty-claims-portal-permissions.md) and [compatibility rationale](../../.ai/specs/2026-07-03-warranty-rma-claims-desk.md#migration--backward-compatibility).
