import { NextResponse } from 'next/server'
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
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

export const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

const DEFAULT_UNAUTHORIZED_KEY = 'sales.documents.errors.unauthorized'
const DEFAULT_ORG_REQUIRED_KEY = 'sales.documents.errors.organization_required'
const DEFAULT_SELECTION_INVALID_KEY = 'sales.documents.errors.organization_selection_invalid'
const DEFAULT_SELECTION_INVALID_MESSAGE =
  'Your selected organization is no longer available. Please re-select an organization and try again.'
const DEFAULT_TENANT_FORBIDDEN_KEY = 'errors.tenant_forbidden'
const DEFAULT_TENANT_FORBIDDEN_MESSAGE = 'You are not allowed to target this tenant.'

export type ScopeTranslateFn = (key: string, fallback?: string) => string

export type SalesScopeMessages = {
  unauthorizedKey?: string
  organizationRequiredKey?: string
  selectionInvalidKey?: string
}

export type AuthorizedSingleOrgScope = {
  tenantId: string
  organizationId: string
  scopedAuth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
  organizationIds: string[]
}

export type AuthorizedMultiOrgScope = {
  tenantId: string
  selectedOrganizationId: string | null
  organizationIds: string[] | null
  scopedAuth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
  isEmpty: boolean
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
    const cookieVal = normalizeScopeId(cookieCapable.cookies.get(SELECTED_ORGANIZATION_COOKIE)?.value)
    if (cookieVal) return cookieVal
  }
  const cookieHeader = typeof request.headers?.get === 'function' ? request.headers.get('cookie') : null
  return normalizeScopeId(parseSelectedOrganizationCookie(cookieHeader))
}

export function hasSelectedOrganizationCookie(request?: Request): boolean {
  return Boolean(readSelectedOrganizationCookie(request))
}

export function isAllOrganizationsCookieSelected(request?: Request): boolean {
  const value = readSelectedOrganizationCookie(request)
  return Boolean(value && isAllOrganizationsSelection(value))
}

function isFeatureRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

