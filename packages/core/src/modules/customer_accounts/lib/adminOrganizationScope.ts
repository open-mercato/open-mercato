import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isExplicitlyEmptyOrganizationScope,
  organizationScopeRequiredResponse,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

type ScopeFailure = { ok: false; response: Response }

export type AdminTargetOrganizationResult = { ok: true; organizationId: string } | ScopeFailure

const organizationIdSchema = z.string().uuid()

async function organizationNotFound(): Promise<ScopeFailure> {
  const { translate } = await resolveTranslations()
  return {
    ok: false,
    response: NextResponse.json({ ok: false, error: translate('customer_accounts.admin.errors.organizationNotFound', 'Organization not found') }, { status: 400 }),
  }
}

/**
 * Resolves the organization a staff-initiated customer-accounts write targets.
 *
 * Without a request the caller's active organization is used, falling back to the
 * actor's own organization under an "all organizations" selection.
 *
 * An explicitly requested organization is honored only when the organization-scope
 * resolver grants it for the caller's own tenant: it must exist, not be deleted, and
 * sit inside the caller's allowed organization set.
 */
export async function resolveAdminTargetOrganization({
  container,
  auth,
  request,
  requestedOrganizationId,
}: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
  requestedOrganizationId?: string | null
}): Promise<AdminTargetOrganizationResult> {
  const requested = typeof requestedOrganizationId === 'string' && requestedOrganizationId.trim().length > 0
    ? requestedOrganizationId.trim()
    : null

  if (!requested) {
    let organizationId: string | null
    try {
      organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request })
    } catch (error) {
      if (isCrudHttpError(error)) {
        let body: Record<string, unknown>
        if (typeof error.body === 'object' && error.body !== null && !Array.isArray(error.body)) {
          body = { ...error.body, ok: false }
        } else {
          const { translate } = await resolveTranslations()
          body = {
            ok: false,
            error: error.message || translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions'),
          }
        }
        return {
          ok: false,
          response: NextResponse.json(body, { status: error.status, headers: error.headers }),
        }
      }
      throw error
    }
    if (!organizationId) return { ok: false, response: organizationScopeRequiredResponse() }
    return { ok: true, organizationId }
  }

  const activeOrganizationId = resolveActiveOrganizationId(auth)
  if (!organizationIdSchema.safeParse(requested).success) return organizationNotFound()
  const hasRouteFeatureScope = (getRouteFeatureContext(request)?.requireFeatures?.length ?? 0) > 0
  if (requested === activeOrganizationId && !hasRouteFeatureScope) return { ok: true, organizationId: requested }

  const scope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
    selectedId: requested,
    tenantId: auth.tenantId ?? null,
  })
  if (scope.selectionRejected || scope.selectedId !== requested || scope.tenantId !== (auth.tenantId ?? null)) {
    return organizationNotFound()
  }
  return { ok: true, organizationId: requested }
}

async function insufficientRolePermissions(): Promise<ScopeFailure> {
  const { translate } = await resolveTranslations()
  return {
    ok: false,
    response: NextResponse.json({ ok: false, error: translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions') }, { status: 403 }),
  }
}

export async function resolveAdminRoleScope({
  container,
  auth,
  request,
  feature,
  requestedOrganizationId,
}: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
  feature: 'customer_accounts.view' | 'customer_accounts.roles.manage'
  requestedOrganizationId?: string | null
}): Promise<{ ok: true; scope: { tenantId: string; organizationId: string } } | ScopeFailure> {
  const tenantId = auth.tenantId
  if (!tenantId) return insufficientRolePermissions()

  const rbac = container.resolve<RbacService>('rbacService')
  const requested = requestedOrganizationId?.trim() || undefined

  // Keep the existing home-organization grant requirement for explicit role pickers.
  if (requested && !await rbac.userHasAllFeatures(auth.sub, [feature], { tenantId, organizationId: auth.orgId })) {
    return insufficientRolePermissions()
  }
  if (requested && !organizationIdSchema.safeParse(requested).success) return organizationNotFound()

  const scopeInput = { container, auth, request, tenantId }
  let resolved = await resolveOrganizationScopeForRequest({ ...scopeInput, selectedId: requested })
  if (resolved.tenantId !== tenantId || resolved.selectionRejected || (requested && resolved.selectedId !== requested)) {
    return organizationNotFound()
  }
  if (isExplicitlyEmptyOrganizationScope(resolved)) return insufficientRolePermissions()

  if (!resolved.selectedId) {
    const activeOrganizationId = resolveActiveOrganizationId(auth)
    if (!activeOrganizationId) return organizationNotFound()
    resolved = await resolveOrganizationScopeForRequest({ ...scopeInput, selectedId: activeOrganizationId })
    if (resolved.tenantId !== tenantId || resolved.selectionRejected || resolved.selectedId !== activeOrganizationId) {
      return organizationNotFound()
    }
    if (isExplicitlyEmptyOrganizationScope(resolved)) return insufficientRolePermissions()
  }

  const scope = { tenantId, organizationId: resolved.selectedId }
  if ((!requested || scope.organizationId !== auth.orgId) && !await rbac.userHasAllFeatures(auth.sub, [feature], scope)) {
    return insufficientRolePermissions()
  }
  return { ok: true, scope }
}

/**
 * Organizations whose portal users the admin list may return for the current selection.
 *
 * The feature is checked in the selected organization, or in each accessible one under
 * "All organizations". `organizationIds` is `null` when the whole tenant is allowed.
 */
export async function resolveAdminUserListScope({
  container,
  auth,
  request,
  feature,
}: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
  feature: 'customer_accounts.view'
}): Promise<{ ok: true; tenantId: string; organizationIds: string[] | null } | ScopeFailure> {
  const tenantId = auth.tenantId
  if (!tenantId) return insufficientRolePermissions()

  const rbac = container.resolve<RbacService>('rbacService')
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request, tenantId })
  if (scope.tenantId !== tenantId || scope.selectionRejected) return organizationNotFound()

  const noOrganizations = isExplicitlyEmptyOrganizationScope(scope)
  if (scope.selectedId || noOrganizations) {
    const organizationId = scope.selectedId ?? auth.orgId
    if (!await rbac.userHasAllFeatures(auth.sub, [feature], { tenantId, organizationId })) return insufficientRolePermissions()
  }
  if (noOrganizations) return { ok: true, tenantId, organizationIds: [] }

  const approvedOrganizationIds = await resolveFeatureScopedOrganizationIds({
    em: container.resolve<EntityManager>('em'),
    rbac,
    subject: auth.sub,
    tenantId,
    organizationIds: scope.filterIds,
    requiredFeatures: [feature],
  })
  if (approvedOrganizationIds?.length === 0) return insufficientRolePermissions()
  return { ok: true, tenantId, organizationIds: approvedOrganizationIds ?? scope.filterIds }
}

