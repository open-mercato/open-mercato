import type { AwilixContainer } from 'awilix'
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
import { parseEffectiveOrganizationHeader } from '@open-mercato/shared/lib/access/effectiveOrganization'
import {
  CrudHttpError,
  forbidden,
} from '@open-mercato/shared/lib/crud/errors'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

export const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

const UNAUTHORIZED_KEY = 'api.errors.unauthorized'
const DEFAULT_UNAUTHORIZED_MESSAGE = 'Unauthorized'
const FORBIDDEN_KEY = 'api.errors.forbidden'
const DEFAULT_FORBIDDEN_MESSAGE = 'Forbidden'
const SCOPE_REQUIRED_KEY = 'upgrades.scopeRequired'
const DEFAULT_SCOPE_REQUIRED_MESSAGE = 'Select an organization and tenant to apply this upgrade.'
const SELECTION_INVALID_KEY = 'directory.errors.organizationSelectionInvalid'
const DEFAULT_SELECTION_INVALID_MESSAGE =
  'Your selected organization is no longer available. Please re-select an organization and try again.'
const INVALID_INPUT_KEY = 'errors.invalid_input'
const DEFAULT_INVALID_INPUT_MESSAGE = 'Invalid input'

export type ScopeTranslateFn = (key: string, fallback?: string) => string

export type AuthorizedSingleOrgScope = {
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

function normalizeScopeIds(values: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(values)) return null
  return Array.from(
    new Set(
      values
        .map((value) => normalizeScopeId(value))
        .filter((value): value is string => value !== null),
    ),
  )
}

function intersectOrganizationIds(
  primary: readonly string[] | null,
  secondary: readonly string[] | null,
): string[] | null {
  if (primary === null) return secondary ? [...secondary] : null
  if (secondary === null) return [...primary]
  const allowed = new Set(secondary)
  return primary.filter((id) => allowed.has(id))
}

export function isUnresolvedScopeSentinel(scope: OrganizationScope | null | undefined): boolean {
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

export function isUnrestrictedAllOrganizationsScope(
  scope: OrganizationScope | null | undefined,
): boolean {
  if (!scope || isUnresolvedScopeSentinel(scope)) return false
  return scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
}

function readSelectedOrganizationCookie(request?: Request): string | null {
  if (!request) return null
  const cookieCapable = request as CookieCapableRequest
  if (cookieCapable.cookies && typeof cookieCapable.cookies.get === 'function') {
    const cookieValue = normalizeScopeId(cookieCapable.cookies.get(SELECTED_ORGANIZATION_COOKIE)?.value)
    if (cookieValue) return cookieValue
  }
  const cookieHeader = typeof request.headers?.get === 'function' ? request.headers.get('cookie') : null
  return normalizeScopeId(parseSelectedOrganizationCookie(cookieHeader))
}

export function hasSelectedOrganizationCookie(request?: Request): boolean {
  return Boolean(readSelectedOrganizationCookie(request))
}

function hasExplicitOrganizationSelection(request?: Request): boolean {
  if (hasSelectedOrganizationCookie(request)) return true
  return Boolean(request && parseEffectiveOrganizationHeader(request.headers))
}

export function isAllOrganizationsCookieSelected(request?: Request): boolean {
  const value = readSelectedOrganizationCookie(request)
  return Boolean(value && isAllOrganizationsSelection(value))
}

function isFeatureRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

function forbiddenError(translate?: ScopeTranslateFn): CrudHttpError {
  return forbidden(translate ? translate(FORBIDDEN_KEY, DEFAULT_FORBIDDEN_MESSAGE) : DEFAULT_FORBIDDEN_MESSAGE)
}

export function organizationScopeRequiredError(translate?: ScopeTranslateFn): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate
      ? translate(SCOPE_REQUIRED_KEY, DEFAULT_SCOPE_REQUIRED_MESSAGE)
      : DEFAULT_SCOPE_REQUIRED_MESSAGE,
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

function invalidInputError(translate?: ScopeTranslateFn): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate
      ? translate(INVALID_INPUT_KEY, DEFAULT_INVALID_INPUT_MESSAGE)
      : DEFAULT_INVALID_INPUT_MESSAGE,
  })
}

export function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request?: Request,
  translate?: ScopeTranslateFn,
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