function organizationScopeRequiredError(
  translate?: ScopeTranslateFn,
  messages?: SalesScopeMessages,
): CrudHttpError {
  const key = messages?.organizationRequiredKey ?? DEFAULT_ORG_REQUIRED_KEY
  return new CrudHttpError(400, {
    error: translate
      ? translate(key, 'Organization context is required')
      : 'Organization context is required',
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

function tenantForbidden(translate?: ScopeTranslateFn): CrudHttpError {
  return new CrudHttpError(403, {
    error: translate
      ? translate(DEFAULT_TENANT_FORBIDDEN_KEY, DEFAULT_TENANT_FORBIDDEN_MESSAGE)
      : DEFAULT_TENANT_FORBIDDEN_MESSAGE,
  })
}

export function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request?: Request,
  translate?: ScopeTranslateFn,
  messages?: SalesScopeMessages,
): void {
  if (scope?.selectionRejected !== true) return
  if (isFeatureRejectedSelection(scope)) {
    throw forbidden()
  }
  const headers = request?.method?.toUpperCase() === 'GET'
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  const key = messages?.selectionInvalidKey ?? DEFAULT_SELECTION_INVALID_KEY
  throw new CrudHttpError(
    422,
    {
      error: translate
        ? translate(key, DEFAULT_SELECTION_INVALID_MESSAGE)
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
  messages?: SalesScopeMessages,
): string {
  const authTenantId = normalizeScopeId(auth?.tenantId)
  const scopeTenantId = normalizeScopeId(scope?.tenantId)
  const superAdmin = isSuperAdminAuth(auth)
  if (auth && !superAdmin) {
    if (!authTenantId) {
      throw forbidden()
    }
    if (scopeTenantId && scopeTenantId !== authTenantId) {
      throw forbidden()
    }
    return authTenantId
  }
  const tenantId = scopeTenantId ?? authTenantId
  if (!tenantId) {
    throw organizationScopeRequiredError(translate, messages)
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
  return { organizationId: homeOrgId, organizationScope: homeScope }
}

function resolveAuthorizedOrganizationIdsForSelected(
  scope: OrganizationScope,
  selectedId: string,
): string[] {
  const filterIds = normalizeScopeIds(scope.filterIds)
  const allowedIds = normalizeScopeIds(scope.allowedIds)
  const effectiveIds = filterIds !== null
    ? (intersectOrganizationIds(filterIds, allowedIds) ?? [])
    : [selectedId]
  if (effectiveIds.length === 0 || !effectiveIds.includes(selectedId)) {
    throw forbidden()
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
  let normalized: Record<string, unknown> | null = null
  const ensureCopy = () => {
    if (!normalized) normalized = { ...record }
    return normalized
  }

  let seenTenantId: string | null = null
  for (const key of ['tenantId', 'tenant_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      if (typeof record[key] !== 'string') {
        throw new CrudHttpError(400, {
          error: translate ? translate('errors.invalid_input', 'Invalid input') : 'Invalid input',
        })
      }
      const requested = normalizeScopeId(record[key])
      if (!requested) {
        throw new CrudHttpError(400, {
          error: translate ? translate('errors.invalid_input', 'Invalid input') : 'Invalid input',
        })
      }
      if (seenTenantId && seenTenantId !== requested) {
        throw new CrudHttpError(400, {
          error: translate ? translate('errors.invalid_input', 'Invalid input') : 'Invalid input',
        })
      }
      seenTenantId = requested
      if (requested !== resolved.tenantId) {
        throw tenantForbidden(translate)
      }
      if (record[key] !== requested) {
        ensureCopy()[key] = requested
      }
    }
  }

  let seenOrganizationId: string | null = null
  for (const key of ['organizationId', 'organization_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      if (typeof record[key] !== 'string') {
        throw new CrudHttpError(400, {
          error: translate ? translate('errors.invalid_input', 'Invalid input') : 'Invalid input',
        })
      }
      const requested = normalizeScopeId(record[key])
      if (!requested) {
        throw new CrudHttpError(400, {
          error: translate ? translate('errors.invalid_input', 'Invalid input') : 'Invalid input',
        })
      }
      if (seenOrganizationId && seenOrganizationId !== requested) {
        throw new CrudHttpError(400, {
          error: translate ? translate('errors.invalid_input', 'Invalid input') : 'Invalid input',
        })
      }
      seenOrganizationId = requested
      if (requested !== resolved.organizationId) {
        throw forbidden()
      }
      if (record[key] !== requested) {
        ensureCopy()[key] = requested
      }
    }
  }

  return normalized ?? rawInput
}

export async function resolveAuthorizedSingleOrgScope(input: {
  container?: AwilixContainer
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
  messages?: SalesScopeMessages
}): Promise<AuthorizedSingleOrgScope> {
  const { container, scope, auth, request, translate, messages } = input
  const unauthorizedKey = messages?.unauthorizedKey ?? DEFAULT_UNAUTHORIZED_KEY

  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate(unauthorizedKey, 'Unauthorized'),
    })
  }
  if (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId)) {
    throw new CrudHttpError(401, {
      error: translate(unauthorizedKey, 'Unauthorized'),
    })
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate, messages)
  }

  const tenantId = assertAuthorizedTenantId(scope, auth, translate, messages)
  throwIfSelectionRejected(scope, request, translate, messages)
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
  const effectiveHeaderOrgId = parseEffectiveOrganizationHeader(request?.headers)
  const selectedId = normalizeScopeId(scope.selectedId)
  if (isAllOrganizationsCookieSelected(request) && (!effectiveHeaderOrgId || selectedId !== effectiveHeaderOrgId)) {
    throw organizationScopeRequiredError(translate, messages)
  }

  if (selectedId) {
    if (!isOrganizationAllowedByScope(scope, selectedId)) {
      throw forbidden()
    }
    const organizationIds = resolveAuthorizedOrganizationIdsForSelected(scope, selectedId)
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
    && !hasSelectedOrganizationCookie(request)
    && homeOrgId
    && !isOrganizationAllowedByScope(scope, homeOrgId)
  ) {
    throw forbidden()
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
    )
    return {
      tenantId,
      organizationId: superAdminDefault.organizationId,
      scopedAuth: { ...auth, tenantId, orgId: superAdminDefault.organizationId },
      organizationScope: superAdminDefault.organizationScope,
      organizationIds,
    }
  }

  throw organizationScopeRequiredError(translate, messages)
}

