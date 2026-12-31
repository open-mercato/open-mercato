import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'

export type AuthorizedAdminUserRequest = {
  scope: OrganizationScope
  tenantId: string
  rbacOrganizationId: string | null
  rbacService: RbacService
}

export type AdminUserRequestAuthorizationResult =
  | { ok: true; authorized: AuthorizedAdminUserRequest }
  | { ok: false; response: NextResponse }

export type AuthorizedAdminCustomerUserResult =
  | { ok: true; user: CustomerUser; authorized: AuthorizedAdminUserRequest }
  | { ok: false; response: NextResponse }

async function insufficientPermissionsResponse(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    {
      ok: false,
      error: translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions'),
    },
    { status: 403 },
  )
}

async function organizationSelectionInvalidResponse(method: string): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  const headers = method === 'GET'
    ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
    : undefined
  return NextResponse.json(
    {
      ok: false,
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    },
    { status: 422, ...(headers ? { headers } : {}) },
  )
}

export async function authorizeAdminUserRequest({
  container,
  auth,
  request,
  requiredFeatures,
}: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
  requiredFeatures: string[]
}): Promise<AdminUserRequestAuthorizationResult> {
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) {
    return { ok: false, response: await insufficientPermissionsResponse() }
  }
  if (scope.selectionRejected) {
    return { ok: false, response: await organizationSelectionInvalidResponse(request.method) }
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return { ok: false, response: await insufficientPermissionsResponse() }
  }
  const tenantId = scope.tenantId ?? auth.tenantId ?? null
  if (!tenantId) {
    return { ok: false, response: await insufficientPermissionsResponse() }
  }
  const rbacOrganizationId = scope.selectedId
    ?? (Array.isArray(scope.filterIds) && scope.filterIds.length === 1
      ? scope.filterIds[0]
      : null)
  const rbacService = container.resolve('rbacService') as RbacService
  const hasAccess = await rbacService.userHasAllFeatures(auth.sub, requiredFeatures, {
    tenantId,
    organizationId: rbacOrganizationId,
  })
  if (!hasAccess) {
    return { ok: false, response: await insufficientPermissionsResponse() }
  }
  return {
    ok: true,
    authorized: { scope, tenantId, rbacOrganizationId, rbacService },
  }
}

export async function findAuthorizedAdminCustomerUser({
  authorized,
  auth,
  em,
  userId,
  requiredFeatures,
  includeDeleted = false,
  includePendingDeletionCleanup = false,
}: {
  authorized: AuthorizedAdminUserRequest
  auth: NonNullable<AuthContext>
  em: EntityManager
  userId: string
  requiredFeatures: string[]
  includeDeleted?: boolean
  includePendingDeletionCleanup?: boolean
}): Promise<AuthorizedAdminCustomerUserResult> {
  const notFound = (): AuthorizedAdminCustomerUserResult => ({
    ok: false,
    response: NextResponse.json({ ok: false, error: 'User not found' }, { status: 404 }),
  })

  const where: FilterQuery<CustomerUser> = {
    id: userId,
    tenantId: authorized.tenantId,
    ...(includeDeleted ? {} : { deletedAt: null }),
  }
  if (Array.isArray(authorized.scope.filterIds)) {
    if (authorized.scope.filterIds.length === 0) return notFound()
    where.organizationId = { $in: authorized.scope.filterIds }
  }

  const decryptionScope = {
    tenantId: authorized.tenantId,
    organizationId: authorized.rbacOrganizationId,
  }
  let user = await findOneWithDecryption(em, CustomerUser, where, undefined, decryptionScope)
  if (!user && includePendingDeletionCleanup && !includeDeleted) {
    const pendingWhere: FilterQuery<CustomerUser> = {
      ...where,
      deletedAt: { $ne: null },
      deletionCleanupPendingAt: { $ne: null },
    }
    user = await findOneWithDecryption(em, CustomerUser, pendingWhere, undefined, decryptionScope)
  }
  if (!user) return notFound()

  if (user.organizationId !== authorized.rbacOrganizationId) {
    const hasTargetAccess = await authorized.rbacService.userHasAllFeatures(auth.sub, requiredFeatures, {
      tenantId: user.tenantId ?? authorized.tenantId,
      organizationId: user.organizationId,
    })
    if (!hasTargetAccess) {
      return { ok: false, response: await insufficientPermissionsResponse() }
    }
  }

  return { ok: true, user, authorized }
}

export async function resolveAuthorizedAdminCustomerUser({
  container,
  auth,
  request,
  em,
  userId,
  requiredFeatures,
  includeDeleted = false,
  includePendingDeletionCleanup = false,
}: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
  em: EntityManager
  userId: string
  requiredFeatures: string[]
  includeDeleted?: boolean
  includePendingDeletionCleanup?: boolean
}): Promise<AuthorizedAdminCustomerUserResult> {
  const authorization = await authorizeAdminUserRequest({
    container,
    auth,
    request,
    requiredFeatures,
  })
  if (!authorization.ok) return authorization

  return findAuthorizedAdminCustomerUser({
    authorized: authorization.authorized,
    auth,
    em,
    userId,
    requiredFeatures,
    includeDeleted,
    includePendingDeletionCleanup,
  })
}
