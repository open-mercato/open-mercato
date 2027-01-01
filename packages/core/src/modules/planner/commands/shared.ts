import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { FilterQuery } from '@mikro-orm/postgresql'
import {
  assertValidCommandOrganizationScope,
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  normalizeScopeId,
} from '../lib/authorizedOrgScope'

export {
  assertValidCommandOrganizationScope,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
}

export type PlannerCommandScope = {
  tenantId: string | null
  organizationId: string | null
  requireTenant: boolean
  requireOrganization: boolean
}

export function commandActorScope(ctx: CommandRuntimeContext): PlannerCommandScope {
  const isPrivilegedActor = ctx.auth?.isSuperAdmin === true || ctx.systemActor === true
  const scope = ctx.organizationScope ?? null
  const scopeInvalid = Boolean(
    scope && (
      scope.selectionRejected === true
      || isExplicitlyEmptyOrganizationScope(scope)
      || isUnresolvedScopeSentinel(scope)
    ),
  )
  const scopeTenantId = normalizeScopeId(scope?.tenantId)
  const authTenantId = normalizeScopeId(ctx.auth?.tenantId)
  const tenantMismatch = Boolean(!isPrivilegedActor && scopeTenantId && authTenantId && scopeTenantId !== authTenantId)
  if (isPrivilegedActor) {
    if (scopeInvalid) {
      return {
        tenantId: null,
        organizationId: null,
        requireTenant: true,
        requireOrganization: true,
      }
    }
    const explicitTenantId = scopeTenantId ?? authTenantId
    const explicitOrganizationId = normalizeScopeId(ctx.selectedOrganizationId) ?? normalizeScopeId(scope?.selectedId)
    return {
      tenantId: explicitTenantId,
      organizationId: explicitOrganizationId,
      requireTenant: explicitTenantId !== null,
      requireOrganization: explicitOrganizationId !== null,
    }
  }

  const tenantId = scopeInvalid || tenantMismatch ? null : (scopeTenantId ?? authTenantId)
  const candidateOrgId = scopeInvalid || tenantMismatch
    ? null
    : (normalizeScopeId(ctx.selectedOrganizationId) ?? normalizeScopeId(scope?.selectedId))
  const organizationId = candidateOrgId && (!scope || isOrganizationAllowedByScope(scope, candidateOrgId))
    ? candidateOrgId
    : null
  return {
    tenantId,
    organizationId,
    requireTenant: true,
    requireOrganization: true,
  }
}

export function explicitPlannerCommandScope(
  tenantId: string | null,
  organizationId: string | null,
): PlannerCommandScope {
  return {
    tenantId,
    organizationId,
    requireTenant: true,
    requireOrganization: true,
  }
}

export function applyScopeToWhere<TEntity extends object>(
  where: FilterQuery<TEntity>,
  scope: PlannerCommandScope,
): FilterQuery<TEntity> {
  const scoped = { ...(where as Record<string, unknown>) }
  if (scope.requireTenant || scope.tenantId !== null) scoped.tenantId = scope.tenantId
  if (scope.requireOrganization || scope.organizationId !== null) scoped.organizationId = scope.organizationId
  return scoped as FilterQuery<TEntity>
}

export function scopeForDecryption(
  scope: PlannerCommandScope,
): { tenantId: string | null; organizationId: string | null } {
  return { tenantId: scope.tenantId, organizationId: scope.organizationId }
}
