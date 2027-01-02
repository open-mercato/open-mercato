import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { parseEffectiveOrganizationHeader } from '@open-mercato/shared/lib/access/effectiveOrganization'
import {
  SELECTED_ORGANIZATION_COOKIE,
  isAllOrganizationsSelection,
  parseSelectedOrganizationCookie,
} from '@open-mercato/shared/lib/scope/cookies'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  CrudHttpError,
  forbidden,
  translateCrudErrorBody,
} from '@open-mercato/shared/lib/crud/errors'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

export const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

const SELECTION_INVALID_KEY = 'directory.errors.organizationSelectionInvalid'
const DEFAULT_SELECTION_INVALID_MESSAGE =
  'Your selected organization is no longer available. Please re-select an organization and try again.'
const ORGANIZATION_SCOPE_REQUIRED_KEY = 'api.errors.organizationRequired'
const DEFAULT_ORGANIZATION_SCOPE_REQUIRED_MESSAGE = 'Select an organization to access this resource'
const FORBIDDEN_KEY = 'wms.errors.forbidden'
const DEFAULT_FORBIDDEN_MESSAGE = 'Forbidden'
const UNAUTHORIZED_KEY = 'wms.errors.unauthorized'
const DEFAULT_UNAUTHORIZED_MESSAGE = 'Unauthorized'
const VALIDATION_FAILED_KEY = 'wms.errors.validationFailed'
const DEFAULT_VALIDATION_FAILED_MESSAGE = 'Validation failed'

export type ScanDashboardScopeTranslateFn = (key: string, fallback?: string) => string

export type AuthorizedScanDashboardSingleOrgScope = {
  tenantId: string
  organizationId: string
  scopedAuth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
  organizationIds: string[]
}

