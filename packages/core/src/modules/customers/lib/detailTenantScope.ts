import {
  resolveDetailTenantScope,
  type DetailTenantAuthScope,
} from '@open-mercato/shared/lib/crud/detailTenantScope'

export type CustomerDetailKind = 'person' | 'company'

export type CustomerDetailAuthScope = DetailTenantAuthScope

export type CustomerDetailWhere = {
  id: string
  kind: CustomerDetailKind
  deletedAt: null
  tenantId?: string
}

export type CustomerDetailTenantScopeResult =
  | { allowed: true; where: CustomerDetailWhere }
  | { allowed: false; where: null }

export function resolveCustomerDetailTenantScope(
  id: string,
  kind: CustomerDetailKind,
  auth: CustomerDetailAuthScope,
): CustomerDetailTenantScopeResult {
  const result = resolveDetailTenantScope({ id, kind, deletedAt: null }, auth)
  if (!result.allowed) {
    return { allowed: false, where: null }
  }
  return { allowed: true, where: result.where }
}