export type AdminScopedCustomerUserLookup =
  | { ok: true; user: CustomerUser }
  | { ok: false; response: NextResponse }

/**
 * Loads a customer user for a staff-initiated read or write, scoped exactly like the
 * admin users list: the caller's tenant plus the organizations the organization
 * switcher grants for this request (the selected organization and its descendants,
 * or every accessible organization under "All organizations").
 *
 * A user outside that scope answers 404, so routes do not reveal organizations the
 * caller cannot access. When the user belongs to an organization other than the
 * caller's home organization, `requiredFeatures` are re-checked against the user's
 * own organization and a missing grant answers 403 — the same cross-organization
 * rule `POST /admin/users` and `GET /admin/roles` apply.
 *
 * Pass `mutation: true` from write routes: when the organization switcher selection
 * was rejected by the resolver, the write answers 403 before any record lookup instead
 * of silently running within the resolver fallback scope. Reads keep the fallback.
 *
 * Pass `includeDeleted: true` when the route must tell a deleted or anonymized user
 * apart from a missing one; the route then checks `deletedAt` and `anonymizedAt` itself.
 */
export async function findAdminScopedCustomerUser({
  container,
  auth,
  request,
  em,
  userId,
  requiredFeatures,
  mutation = false,
  includeDeleted = false,
  includePendingDeletionCleanup = false,
}: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
  em: EntityManager
  userId: string
  requiredFeatures: string[]
  mutation?: boolean
  includeDeleted?: boolean
  includePendingDeletionCleanup?: boolean
}): Promise<AdminScopedCustomerUserLookup> {
  const notFound = (): AdminScopedCustomerUserLookup => ({
    ok: false,
    response: NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 }),
  })
  if (!auth.tenantId) return notFound()
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (mutation && organizationScope.selectionRejected) {
    const { translate } = await resolveTranslations()
    return {
      ok: false,
      response: NextResponse.json(
        {
          ok: false,
          error: translate(
            'customer_accounts.admin.errors.organizationSelectionRejected',
            'The selected organization is not available. Select an organization and try again.',
          ),
        },
        { status: 403 },
      ),
    }
  }
  const where: FilterQuery<CustomerUser> = {
    id: userId,
    tenantId: auth.tenantId,
    ...(includeDeleted ? {} : { deletedAt: null }),
  }
  if (Array.isArray(organizationScope.filterIds)) {
    if (organizationScope.filterIds.length === 0) return notFound()
    where.organizationId = { $in: organizationScope.filterIds }
  }
  let user = await findOneWithDecryption(
    em,
    CustomerUser,
    where,
    undefined,
    { tenantId: auth.tenantId, organizationId: auth.orgId },
  )
  if (!user && includePendingDeletionCleanup && !includeDeleted) {
    const pendingWhere: FilterQuery<CustomerUser> = {
      ...where,
      deletedAt: { $ne: null },
      deletionCleanupPendingAt: { $ne: null },
    }
    user = await findOneWithDecryption(
      em,
      CustomerUser,
      pendingWhere,
      undefined,
      { tenantId: auth.tenantId, organizationId: auth.orgId },
    )
  }
  if (!user) return notFound()

  const hasRouteFeatureScope = (getRouteFeatureContext(request)?.requireFeatures?.length ?? 0) > 0
  if (user.organizationId !== auth.orgId || hasRouteFeatureScope) {
    const rbacService = container.resolve('rbacService') as RbacService
    const hasTargetAccess = await rbacService.userHasAllFeatures(auth.sub, requiredFeatures, {
      tenantId: user.tenantId,
      organizationId: user.organizationId,
    })
    if (!hasTargetAccess) {
      const { translate } = await resolveTranslations()
      return {
        ok: false,
        response: NextResponse.json(
          { ok: false, error: translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions') },
          { status: 403 },
        ),
      }
    }
  }

  return { ok: true, user }
}