export function assertAuthorizedTenantId(
  scope: OrganizationScope | null | undefined,
  auth: AuthContext | null | undefined,
  translate?: ScopeTranslateFn,
): string {
  const authTenantId = normalizeScopeId(auth?.tenantId)
  const scopeTenantId = normalizeScopeId(scope?.tenantId)
  const superAdmin = isSuperAdminAuth(auth)
  if (auth && !superAdmin) {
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

async function resolveSuperAdminDefaultScope(
  scope: OrganizationScope,
  auth: NonNullable<AuthContext>,
  tenantId: string,
  container?: AwilixContainer,
  request?: Request,
): Promise<{ organizationId: string; organizationScope: OrganizationScope } | null> {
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
    || (homeScope.tenantId !== undefined && normalizeScopeId(homeScope.tenantId) !== tenantId)
    || normalizeScopeId(homeScope.selectedId) !== homeOrgId
    || !isOrganizationAllowedByScope(homeScope, homeOrgId)
  ) {
    return null
  }
  return { organizationId: homeOrgId, organizationScope: homeScope }
}

function resolveAuthorizedOrganizationIdsForSelected(
  scope: OrganizationScope,
  selectedId: string,
  translate?: ScopeTranslateFn,
): string[] {
  const filterIds = normalizeScopeIds(scope.filterIds)
  const allowedIds = normalizeScopeIds(scope.allowedIds)
  const effectiveIds = filterIds !== null
    ? (intersectOrganizationIds(filterIds, allowedIds) ?? [])
    : [selectedId]
  if (effectiveIds.length === 0 || !effectiveIds.includes(selectedId)) {
    throw forbiddenError(translate)
  }
  return effectiveIds
}

export function assertExplicitBodyScopeMatches(
  rawInput: unknown,
  resolved: { organizationId: string; tenantId: string },
  translate?: ScopeTranslateFn,
): unknown {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return rawInput
  const record = rawInput as Record<string, unknown>

  let seenTenantId: string | null = null
  for (const key of ['tenantId', 'tenant_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      if (typeof record[key] !== 'string') {
        throw invalidInputError(translate)
      }
      const requested = normalizeScopeId(record[key])
      if (!requested) {
        throw invalidInputError(translate)
      }
      if (seenTenantId && seenTenantId !== requested) {
        throw invalidInputError(translate)
      }
      seenTenantId = requested
      if (requested !== resolved.tenantId) {
        throw forbiddenError(translate)
      }
    }
  }

  let seenOrganizationId: string | null = null
  for (const key of ['organizationId', 'organization_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      if (typeof record[key] !== 'string') {
        throw invalidInputError(translate)
      }
      const requested = normalizeScopeId(record[key])
      if (!requested) {
        throw invalidInputError(translate)
      }
      if (seenOrganizationId && seenOrganizationId !== requested) {
        throw invalidInputError(translate)
      }
      seenOrganizationId = requested
      if (requested !== resolved.organizationId) {
        throw forbiddenError(translate)
      }
    }
  }

  return rawInput
}

export async function resolveAuthorizedSingleOrgScope(input: {
  container?: AwilixContainer
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
}): Promise<AuthorizedSingleOrgScope> {
  const { container, scope, auth, request, translate } = input
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate(UNAUTHORIZED_KEY, DEFAULT_UNAUTHORIZED_MESSAGE),
    })
  }
  if (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId)) {
    throw new CrudHttpError(401, {
      error: translate(UNAUTHORIZED_KEY, DEFAULT_UNAUTHORIZED_MESSAGE),
    })
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate)
  }

  const tenantId = assertAuthorizedTenantId(scope, auth, translate)
  throwIfSelectionRejected(scope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbiddenError(translate)
  }

  const effectiveHeaderOrgId = parseEffectiveOrganizationHeader(request?.headers)
  const selectedId = normalizeScopeId(scope.selectedId)
  if (isAllOrganizationsCookieSelected(request) && (!effectiveHeaderOrgId || selectedId !== effectiveHeaderOrgId)) {
    throw organizationScopeRequiredError(translate)
  }

  if (selectedId) {
    if (!isOrganizationAllowedByScope(scope, selectedId)) {
      throw forbiddenError(translate)
    }
    const organizationIds = resolveAuthorizedOrganizationIdsForSelected(scope, selectedId, translate)
    return {
      tenantId,
      organizationId: selectedId,
      scopedAuth: { ...auth, tenantId, orgId: selectedId },
      organizationScope: scope,
      organizationIds,
    }
  }

  const homeOrgId = normalizeScopeId(auth.orgId)
  if (
    !isSuperAdminAuth(auth)
    && !hasExplicitOrganizationSelection(request)
    && homeOrgId
    && !isOrganizationAllowedByScope(scope, homeOrgId)
  ) {
    throw forbiddenError(translate)
  }

  const superAdminDefault = await resolveSuperAdminDefaultScope(
    scope,
    auth,
    tenantId,
    container,
    request,
  )
  if (superAdminDefault) {
    const organizationIds = resolveAuthorizedOrganizationIdsForSelected(
      superAdminDefault.organizationScope,
      superAdminDefault.organizationId,
      translate,
    )
    return {
      tenantId,
      organizationId: superAdminDefault.organizationId,
      scopedAuth: { ...auth, tenantId, orgId: superAdminDefault.organizationId },
      organizationScope: superAdminDefault.organizationScope,
      organizationIds,
    }
  }

  throw organizationScopeRequiredError(translate)
}

export function buildCrudErrorResponse(
  err: CrudHttpError,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers(extraHeaders)
  if (err.headers) {
    new Headers(err.headers).forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') {
        headers.append(key, value)
      } else {
        headers.set(key, value)
      }
    })
  }
  const hasHeaders = Array.from(headers.keys()).length > 0
  return Response.json(err.body, {
    status: err.status,
    ...(hasHeaders ? { headers } : {}),
  })
}
