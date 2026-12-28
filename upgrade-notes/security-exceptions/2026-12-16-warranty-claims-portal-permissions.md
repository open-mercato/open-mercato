---
pr: 12788
surface: "warranty_claims portal API routes & evidence lifecycle mutations (STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-07-03-warranty-rma-claims-desk.md
---

## Warranty portal customer-role enforcement and evidence lifecycle lock (2026-12-16)

Previously, `warranty_claims` portal endpoints verified only customer account linkage without checking live customer RBAC features, allowing read-only `viewer` or restricted portal users sharing a company to create, submit, withdraw, comment on, or tamper with company claims and evidence. Evidence replacement and deletion were also permitted after staff review began. A deprecation bridge that continues accepting unauthorized viewer writes or post-review evidence mutations would keep the authorization bypass exploitable throughout the deprecation window.

Every warranty portal endpoint now requires live customer RBAC (`portal.warranty_claims.view`, `portal.warranty_claims.manage`, or `portal.orders.view`) before data access, and evidence `PUT`/`DELETE` atomically locks the parent claim (`PESSIMISTIC_WRITE`) and refuses claims outside `draft`, `submitted`, and `info_requested` with `400`. Operators must run `yarn mercato customer_accounts sync-customer-role-acls` and update custom customer roles as needed; clients must handle `403` for missing grants and `400` for post-review evidence edits.

Piotr Karwatka (`@pkarw`) acknowledged the Emergency Security Exception waiver of steps 1–3 on 2026-12-16. See the [upgrade note](../unreleased/2026-12-16-warranty-claims-portal-permissions.md) and [compatibility rationale](../../.ai/specs/2026-07-03-warranty-rma-claims-desk.md#migration--backward-compatibility).
