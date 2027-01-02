import { NextResponse } from 'next/server'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { enforceTenantSelection, resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  canAccessFeatureOrganization,
  resolveAllowedFeatureOrganizationIds,
} from '../../lib/feature-organization-scope'
import { isSudoRequiredError } from '../../lib/sudo-middleware'
import type { MfaAdminService, MfaAdminServiceError } from '../../services/MfaAdminService'
import {
  resolveSecurityRequestOrganizationScope,
  type ResolveSecurityRequestScopeOptions,
} from '../_requestScope'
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

export async function resolveSecurityUsersContext(
  req: Request,
  options?: ResolveSecurityRequestScopeOptions,
): Promise<SecurityUsersRequestContext | NextResponse> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return securityApiError(401, 'Unauthorized')
  }

  const container = await createRequestContainer()
  let resolvedScope: Awaited<ReturnType<typeof resolveSecurityRequestOrganizationScope>>
  try {
    resolvedScope = await resolveSecurityRequestOrganizationScope(container, auth, req, options)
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
  if (isCrudHttpError(error)) {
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
