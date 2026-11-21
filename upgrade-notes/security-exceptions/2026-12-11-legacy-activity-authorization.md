---
pr: 10205
surface: "Legacy CRM activity writes through /api/customers/activities"
classification: STABLE
waiver_by: pending
spec: .ai/specs/implemented/SPEC-046b-2026-02-27-customers-interactions-unification.md
---

## Legacy CRM activity write permissions (#9158)

Allowing callers with only `customers.activities.manage` to update or delete canonical interactions outside the legacy bridge would preserve unauthorized writes. Allowing arbitrary new activity types would also let those callers create tasks or change an activity into a task. A deprecation bridge would keep both paths open.

Use the canonical interactions API with `customers.interactions.manage` for canonical writes and tasks. Review organization grants and historical writes as described in the [client and operator migration](../unreleased/2026-12-11-legacy-activity-authorization.md).

Named core-team waiver of steps 1–3 is pending on [PR #10205](https://github.com/open-mercato/open-mercato/pull/10205).
