import { resolveWriteOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'

type Scope = Parameters<typeof resolveWriteOrganizationIdOrDeny>[0]

/** Single-org reads and writes must agree on selection, rejection and revoked home membership. */
export function resolveTimesheetOrganizationId(scope: Scope, auth: { orgId?: string | null } | null | undefined) {
  const organizationId = resolveWriteOrganizationIdOrDeny(scope, auth, {
    translate: (key, fallback) => fallback ?? key,
  })
  if (organizationId && [scope?.allowedIds, scope?.filterIds].some(
    (ids) => Array.isArray(ids) && !ids.includes(organizationId),
  )) throw forbidden()
  return organizationId
}
