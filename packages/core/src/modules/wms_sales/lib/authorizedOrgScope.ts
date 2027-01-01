import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  SELECTED_ORGANIZATION_COOKIE,
  parseSelectedOrganizationCookie,
} from '@open-mercato/shared/lib/scope/cookies'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`
const SELECTION_INVALID_KEY = 'directory.errors.organizationSelectionInvalid'
const DEFAULT_SELECTION_INVALID_MESSAGE =
  'Your selected organization is no longer available. Please re-select an organization and try again.'
const ORGANIZATION_SCOPE_REQUIRED_KEY = 'api.errors.organizationScopeRequired'
const DEFAULT_ORGANIZATION_SCOPE_REQUIRED_MESSAGE =
  'Select an organization to access this resource'

const uuidSchema = z.string().uuid()

export type WmsSalesResolvedScope = {
  tenantId: string
  organizationId: string
}

export type WmsSalesAuthorizedContext = {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: NonNullable<AuthContext>
  ctx: CommandRuntimeContext
  scope: WmsSalesResolvedScope
}

export function normalizeScopeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function readJsonObjectBody(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}

export function extractValidBodyOrganizationId(body: Record<string, unknown>): string | undefined {
  const normalized = normalizeScopeId(body.organizationId)
  if (!normalized) return undefined
  return uuidSchema.safeParse(normalized).success ? normalized : undefined
}

export function parseOptionalBodyOrganizationId(body: Record<string, unknown>): z.ZodSafeParseResult<string | undefined> {
  const raw = body.organizationId
  if (raw === undefined || raw === null) {
    return { success: true, data: undefined }
  }
  if (typeof raw === 'string' && raw.trim().length === 0) {
    return { success: true, data: undefined }
  }
  return uuidSchema.safeParse(typeof raw === 'string' ? raw.trim() : raw)
}

function isUnresolvedScopeSentinel(scope: OrganizationScope | null | undefined): boolean {
  if (!scope) return true
  if (scope.tenantId === null) return true
  return typeof scope.tenantId === 'string' && scope.tenantId.trim().length === 0
}

export function isOrganizationAllowedByScope(
  scope: OrganizationScope | null | undefined,
  organizationId: string | null | undefined,
): boolean {
  if (!scope || isUnresolvedScopeSentinel(scope)) return false
  const normalizedOrgId = normalizeScopeId(organizationId)
  if (!normalizedOrgId) return false
  if (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(normalizedOrgId)) {
    return false
  }
  if (Array.isArray(scope.filterIds) && !scope.filterIds.includes(normalizedOrgId)) {
    return false
  }
  return true
}

function isFeatureRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

function isUnrestrictedAllOrganizationsScope(
  scope: OrganizationScope | null | undefined,
): boolean {
  if (!scope) return false
  return scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
    && normalizeScopeId(scope.tenantId) !== null
}

function hasSelectedOrganizationCookie(request?: Request): boolean {
  if (!request) return false
  const cookieHeader = typeof request.headers?.get === 'function' ? request.headers.get('cookie') : null
  return Boolean(parseSelectedOrganizationCookie(cookieHeader))
}

export async function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request?: Request,
): Promise<void> {
  if (scope?.selectionRejected !== true) return
  if (isFeatureRejectedSelection(scope)) {
    throw forbidden()
  }
  const { translate } = await resolveTranslations()
  const headers = request?.method?.toUpperCase() === 'GET'
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  throw new CrudHttpError(
    422,
    {
      error: translate(SELECTION_INVALID_KEY, DEFAULT_SELECTION_INVALID_MESSAGE),
      code: 'organization_selection_invalid',
    },
    headers ? { headers } : undefined,
  )
}

async function resolveSuperAdminDefaultOrganizationId(
  scope: OrganizationScope,
  auth: NonNullable<AuthContext>,
  tenantId: string,
  container: AwilixContainer,
  request: Request,
): Promise<string | null> {
  if (!isSuperAdminAuth(auth)) return null
  if (!isUnrestrictedAllOrganizationsScope(scope)) return null
  if (hasSelectedOrganizationCookie(request)) return null
  const actorTenantId = auth.actorTenantId === undefined
    ? normalizeScopeId(auth.tenantId)
    : normalizeScopeId(auth.actorTenantId)
  if (!actorTenantId || actorTenantId !== tenantId) return null
  const homeOrgId = resolveActiveOrganizationId(auth)
  if (!homeOrgId) return null
  const homeScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
    selectedId: homeOrgId,
  })
  if (
    !homeScope
    || homeScope.selectionRejected === true
    || (homeScope.tenantId !== undefined && normalizeScopeId(homeScope.tenantId) !== tenantId)
    || normalizeScopeId(homeScope.selectedId) !== homeOrgId
    || !isOrganizationAllowedByScope(homeScope, homeOrgId)
  ) {
    return null
  }
  return homeOrgId
}

export async function resolveAuthorizedWmsSalesContext(options: {
  request: Request
  requestedOrganizationId?: string | null
}): Promise<WmsSalesAuthorizedContext> {
  const { request, requestedOrganizationId } = options
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(request)
  const authTenantId = normalizeScopeId(auth?.tenantId)
  if (!auth || !normalizeScopeId(auth.sub) || !authTenantId) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }

  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
  })

  if (!organizationScope || isUnresolvedScopeSentinel(organizationScope)) {
    throw forbidden()
  }

  await throwIfSelectionRejected(organizationScope, request)

  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw forbidden()
  }

  const scopeTenantId = normalizeScopeId(organizationScope.tenantId)
  if (scopeTenantId && scopeTenantId !== authTenantId && !isSuperAdminAuth(auth)) {
    throw forbidden()
  }
  const tenantId = scopeTenantId ?? authTenantId

  const normalizedRequestedOrgId = normalizeScopeId(requestedOrganizationId)
  let organizationId: string | null = null

  if (normalizedRequestedOrgId) {
    if (!isOrganizationAllowedByScope(organizationScope, normalizedRequestedOrgId)) {
      throw forbidden()
    }
    organizationId = normalizedRequestedOrgId
  } else {
    const selectedId = normalizeScopeId(organizationScope.selectedId)
    if (selectedId) {
      if (!isOrganizationAllowedByScope(organizationScope, selectedId)) {
        throw forbidden()
      }
      organizationId = selectedId
    } else {
      organizationId = await resolveSuperAdminDefaultOrganizationId(
        organizationScope,
        auth,
        tenantId,
        container,
        request,
      )
    }
  }

  if (!organizationId) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: translate(ORGANIZATION_SCOPE_REQUIRED_KEY, DEFAULT_ORGANIZATION_SCOPE_REQUIRED_MESSAGE),
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }

  const scopedAuth: NonNullable<AuthContext> = {
    ...auth,
    tenantId,
    orgId: organizationId,
  }
  const ctx: CommandRuntimeContext = {
    container,
    auth: scopedAuth,
    organizationScope,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
    request,
  }
  ensureOrganizationScope(ctx, organizationId)

  return {
    container,
    auth: scopedAuth,
    ctx,
    scope: { tenantId, organizationId },
  }
}

export function buildWmsSalesCrudErrorResponse(error: CrudHttpError): NextResponse {
  return NextResponse.json(error.body, {
    status: error.status,
    ...(error.headers ? { headers: error.headers } : {}),
  })
}
