---
pr: 8282
spec: .ai/specs/implemented/SPEC-010-2026-01-27-dashboard-widget-visibility.md
---

## Dashboard user widget target scope (#8281)

`GET` and `PUT /api/dashboards/users/widgets` use the target user's tenant and
organization to find the override. Remove the deprecated `organizationId`
query parameter from GET requests. The GET `tenantId` parameter selects the
lookup tenant for superadmins. Response shapes are unchanged.

An organization-restricted administrator needs visibility of the target user’s
organization and the `dashboards.admin.assign-widgets` feature there. The routes
return HTTP 403 when either is missing. Update callers that relied on the
assigning administrator’s session scope.

PUT mutation guards run in the target scope. Review extensions that assumed the
caller’s scope. Guard transformations of `mode` and `widgetIds` apply to the
write. The authorized target and scope stay fixed.

Existing mis-scoped `dashboard_user_widgets` rows are retained. A row can become
applicable if its user later moves into that row’s organization. Review and
remove verified obsolete rows through the usual deployment change procedure.
Correctly scoped rows need no migration.

[Widget visibility spec](../../.ai/specs/implemented/SPEC-010-2026-01-27-dashboard-widget-visibility.md).