type CookieCapableRequest = Request & {
  cookies?: { get?: (name: string) => { value?: string } | undefined }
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

export function isUnresolvedScopeSentinel(scope: OrganizationScope | null | undefined): boolean {
  if (!scope) return true
  return normalizeScopeId(scope.tenantId) === null
}

export function isFeatureRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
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

export function hasSelectedOrganizationCookie(request?: Request): boolean {
  return Boolean(readSelectedOrganizationCookie(request))
}

export function hasExplicitOrganizationSelection(request?: Request): boolean {
  if (hasSelectedOrganizationCookie(request)) return true
  return Boolean(request && parseEffectiveOrganizationHeader(request.headers))
}

export function isAllOrganizationsCookieSelected(request?: Request): boolean {
  const value = readSelectedOrganizationCookie(request)
  return Boolean(value && isAllOrganizationsSelection(value))
}

export function isUnrestrictedAllOrganizationsScope(
  scope: OrganizationScope | null | undefined,
): boolean {
  if (!scope || isUnresolvedScopeSentinel(scope)) return false
  return scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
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

function forbiddenError(translate?: ScanDashboardScopeTranslateFn): CrudHttpError {
  return forbidden(translate ? translate(FORBIDDEN_KEY, DEFAULT_FORBIDDEN_MESSAGE) : DEFAULT_FORBIDDEN_MESSAGE)
}

export function organizationScopeRequiredError(
  translate?: ScanDashboardScopeTranslateFn,
): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate
      ? translate(ORGANIZATION_SCOPE_REQUIRED_KEY, DEFAULT_ORGANIZATION_SCOPE_REQUIRED_MESSAGE)
      : DEFAULT_ORGANIZATION_SCOPE_REQUIRED_MESSAGE,
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

export function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request?: Request,
  translate?: ScanDashboardScopeTranslateFn,
): void {
  if (scope?.selectionRejected !== true) return
  if (isFeatureRejectedSelection(scope)) {
    throw forbiddenError(translate)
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

export function resolveAuthorizedScanDashboardTenantId(
  scope: OrganizationScope,
  auth: NonNullable<AuthContext>,
  translate?: ScanDashboardScopeTranslateFn,
): string {
  const authTenantId = normalizeScopeId(auth.tenantId)
  const scopeTenantId = normalizeScopeId(scope.tenantId)
  if (!isSuperAdminAuth(auth)) {
    if (!authTenantId) {
      throw forbiddenError(translate)
    }
    if (scopeTenantId && scopeTenantId !== authTenantId) {
      throw forbiddenError(translate)
    }
    return authTenantId
  }
  const tenantId = scopeTenantId ?? authTenantId
  if (!tenantId) {
    throw organizationScopeRequiredError(translate)
  }
  return tenantId
}

async function resolveSuperAdminDefaultScope(input: {
  container?: AwilixContainer
  scope: OrganizationScope
  auth: NonNullable<AuthContext>
  tenantId: string
  request?: Request
}): Promise<{ organizationId: string; organizationScope: OrganizationScope } | null> {
  const { container, scope, auth, tenantId, request } = input
  if (!container || !isSuperAdminAuth(auth)) return null
  if (!isUnrestrictedAllOrganizationsScope(scope)) return null
  if (hasExplicitOrganizationSelection(request)) return null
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
    tenantId,
  })
  if (
    !homeScope
    || homeScope.selectionRejected === true
    || isUnresolvedScopeSentinel(homeScope)
    || normalizeScopeId(homeScope.tenantId) !== tenantId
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
  translate?: ScanDashboardScopeTranslateFn,
): string[] {
  const filterIds = normalizeScopeIds(scope.filterIds)
  const allowedIds = normalizeScopeIds(scope.allowedIds)
  if (allowedIds !== null && !allowedIds.includes(selectedId)) {
    throw forbiddenError(translate)
  }
  const effectiveIds = filterIds !== null
    ? (intersectOrganizationIds(filterIds, allowedIds) ?? [])
    : [selectedId]
  if (effectiveIds.length === 0 || !effectiveIds.includes(selectedId)) {
    throw forbiddenError(translate)
  }
  return effectiveIds
}

export function assertScanBodyTenantId(
  body: unknown,
  resolvedTenantId: string,
  translate?: ScanDashboardScopeTranslateFn,
): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  const record = body as Record<string, unknown>
  for (const key of ['tenantId', 'tenant_id'] as const) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue
    const raw = record[key]
    if (raw === undefined || raw === null) continue
    if (typeof raw !== 'string') {
      throw new CrudHttpError(400, {
        error: translate
          ? translate(VALIDATION_FAILED_KEY, DEFAULT_VALIDATION_FAILED_MESSAGE)
          : DEFAULT_VALIDATION_FAILED_MESSAGE,
      })
    }
    const trimmed = raw.trim()
    if (!trimmed) {
      throw new CrudHttpError(400, {
        error: translate
          ? translate(VALIDATION_FAILED_KEY, DEFAULT_VALIDATION_FAILED_MESSAGE)
          : DEFAULT_VALIDATION_FAILED_MESSAGE,
      })
    }
    if (trimmed !== resolvedTenantId) {
      throw forbiddenError(translate)
    }
  }
}

export function assertAuthenticatedScanDashboardCaller(
  auth: AuthContext | null | undefined,
  translate?: ScanDashboardScopeTranslateFn,
): NonNullable<AuthContext> {
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate
        ? translate(UNAUTHORIZED_KEY, DEFAULT_UNAUTHORIZED_MESSAGE)
        : DEFAULT_UNAUTHORIZED_MESSAGE,
    })
  }
  if (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId)) {
    throw new CrudHttpError(401, {
      error: translate
        ? translate(UNAUTHORIZED_KEY, DEFAULT_UNAUTHORIZED_MESSAGE)
        : DEFAULT_UNAUTHORIZED_MESSAGE,
    })
  }
  return auth
}

