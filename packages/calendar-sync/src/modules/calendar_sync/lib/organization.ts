import { isExplicitlyEmptyOrganizationScope, resolveSingleOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'

export function calendarOrganizationId(
  scope: CommandRuntimeContext['organizationScope'],
  auth: CommandRuntimeContext['auth'],
) {
  if (scope?.selectionRejected || isExplicitlyEmptyOrganizationScope(scope) || (scope?.tenantId && scope.tenantId !== auth?.tenantId)) return null
  const organizationId = resolveSingleOrganizationIdOrDeny(scope, auth)
  if (!organizationId) return null
  if (scope?.filterIds && !scope.filterIds.includes(organizationId)) return null
  if (scope?.allowedIds && !scope.allowedIds.includes(organizationId)) return null
  return organizationId
}

export function commandOrganizationId(ctx: CommandRuntimeContext) {
  const organizationId = calendarOrganizationId(ctx.organizationScope, ctx.auth)
  if (!organizationId || (ctx.selectedOrganizationId && ctx.selectedOrganizationId !== organizationId)
    || (ctx.organizationIds && !ctx.organizationIds.includes(organizationId))) throw forbidden()
  return organizationId
}
