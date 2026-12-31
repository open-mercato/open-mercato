import { NextResponse } from 'next/server'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { enforceTenantSelection, resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  canAccessFeatureOrganization,
  resolveAllowedFeatureOrganizationIds,
} from '../../lib/feature-organization-scope'
import { isSudoRequiredError } from '../../lib/sudo-middleware'
import type { MfaAdminService, MfaAdminServiceError } from '../../services/MfaAdminService'
import { localizeSecurityApiBody, securityApiError } from '../i18n'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('security').child({ component: 'users' })

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>
type Auth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>

export type SecurityUsersRequestContext = {
  auth: Auth
  container: RequestContainer
  organizationId: string | null
  organizationScope: OrganizationScope
  commandContext: CommandRuntimeContext
  mfaAdminService: MfaAdminService
}

async function resolveUsersRequestOrganizationScope(
  container: RequestContainer,
  auth: Auth,
  req: Request,
): Promise<{
  organizationId: string | null
  organizationScope: OrganizationScope
  selectedOrganizationId: string | null
  organizationIds: string[] | null
  scopedAuth: Auth
}> {
  const authorizedOrganizationId = await resolveAuthorizedOrganizationIdForRequest({
    container,
    auth,
    request: req,
    allowAllOrganizations: true,
  })
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
  })
  if (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0) {
    throw forbidden()
  }
  if (organizationScope.selectionRejected) {
    const { translate } = await resolveTranslations()
    const headers = req.method === 'GET'
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    throw new CrudHttpError(422, {
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    }, { headers })
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw forbidden()
  }

  const scopedOrganizationIds = Array.isArray(organizationScope.filterIds)
    ? Array.from(new Set(organizationScope.filterIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
    : Array.isArray(organizationScope.allowedIds)
      ? Array.from(new Set(organizationScope.allowedIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
      : null
  const isAllOrganizationsScope =
    organizationScope.selectedId === null
    && organizationScope.filterIds === null
    && organizationScope.allowedIds === null
  const selectedOrganizationId = isAllOrganizationsScope
    ? null
    : (organizationScope.selectedId
      ?? (scopedOrganizationIds && scopedOrganizationIds.length === 1 ? scopedOrganizationIds[0] : null))
  const organizationIds = isAllOrganizationsScope
    ? null
    : (scopedOrganizationIds ?? (selectedOrganizationId ? [selectedOrganizationId] : null))
  const organizationId = isAllOrganizationsScope
    ? null
    : (selectedOrganizationId
      ?? (authorizedOrganizationId
        && (!scopedOrganizationIds || scopedOrganizationIds.includes(authorizedOrganizationId))
        ? authorizedOrganizationId
        : null))
  const scopedAuth: Auth = {
    ...auth,
    tenantId: organizationScope.tenantId ?? auth.tenantId ?? null,
    orgId: selectedOrganizationId,
  }
  return {
    organizationId,
    organizationScope,
    selectedOrganizationId,
    organizationIds,
    scopedAuth,
  }
}

export async function resolveSecurityUsersContext(
  req: Request,
): Promise<SecurityUsersRequestContext | NextResponse> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return securityApiError(401, 'Unauthorized')
  }

  const container = await createRequestContainer()
  let resolvedScope: Awaited<ReturnType<typeof resolveUsersRequestOrganizationScope>>
  try {
    resolvedScope = await resolveUsersRequestOrganizationScope(container, auth, req)
  } catch (error) {
    return await mapSecurityUsersError(error)
  }

  return {
    auth: resolvedScope.scopedAuth,
    container,
    organizationId: resolvedScope.organizationId,
    organizationScope: resolvedScope.organizationScope,
    commandContext: {
      container,
      auth: resolvedScope.scopedAuth,
      organizationScope: resolvedScope.organizationScope,
      selectedOrganizationId: resolvedScope.selectedOrganizationId,
      organizationIds: resolvedScope.organizationIds,
      request: req,
    },
    mfaAdminService: container.resolve<MfaAdminService>('mfaAdminService'),
  }
}

const SECURITY_ADMIN_FEATURE_SETS = [['security.admin.manage']] as const

function normalizeNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export async function resolveActorAllowedOrganizationIds(
  ctx: SecurityUsersRequestContext,
  isSuperAdmin: boolean,
): Promise<string[] | null> {
  if (isSuperAdmin) return null
  return resolveAllowedFeatureOrganizationIds(
    ctx.container,
    ctx.auth.sub,
    normalizeNullableString(ctx.auth.tenantId),
    SECURITY_ADMIN_FEATURE_SETS,
  )
}

export async function assertActorCanAccessSecurityUserTarget(
  ctx: SecurityUsersRequestContext,
  targetUserId: string,
): Promise<void> {
  const isSuperAdmin = await resolveIsSuperAdmin({ auth: ctx.auth, container: ctx.container })
  if (isSuperAdmin) return

  const em = ctx.container.resolve<EntityManager>('em')
  const target = await findOneWithDecryption(
    em,
    User,
    { id: targetUserId, deletedAt: null } as FilterQuery<User>,
    {},
    { tenantId: null, organizationId: null },
  )
  if (!target) {
    throw new CrudHttpError(404, { error: 'User not found' })
  }

  const actorTenantId = normalizeNullableString(ctx.auth.tenantId)
  const targetTenantId = normalizeNullableString((target as { tenantId?: string | null }).tenantId)
  if (!targetTenantId || targetTenantId !== actorTenantId) {
    throw new CrudHttpError(404, { error: 'User not found' })
  }

  const targetOrganizationId = normalizeNullableString((target as { organizationId?: string | null }).organizationId)
  const allowed = await canAccessFeatureOrganization(
    ctx.container,
    ctx.auth.sub,
    actorTenantId,
    targetOrganizationId,
    SECURITY_ADMIN_FEATURE_SETS,
  )
  if (!allowed) {
    throw forbidden('Not authorized to access this user.')
  }
}

export async function assertActorOwnsTenantScope(
  ctx: SecurityUsersRequestContext,
  requestedTenantId: string | null | undefined,
): Promise<string | null> {
  const resolved = await enforceTenantSelection({ auth: ctx.auth, container: ctx.container }, requestedTenantId)
  return resolved ?? ctx.auth.tenantId ?? null
}

export async function mapSecurityUsersError(error: unknown): Promise<NextResponse> {
  if (error instanceof CrudHttpError) {
    return NextResponse.json(await localizeSecurityApiBody(error.body), {
      status: error.status,
      ...(error.headers ? { headers: error.headers } : {}),
    })
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(error)
  if (interceptorRejection) {
    return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  }
  if (isSudoRequiredError(error)) {
    return NextResponse.json(await localizeSecurityApiBody(error.body), { status: error.statusCode })
  }
  if (isMfaAdminServiceError(error)) {
    return securityApiError(error.statusCode, error.message)
  }

  logger.error('Users route failure', { err: error })
  return securityApiError(500, 'Failed to process user security request.')
}

function isMfaAdminServiceError(error: unknown): error is MfaAdminServiceError {
  return error instanceof Error
    && error.name === 'MfaAdminServiceError'
    && typeof (error as Partial<MfaAdminServiceError>).statusCode === 'number'
}
