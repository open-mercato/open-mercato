import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  SELECTED_ORGANIZATION_COOKIE,
  isAllOrganizationsSelection,
  parseSelectedOrganizationCookie,
} from '@open-mercato/shared/lib/scope/cookies'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import {
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
} from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`
const SELECTION_INVALID_KEY = 'directory.errors.organizationSelectionInvalid'
const DEFAULT_SELECTION_INVALID_MESSAGE =
  'Your selected organization is no longer available. Please re-select an organization and try again.'
const ORGANIZATION_SCOPE_REQUIRED_KEY = 'api.errors.organizationRequired'
const DEFAULT_ORGANIZATION_SCOPE_REQUIRED_MESSAGE =
  'Select an organization to access this resource'

export const WMS_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type WmsScopeTranslateFn = (key: string, fallback?: string) => string

type CookieCapableRequest = Request & {
  cookies?: { get?: (name: string) => { value?: string } | undefined }
}

export type WmsAuthorizedSingleOrgScope = {
  tenantId: string
  organizationId: string
  scopedAuth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
  organizationIds: string[]
}

export function normalizeScopeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function normalizeScopeIds(ids: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(ids)) return null
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const value of ids) {
    const id = normalizeScopeId(value)
    if (!id || isAllOrganizationsSelection(id) || seen.has(id)) continue
    seen.add(id)
    normalized.push(id)
  }
  return normalized
}

export function intersectOrganizationIds(
  left: readonly string[] | null,
  right: readonly string[] | null,
): string[] | null {
  if (left === null) return right ? [...right] : null
  if (right === null) return [...left]
  const allowed = new Set(right)
  return left.filter((id) => allowed.has(id))
}

export function readJsonObjectBody(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}

export function isUnresolvedScopeSentinel(scope: OrganizationScope | null | undefined): boolean {
  if (!scope) return true
  if (scope.tenantId === null) return true
  return typeof scope.tenantId === 'string' && scope.tenantId.trim().length === 0
}

export function isFeatureRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

export function isUnrestrictedAllOrganizationsScope(
  scope: OrganizationScope | null | undefined,
): boolean {
  if (!scope) return false
  return scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
    && normalizeScopeId(scope.tenantId) !== null
}

export function readSelectedOrganizationCookie(request?: Request): string | null {
  if (!request) return null
  const cookieCapable = request as CookieCapableRequest
  if (cookieCapable.cookies && typeof cookieCapable.cookies.get === 'function') {
    const value = normalizeScopeId(cookieCapable.cookies.get(SELECTED_ORGANIZATION_COOKIE)?.value)
    if (value) return value
  }
  const cookieHeader = typeof request.headers?.get === 'function' ? request.headers.get('cookie') : null
  return normalizeScopeId(parseSelectedOrganizationCookie(cookieHeader))
}

export function isOrganizationAllowedByScope(
  scope: OrganizationScope | null | undefined,
  organizationId: string | null | undefined,
  options?: { enforceFilterIds?: boolean },
): boolean {
  if (!scope || isUnresolvedScopeSentinel(scope)) return false
  const normalizedOrgId = normalizeScopeId(organizationId)
  if (!normalizedOrgId) return false
  if (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(normalizedOrgId)) {
    return false
  }
  if (options?.enforceFilterIds !== false && Array.isArray(scope.filterIds) && !scope.filterIds.includes(normalizedOrgId)) {
    return false
  }
  return true
}

export function organizationScopeRequiredError(translate?: WmsScopeTranslateFn): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate
      ? translate(ORGANIZATION_SCOPE_REQUIRED_KEY, DEFAULT_ORGANIZATION_SCOPE_REQUIRED_MESSAGE)
      : DEFAULT_ORGANIZATION_SCOPE_REQUIRED_MESSAGE,
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

export function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request: Request | undefined,
  translate?: WmsScopeTranslateFn,
): void {
  if (scope?.selectionRejected !== true) return
  if (isFeatureRejectedSelection(scope)) {
    throw forbidden(translate ? translate('wms.errors.forbidden', 'Forbidden') : 'Forbidden')
  }
  const headers = request?.method?.toUpperCase() === 'GET'
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  throw new CrudHttpError(
    422,
    {
      error: translate
        ? translate(SELECTION_INVALID_KEY, DEFAULT_SELECTION_INVALID_MESSAGE)
        : DEFAULT_SELECTION_INVALID_MESSAGE,
      code: 'organization_selection_invalid',
    },
    headers ? { headers } : undefined,
  )
}

export function resolveAuthorizedWmsTenantId(
  scope: OrganizationScope,
  auth: NonNullable<AuthContext>,
  translate?: WmsScopeTranslateFn,
): string {
  const authTenantId = normalizeScopeId(auth.tenantId)
  const scopeTenantId = normalizeScopeId(scope.tenantId)
  if (!isSuperAdminAuth(auth)) {
    if (!authTenantId) {
      throw forbidden(translate ? translate('wms.errors.forbidden', 'Forbidden') : 'Forbidden')
    }
    if (scopeTenantId && scopeTenantId !== authTenantId) {
      throw forbidden(translate ? translate('wms.errors.forbidden', 'Forbidden') : 'Forbidden')
    }
    return authTenantId
  }
  const tenantId = scopeTenantId ?? authTenantId
  if (!tenantId) {
    throw organizationScopeRequiredError(translate)
  }
  return tenantId
}

export async function resolveSuperAdminDefaultWmsScope(options: {
  container?: AwilixContainer
  scope: OrganizationScope
  auth: NonNullable<AuthContext>
  tenantId: string
  request?: Request
}): Promise<{ organizationId: string; organizationScope: OrganizationScope } | null> {
  const { container, scope, auth, tenantId, request } = options
  if (!container || !isSuperAdminAuth(auth)) return null
  if (!isUnrestrictedAllOrganizationsScope(scope)) return null
  if (readSelectedOrganizationCookie(request)) return null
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
  return { organizationId: homeOrgId, organizationScope: homeScope }
}

export function resolveAuthorizedOrganizationIdsForSelected(
  scope: OrganizationScope,
  selectedId: string,
  translate?: WmsScopeTranslateFn,
): string[] {
  const filterIds = normalizeScopeIds(scope.filterIds)
  const allowedIds = normalizeScopeIds(scope.allowedIds)
  if (allowedIds !== null && !allowedIds.includes(selectedId)) {
    throw forbidden(translate ? translate('wms.errors.forbidden', 'Forbidden') : 'Forbidden')
  }
  const effectiveIds = filterIds !== null
    ? (intersectOrganizationIds(filterIds, allowedIds) ?? [])
    : [selectedId]
  if (effectiveIds.length === 0 || !effectiveIds.includes(selectedId)) {
    throw forbidden(translate ? translate('wms.errors.forbidden', 'Forbidden') : 'Forbidden')
  }
  return effectiveIds
}

export function assertExplicitBodyTenantId(
  body: Record<string, unknown>,
  resolvedTenantId: string,
  translate?: WmsScopeTranslateFn,
): void {
  for (const key of ['tenantId', 'tenant_id'] as const) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue
    const raw = body[key]
    if (raw === undefined || raw === null) continue
    if (typeof raw !== 'string') {
      throw new CrudHttpError(400, {
        error: translate ? translate('wms.errors.validationFailed', 'Validation failed') : 'Validation failed',
      })
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new CrudHttpError(400, {
        error: translate ? translate('wms.errors.validationFailed', 'Validation failed') : 'Validation failed',
      })
    }
    if (trimmed !== resolvedTenantId) {
      throw forbidden(translate ? translate('wms.errors.forbidden', 'Forbidden') : 'Forbidden')
    }
  }
}

export function parseExplicitBodyOrganizationId(
  body: Record<string, unknown>,
  translate?: WmsScopeTranslateFn,
): string | null {
  let resolved: string | null = null
  for (const key of ['organizationId', 'organization_id'] as const) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue
    const raw = body[key]
    if (raw === undefined || raw === null) continue
    if (typeof raw !== 'string') {
      throw new CrudHttpError(400, {
        error: translate ? translate('wms.errors.validationFailed', 'Validation failed') : 'Validation failed',
      })
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new CrudHttpError(400, {
        error: translate ? translate('wms.errors.validationFailed', 'Validation failed') : 'Validation failed',
      })
    }
    if (resolved !== null && resolved !== trimmed) {
      throw new CrudHttpError(400, {
        error: translate ? translate('wms.errors.validationFailed', 'Validation failed') : 'Validation failed',
      })
    }
    resolved = trimmed
  }
  return resolved
}

export async function verifyUnrestrictedTargetOrganizationBelongsToTenant(options: {
  container: AwilixContainer
  scope: OrganizationScope
  tenantId: string
  targetOrganizationId: string
  sessionOrganizationId: string | null
  translate?: WmsScopeTranslateFn
}): Promise<void> {
  const { container, scope, tenantId, targetOrganizationId, sessionOrganizationId, translate } = options
  if (Array.isArray(scope.allowedIds)) return
  if (
    sessionOrganizationId
    && normalizeScopeId(scope.selectedId) === sessionOrganizationId
    && targetOrganizationId === sessionOrganizationId
  ) {
    return
  }
  if (Array.isArray(scope.filterIds) && scope.filterIds.includes(targetOrganizationId)) return
  const em = tryResolve<EntityManager>(container, 'em')
  if (!em || typeof em.findOne !== 'function') {
    throw forbidden(translate ? translate('wms.errors.forbidden', 'Forbidden') : 'Forbidden')
  }
  await ensureOrganizationBelongsToTenant(em, {
    tenantId,
    organizationId: targetOrganizationId,
  })
}

export async function resolveAuthorizedWmsSingleOrgScope(options: {
  container: AwilixContainer
  auth: AuthContext | null | undefined
  organizationScope: OrganizationScope | null | undefined
  request: Request
  translate: WmsScopeTranslateFn
}): Promise<WmsAuthorizedSingleOrgScope> {
  const { container, auth, organizationScope, request, translate } = options
  const authTenantId = normalizeScopeId(auth?.tenantId)
  if (!auth || !normalizeScopeId(auth.sub) || !authTenantId) {
    throw new CrudHttpError(401, {
      error: translate('wms.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!organizationScope || isUnresolvedScopeSentinel(organizationScope)) {
    throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
  }
  const tenantId = resolveAuthorizedWmsTenantId(organizationScope, auth, translate)
  throwIfSelectionRejected(organizationScope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
  }
  const explicitCookie = readSelectedOrganizationCookie(request)
  if (explicitCookie && isAllOrganizationsSelection(explicitCookie)) {
    throw organizationScopeRequiredError(translate)
  }

  let effectiveScope = organizationScope
  let organizationId = normalizeScopeId(organizationScope.selectedId)
  if (organizationId) {
    if (!isOrganizationAllowedByScope(organizationScope, organizationId)) {
      throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
    }
  } else {
    const superAdminDefault = await resolveSuperAdminDefaultWmsScope({
      container,
      scope: organizationScope,
      auth,
      tenantId,
      request,
    })
    if (superAdminDefault) {
      organizationId = superAdminDefault.organizationId
      effectiveScope = superAdminDefault.organizationScope
    }
  }

  if (!organizationId) {
    throw organizationScopeRequiredError(translate)
  }

  const organizationIds = resolveAuthorizedOrganizationIdsForSelected(
    effectiveScope,
    organizationId,
    translate,
  )
  const scopedAuth: NonNullable<AuthContext> = {
    ...auth,
    tenantId,
    orgId: organizationId,
  }
  const ctx: CommandRuntimeContext = {
    container,
    auth: scopedAuth,
    organizationScope: effectiveScope,
    selectedOrganizationId: organizationId,
    organizationIds,
    request,
  }
  ensureOrganizationScope(ctx, organizationId)

  return {
    tenantId,
    organizationId,
    scopedAuth,
    organizationScope: effectiveScope,
    organizationIds,
  }
}

export function buildWmsCrudErrorResponse(error: CrudHttpError): NextResponse {
  return NextResponse.json(error.body, {
    status: error.status,
    ...(error.headers ? { headers: error.headers } : {}),
  })
}
