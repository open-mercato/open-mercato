import type { LockMode } from '@mikro-orm/core'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerCreditAccount } from '../data/entities'
import { organizationIdsFromScope } from './customerScope'
import { isOrganizationAllowedByScope, isUnresolvedScopeSentinel, normalizeScopeId } from './authorizedOrgScope'

export type CreditAccountScope = {
  tenantId: string | null
  organizationIds: string[] | null
}

type CreditAccountScopeSource = {
  auth: { tenantId?: string | null; orgId?: string | null; isSuperAdmin?: boolean; roles?: string[] } | null
  organizationScope: OrganizationScope | null
  selectedOrganizationId: string | null
}

type Translate = (key: string, fallback?: string) => string

export function creditAccountScopeFromContext(ctx: CreditAccountScopeSource): CreditAccountScope {
  const authTenantId = normalizeScopeId(ctx.auth?.tenantId)
  const selectedOrganizationId = normalizeScopeId(ctx.selectedOrganizationId)
  if (!ctx.organizationScope) {
    return {
      tenantId: authTenantId,
      organizationIds: selectedOrganizationId ? [selectedOrganizationId] : [],
    }
  }
  const scopeTenantId = normalizeScopeId(ctx.organizationScope.tenantId)
  const superAdmin = isSuperAdminAuth(ctx.auth as Parameters<typeof isSuperAdminAuth>[0])
  const crossTenantMismatch = !superAdmin && Boolean(scopeTenantId && authTenantId && scopeTenantId !== authTenantId)
  const tenantId = superAdmin ? (scopeTenantId ?? authTenantId) : authTenantId
  if (
    !tenantId
    || crossTenantMismatch
    || isUnresolvedScopeSentinel(ctx.organizationScope)
    || ctx.organizationScope.selectionRejected === true
    || isExplicitlyEmptyOrganizationScope(ctx.organizationScope)
  ) {
    return {
      tenantId,
      organizationIds: [],
    }
  }
  const scopeSelectedId = normalizeScopeId(ctx.organizationScope.selectedId)
  if (scopeSelectedId && !isOrganizationAllowedByScope(ctx.organizationScope, scopeSelectedId)) {
    return { tenantId, organizationIds: [] }
  }
  return {
    tenantId,
    organizationIds: organizationIdsFromScope(
      ctx.organizationScope,
      scopeSelectedId ?? selectedOrganizationId,
    ),
  }
}

export async function findCreditAccountInScope(
  em: EntityManager,
  id: string,
  scope: CreditAccountScope,
  options?: { lockMode: LockMode },
): Promise<CustomerCreditAccount | null> {
  if (!scope.tenantId) return null
  if (Array.isArray(scope.organizationIds) && scope.organizationIds.length === 0) return null
  const where: Record<string, unknown> = { id, tenantId: scope.tenantId, deletedAt: null }
  if (Array.isArray(scope.organizationIds)) where.organizationId = { $in: scope.organizationIds }
  return findOneWithDecryption(em, CustomerCreditAccount, where, options, { tenantId: scope.tenantId })
}

export function creditAccountNotFound(translate: Translate): CrudHttpError {
  return new CrudHttpError(404, {
    error: translate('customer_groups.errors.creditAccountNotFound', 'Credit account not found.'),
  })
}
