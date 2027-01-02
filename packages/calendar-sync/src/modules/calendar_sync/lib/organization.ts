import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { isAllOrganizationsSelection } from '@open-mercato/shared/lib/scope/cookies'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import {
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  normalizeScopeId,
} from './authorizedOrgScope'

export function calendarOrganizationId(
  scope: CommandRuntimeContext['organizationScope'],
  auth: CommandRuntimeContext['auth'],
) {
  if (!scope || isUnresolvedScopeSentinel(scope)) return null
  if (scope.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) return null
  const scopeTenantId = normalizeScopeId(scope.tenantId)
  const authTenantId = normalizeScopeId(auth?.tenantId)
  const superAdmin = isSuperAdminAuth(auth)
  if (!superAdmin) {
    if (!authTenantId || (scopeTenantId && scopeTenantId !== authTenantId)) return null
  } else if (!scopeTenantId && !authTenantId) {
    return null
  }
  const organizationId = normalizeScopeId(scope.selectedId)
  if (!organizationId || isAllOrganizationsSelection(organizationId)) return null
  if (!isOrganizationAllowedByScope(scope, organizationId)) return null
  return organizationId
}

export function commandOrganizationId(ctx: CommandRuntimeContext) {
  if (ctx.organizationScope === null) throw forbidden()
  const organizationId = ctx.organizationScope !== undefined
    ? calendarOrganizationId(ctx.organizationScope, ctx.auth)
    : normalizeScopeId(ctx.selectedOrganizationId)
  const ctxSelectedId = normalizeScopeId(ctx.selectedOrganizationId)
  if (
    !organizationId
    || isAllOrganizationsSelection(organizationId)
    || (ctxSelectedId && ctxSelectedId !== organizationId)
    || (ctx.organizationIds && !ctx.organizationIds.includes(organizationId))
  ) {
    throw forbidden()
  }
  return organizationId
}
