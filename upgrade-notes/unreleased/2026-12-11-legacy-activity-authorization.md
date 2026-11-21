---
pr: 10205
spec: .ai/specs/implemented/SPEC-046b-2026-02-27-customers-interactions-unification.md
---

## Legacy CRM activity write permissions (#9158)

If an integration uses `PUT` or `DELETE /api/customers/activities` on a visible canonical interaction outside the legacy activity bridge, a principal with only `customers.activities.manage` now receives HTTP 403. Use `PUT /api/customers/interactions` or `DELETE /api/customers/interactions?id=<uuid>` for canonical records and grant `customers.interactions.manage` in the record's organization to principals that are meant to manage those records. A client that temporarily keeps using the legacy route for those records needs both features. Writes to legacy-compatible activities can continue with `customers.activities.manage`.

Legacy activity creates and type changes now return HTTP 400 for task types or for custom types that are absent from the organization and its inherited activity dictionary. Use the canonical interactions API to create or change a task, sending `interactionType` rather than the legacy `activityType`. For custom non-task activities that stay on the legacy route, configure the intended type in the appropriate organization or use an existing type. Ordinary edits can preserve a bridged historical record's existing type.

Before rollout, inventory integration requests to the legacy route and check the effective grants of the staff and API-key principals in each affected organization. Limit new grants to clients with a legitimate canonical write requirement. Review historical updates and deletes to canonical interactions by activity-only principals through available audit records and reconcile unexpected changes with the record owners.

The emergency security exception requires a named human maintainer waiver on [PR #10205](https://github.com/open-mercato/open-mercato/pull/10205). See the [compatibility section of the customer interactions spec](../../.ai/specs/implemented/SPEC-046b-2026-02-27-customers-interactions-unification.md#migration--backward-compatibility--legacy-activity-write-permissions-9158).
