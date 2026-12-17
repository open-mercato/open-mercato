---
pr: 12974
---

## Customer groups: purchase-approval routes and approval features (#12974)

Seven routes expose the purchase approvals added in #12745. Nothing creates an approval yet; the cart's request-approval step (CA7) does.

Staff routes:

- `GET /api/customer_groups/customer-groups/approvals` lists approvals of the selected organizations. Filters: `status`, `customerId`, `subjectType`, `ids` (at most 100 uuids; a malformed list answers `400`). Live pending requests come first, then the rest, newest first; `pageSize` is at most 100.
- `GET /api/customer_groups/customer-groups/approvals/:id` reads one approval.
- `POST /api/customer_groups/customer-groups/approvals/:id/decide` records the merchant decision (`approved` or `rejected`, optional `note`), with optimistic locking. An API key without a bound user answers `403`.

Portal routes (customer session):

- `GET /api/customer_groups/portal/approvals` and `GET /api/customer_groups/portal/approvals/:id` list and read the caller's own requests, or every request of the caller's company for holders of the portal decide feature. Another company's approval answers `404`.
- `POST /api/customer_groups/portal/approvals/:id/decide` records the buyer decision, with optimistic locking.
- `POST /api/customer_groups/portal/approvals/:id/withdraw` withdraws the caller's own pending request.

A pending request past `expiresAt` is returned and filtered as `expired`. `amountGross` is a `MoneyInput` object (`{ amount, currencyCode }`). Portal users see both decision notes, including the merchant's.

New ACL features:

- `customer_groups.approvals.view`: list and read approvals (staff).
- `customer_groups.approvals.decide`: decide the merchant slot. Depends on `approvals.view`.
- `customer_groups.portal.approvals.view`: list, read and withdraw in the portal.
- `customer_groups.portal.approvals.decide`: decide the buyer slot. Depends on `portal.approvals.view`.

Grants: the default `employee` role gets `customer_groups.approvals.view`; `superadmin` and `admin` already hold `customer_groups.*`. The portal `portal_admin` role gets both portal features and `buyer` gets `customer_groups.portal.approvals.view`.

Existing tenants:

- Staff roles: since #12151, `yarn mercato db migrate` grants the new staff defaults once, unless `OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false`.
- Portal roles are not auto-granted. Run `yarn mercato auth sync-role-acls` after upgrading; it also covers the staff roles when the auto-grant is off. `yarn mercato customer_accounts sync-customer-role-acls` does the portal half alone. Create-app Docker init runs `sync-role-acls --if-changed` on start.

`customer_groups` now lists `customer_accounts` as an optional dependency. Without the `customer_accounts` module the portal approval routes answer `401`; the staff routes work unchanged.

Decide requests also enforce the expected `updatedAt` in the atomic database update. A concurrent decision of the other slot now returns `409 optimistic_lock_conflict` rather than accepting a stale snapshot. Calls without a version header and scopes with optimistic locking disabled keep their existing behavior.
