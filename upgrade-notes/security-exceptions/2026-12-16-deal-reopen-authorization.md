---
pr: 12982
surface: 'PUT /api/customers/deals and customers.deals.update audit undo authorization (STABLE §7)'
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-11-24-deal-reopen.md
---

## Deal reopen authorization exception (2026-12-17)

Previously, `PUT /api/customers/deals` and `customers.deals.update` audit undo allowed any actor holding `customers.deals.manage` (and `audit_logs.undo_self` for undo) to transition a closed deal back to open without holding the separately delegated `sales.reopen` permission (#11498). Retaining that accepted authorization behavior for a deprecation bridge release — even behind a flag or compatibility toggle — would keep the authorization bypass exploitable throughout the entire deprecation window.

The correction removes only permission-free closed-to-open transitions: both generic deal updates and closure-undo replays now reload and lock the scoped deal row (`PESSIMISTIC_WRITE`, `refresh: true`) inside the write transaction and enforce both `customers.deals.manage` and `sales.reopen` via the existing scoped, wildcard-aware RBAC service before mutation or side effects. Supplied optimistic versions are rechecked after the locked status/outcome refresh. Ordinary edits and undo that retain a closed deal state keep their existing permissions.

Clients must handle `403` without retrying through another write path, and operators must explicitly grant `sales.reopen` to intended users and integration accounts in the affected organizations (existing `sales.*` and `*` wildcards match; `customers.*` alone does not). No schema, stored credential, or data migration is required.

Piotr Karwatka (`@pkarw`) acknowledged the Emergency Security Exception waiver of deprecation steps 1–3 on 2026-12-17 for bundled source PR #12982 (superseding #12878; [waiver acknowledgment](https://github.com/open-mercato/open-mercato/pull/12982#issuecomment-7807412999)) and its automated `release/v0.11.x` backport (`security` label applied on source and backport). See the [upgrade note](../unreleased/2026-12-16-deal-reopen-authorization.md) and [specification](../../.ai/specs/2026-11-24-deal-reopen.md#migration--backward-compatibility).