export async function resolveAuthorizedScanDashboardSingleOrgScope(input: {
  container?: AwilixContainer
  auth: AuthContext | null | undefined
  scope: OrganizationScope | null | undefined
  request?: Request
  translate?: ScanDashboardScopeTranslateFn
}): Promise<AuthorizedScanDashboardSingleOrgScope> {
  const { container, auth, scope, request, translate } = input
  const authenticated = assertAuthenticatedScanDashboardCaller(auth, translate)
  if (isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate)
  }
  const activeScope = scope as OrganizationScope
  const tenantId = resolveAuthorizedScanDashboardTenantId(activeScope, authenticated, translate)
  throwIfSelectionRejected(activeScope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(activeScope)) {
    throw forbiddenError(translate)
  }

  const effectiveHeaderOrgId = parseEffectiveOrganizationHeader(request?.headers)
  const selectedId = normalizeScopeId(activeScope.selectedId)
  if (
    isAllOrganizationsCookieSelected(request)
    && (!effectiveHeaderOrgId || selectedId !== effectiveHeaderOrgId)
  ) {
    throw organizationScopeRequiredError(translate)
  }

  if (selectedId) {
    if (!isOrganizationAllowedByScope(activeScope, selectedId)) {
      throw forbiddenError(translate)
    }
    const organizationIds = resolveAuthorizedOrganizationIdsForSelected(
      activeScope,
      selectedId,
      translate,
    )
    return {
      tenantId,
      organizationId: selectedId,
      scopedAuth: { ...authenticated, tenantId, orgId: selectedId },
      organizationScope: activeScope,
      organizationIds,
    }
  }

  const homeOrgId = normalizeScopeId(authenticated.orgId)
  if (
    homeOrgId
    && (Array.isArray(activeScope.allowedIds) || Array.isArray(activeScope.filterIds))
    && !isOrganizationAllowedByScope(activeScope, homeOrgId)
  ) {
    throw forbiddenError(translate)
  }

  const superAdminDefault = await resolveSuperAdminDefaultScope({
    container,
    scope: activeScope,
    auth: authenticated,
    tenantId,
    request,
  })
  if (superAdminDefault) {
    const organizationIds = resolveAuthorizedOrganizationIdsForSelected(
      superAdminDefault.organizationScope,
      superAdminDefault.organizationId,
      translate,
    )
    return {
      tenantId,
      organizationId: superAdminDefault.organizationId,
      scopedAuth: { ...authenticated, tenantId, orgId: superAdminDefault.organizationId },
      organizationScope: superAdminDefault.organizationScope,
      organizationIds,
    }
  }

  throw organizationScopeRequiredError(translate)
}

export function buildScopedWmsCommandContext(input: {
  container: AwilixContainer
  resolved: AuthorizedScanDashboardSingleOrgScope
  request: Request
}): CommandRuntimeContext {
  const { container, resolved, request } = input
  const narrowedScope: OrganizationScope = {
    ...resolved.organizationScope,
    tenantId: resolved.tenantId,
    selectedId: resolved.organizationId,
    filterIds: [...resolved.organizationIds],
    allowedIds: [...resolved.organizationIds],
  }
  return {
    container,
    auth: resolved.scopedAuth,
    organizationScope: narrowedScope,
    selectedOrganizationId: resolved.organizationId,
    organizationIds: [...resolved.organizationIds],
    request,
  }
}

export function buildScanDashboardCrudErrorResponse(
  error: CrudHttpError,
  translate?: ScanDashboardScopeTranslateFn,
): NextResponse {
  const headers = new Headers()
  if (error.headers) {
    new Headers(error.headers).forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') {
        headers.append(key, value)
      } else {
        headers.set(key, value)
      }
    })
  }
  const body = translate ? translateCrudErrorBody(error.body, translate) : error.body
  const hasHeaders = Array.from(headers.keys()).length > 0
  return NextResponse.json(body, {
    status: error.status,
    ...(hasHeaders ? { headers } : {}),
  })
}