export function resolveAuthorizedMultiOrgScope(input: {
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
  messages?: SalesScopeMessages
  emptyScopeBehavior?: 'empty' | 'forbid'
}): AuthorizedMultiOrgScope {
  const { scope, auth, request, translate, messages, emptyScopeBehavior = 'forbid' } = input
  const unauthorizedKey = messages?.unauthorizedKey ?? DEFAULT_UNAUTHORIZED_KEY

  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate(unauthorizedKey, 'Unauthorized'),
    })
  }
  if (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId)) {
    throw new CrudHttpError(401, {
      error: translate(unauthorizedKey, 'Unauthorized'),
    })
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate, messages)
  }

  const tenantId = assertAuthorizedTenantId(scope, auth, translate, messages)
  throwIfSelectionRejected(scope, request, translate, messages)

  const handleEmpty = (): AuthorizedMultiOrgScope => {
    if (emptyScopeBehavior === 'empty') {
      return {
        tenantId,
        selectedOrganizationId: null,
        organizationIds: [],
        scopedAuth: { ...auth, tenantId, orgId: null },
        organizationScope: scope,
        isEmpty: true,
      }
    }
    throw forbidden()
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return handleEmpty()
  }

  const selectedId = normalizeScopeId(scope.selectedId)
  const filterIds = normalizeScopeIds(scope.filterIds)
  const allowedIds = normalizeScopeIds(scope.allowedIds)

  if (selectedId) {
    if (!isOrganizationAllowedByScope(scope, selectedId)) {
      throw forbidden()
    }
    const effectiveIds = filterIds !== null
      ? (intersectOrganizationIds(filterIds, allowedIds) ?? [])
      : [selectedId]
    if (effectiveIds.length === 0 || !effectiveIds.includes(selectedId)) {
      return handleEmpty()
    }
    return {
      tenantId,
      selectedOrganizationId: selectedId,
      organizationIds: effectiveIds,
      scopedAuth: { ...auth, tenantId, orgId: selectedId },
      organizationScope: scope,
      isEmpty: false,
    }
  }

  if (isUnrestrictedAllOrganizationsScope(scope)) {
    return {
      tenantId,
      selectedOrganizationId: null,
      organizationIds: null,
      scopedAuth: { ...auth, tenantId, orgId: null },
      organizationScope: scope,
      isEmpty: false,
    }
  }

  const effectiveIds = intersectOrganizationIds(filterIds, allowedIds)
  if (!effectiveIds || effectiveIds.length === 0) {
    return handleEmpty()
  }

  return {
    tenantId,
    selectedOrganizationId: null,
    organizationIds: effectiveIds,
    scopedAuth: { ...auth, tenantId, orgId: null },
    organizationScope: scope,
    isEmpty: false,
  }
}

export function buildScopedCommandContext(input: {
  container: AwilixContainer
  resolved: AuthorizedSingleOrgScope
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

export function buildCrudErrorResponse(
  err: CrudHttpError,
  extraHeaders?: HeadersInit,
): NextResponse {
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
  return NextResponse.json(err.body, {
    status: err.status,
    ...(hasHeaders ? { headers } : {}),
  })
}
