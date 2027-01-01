import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CustomerPurchaseApproval } from '../data/entities'
import type { CustomerPurchaseApprovalService } from '../services/customerPurchaseApprovalService'
import { organizationIdsFromScope } from './customerScope'
import { resolveAuthorizedMultiOrgScope } from './authorizedOrgScope'

type Translate = (key: string, fallback?: string) => string

export type StaffApprovalContext = {
  auth: NonNullable<AuthContext>
  tenantId: string
  organizationIds: string[] | null
  organizationScope: OrganizationScope | null
  em: EntityManager
  approvalService: CustomerPurchaseApprovalService
  container: AppContainer
}

const uuidSchema = z.string().uuid()

// The credit routes' organization rule (CG3a): a rejected selection or an explicitly empty
// scope grants no organization; `null` means every organization of the tenant.
export function approvalOrganizationIdsFromScope(
  organizationScope: OrganizationScope | null,
  fallbackOrganizationId: string | null,
): string[] | null {
  if (!organizationScope) return fallbackOrganizationId ? [fallbackOrganizationId] : []
  if (organizationScope.selectionRejected || isExplicitlyEmptyOrganizationScope(organizationScope)) return []
  return organizationIdsFromScope(organizationScope, fallbackOrganizationId)
}

export async function resolveStaffApprovalContext(req: Request, translate: Translate, container: AppContainer): Promise<StaffApprovalContext> {
  const auth = await getAuthFromRequest(req)
  if (!auth) throw new CrudHttpError(401, { error: translate('customer_groups.errors.unauthorized', 'Unauthorized') })
  const rawOrganizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const authorized = await resolveAuthorizedMultiOrgScope({
    container,
    scope: rawOrganizationScope,
    auth,
    request: req,
    translate,
    emptyScopeBehavior: req.method?.toUpperCase() === 'GET' ? 'empty' : 'forbidden',
  })
  const em = container.resolve('em') as EntityManager
  const approvalService = container.resolve('customerPurchaseApprovalService') as CustomerPurchaseApprovalService
  return {
    auth: authorized.scopedAuth,
    tenantId: authorized.tenantId,
    organizationIds: authorized.organizationIds,
    organizationScope: authorized.scope,
    em,
    approvalService,
    container,
  }
}

export function staffApprovalScopeWhere(context: Pick<StaffApprovalContext, 'tenantId' | 'organizationIds'>): Record<string, unknown> | null {
  if (Array.isArray(context.organizationIds) && context.organizationIds.length === 0) return null
  const where: Record<string, unknown> = { tenantId: context.tenantId }
  if (Array.isArray(context.organizationIds)) where.organizationId = { $in: context.organizationIds }
  return where
}

export async function findStaffApproval(context: StaffApprovalContext, approvalId: string): Promise<CustomerPurchaseApproval | null> {
  const scopeWhere = staffApprovalScopeWhere(context)
  if (!scopeWhere) return null
  return findOneWithDecryption(
    context.em,
    CustomerPurchaseApproval,
    { ...scopeWhere, id: approvalId },
    undefined,
    { tenantId: context.tenantId },
  )
}

// The merchant slot records a staff user id (uuid column). A session subject is that id; an API
// key acts for its bound user only. Anything else cannot decide.
export function staffDeciderUserId(auth: NonNullable<AuthContext>): string | null {
  const candidate = auth.isApiKey ? auth.userId : auth.sub
  return uuidSchema.safeParse(candidate).success ? (candidate as string) : null
}
