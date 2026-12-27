## All-organizations permission scope enforcement (#13913)

No database migration.

- `OrganizationScopeFilter.rbacOrganizationId` (`@open-mercato/core/modules/directory/utils/organizationScopeFilter`) is deprecated (`earliest-removal=0.13.0`) in favor of the optional `rbacOrganizationIds?: string[] | null` property (always populated by `resolveOrganizationScopeFilter`) paired with `resolveFeatureScopedOrganizationIds` (for multi-organization or `"All organizations"` reads) or per-row organization checks (for single-record reads and writes). Evaluating a feature against a single home organization under `"All organizations"` (`om_selected_org=__all__`) can otherwise apply a grant held in one organization to records belonging to another organization.
- Routes that evaluate features inside their handler (`staff/leave-requests`, `staff/timesheets/time-projects`, `staff/team-members/assignable`, `workflows/tasks`, `workflows/tasks/[id]`, `workflows/work-inbox`, `sales/document-history`, and `eudr/reports/annual`) now scope reads and writes to the organizations that actually grant each required feature rather than reusing a single-organization or unscoped check.
