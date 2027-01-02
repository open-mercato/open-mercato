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
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  isSelectionRejectedByFeatureScope,
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

export const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`
const SELECTION_INVALID_KEY = 'directory.errors.organizationSelectionInvalid'
const DEFAULT_SELECTION_INVALID_MESSAGE =
  'Your selected organization is no longer available. Please re-select an organization and try again.'
const ORGANIZATION_REQUIRED_KEY = 'calendar_sync.errors.organizationRequired'
const DEFAULT_ORGANIZATION_REQUIRED_MESSAGE = 'Organization scope is required'

export type ScopeTranslateFn = (key: string, fallback?: string) => string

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

export function createScopeTranslate(
  translations?: { t?: (key: string) => string; translate?: (key: string, fallback?: string) => string } | null,
): ScopeTranslateFn {
  if (typeof translations?.translate === 'function') {
    return (key, fallback) => translations.translate!(key, fallback)
  }
  if (typeof translations?.t === 'function') {
    return (key) => translations.t!(key)
  }
  return (key, fallback) => fallback ?? key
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
  if (!normalizedOrgId || isAllOrganizationsSelection(normalizedOrgId)) return false
  if (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(normalizedOrgId)) {
    return false
  }
  if (Array.isArray(scope.filterIds) && !scope.filterIds.includes(normalizedOrgId)) {
    return false
  }
  return true
}

export function resolveSuperAdminHomeOrgForTenant(
  auth: AuthContext | null | undefined,
  tenantId: string,
): string | null {
  if (!auth || !isSuperAdminAuth(auth)) return null
  const actorTenantId = auth.actorTenantId === undefined
    ? normalizeScopeId(auth.tenantId)
    : normalizeScopeId(auth.actorTenantId)
  if (!actorTenantId || actorTenantId !== tenantId) return null
  return resolveActiveOrganizationId({
    orgId: auth.orgId,
    actorOrgId: auth.actorOrgId,
    tenantId,
    actorTenantId,
  })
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

export function organizationScopeRequiredError(translate?: ScopeTranslateFn): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate
      ? translate(ORGANIZATION_REQUIRED_KEY, DEFAULT_ORGANIZATION_REQUIRED_MESSAGE)
      : DEFAULT_ORGANIZATION_REQUIRED_MESSAGE,
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

export function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request?: Request,
  translate?: ScopeTranslateFn,
): void {
  if (scope?.selectionRejected !== true) return
  if (isFeatureRejectedSelection(scope)) {
    throw forbidden()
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
      if (scopeTenantId) {
        throw forbidden()
      }
      throw organizationScopeRequiredError(translate)
    }
    if (scopeTenantId && scopeTenantId !== authTenantId) {
      throw forbidden()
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
  if (!container || !request || !isSuperAdminAuth(auth)) return null
  if (!isUnrestrictedAllOrganizationsScope(scope)) return null
  if (hasSelectedOrganizationCookie(request)) return null
  const actorTenantId = auth.actorTenantId === undefined
    ? normalizeScopeId(auth.tenantId)
    : normalizeScopeId(auth.actorTenantId)
  if (!actorTenantId || actorTenantId !== tenantId) return null
  const candidateOrgId = typeof resolveAuthorizedOrganizationIdForRequest === 'function'
    ? normalizeScopeId(await resolveAuthorizedOrganizationIdForRequest({ container, auth, request }))
    : null
  if (!candidateOrgId) return null
  const homeScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
    selectedId: candidateOrgId,
  })
  if (
    !homeScope
    || homeScope.selectionRejected === true
    || (homeScope.tenantId !== undefined && normalizeScopeId(homeScope.tenantId) !== tenantId)
    || normalizeScopeId(homeScope.selectedId) !== candidateOrgId
    || !isOrganizationAllowedByScope(homeScope, candidateOrgId)
  ) {
    return null
  }
  return { organizationId: candidateOrgId, organizationScope: homeScope }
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
  options?: { organizationForbiddenError?: () => CrudHttpError },
): unknown {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return rawInput
  const record = rawInput as Record<string, unknown>
  let normalized: Record<string, unknown> | null = null
  const ensureCopy = () => {
    if (!normalized) normalized = { ...record }
    return normalized
  }
  for (const key of ['organizationId', 'organization_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      if (typeof record[key] !== 'string') {
        throw new CrudHttpError(400, {
          error: translate ? translate('calendar_sync.errors.validation', 'Validation failed') : 'Validation failed',
        })
      }
      const requested = normalizeScopeId(record[key])
      if (!requested) {
        throw new CrudHttpError(400, {
          error: translate ? translate('calendar_sync.errors.validation', 'Validation failed') : 'Validation failed',
        })
      }
      if (requested !== resolved.organizationId) {
        throw options?.organizationForbiddenError ? options.organizationForbiddenError() : forbidden()
      }
      if (record[key] !== requested) {
        ensureCopy()[key] = requested
      }
    }
  }
  for (const key of ['tenantId', 'tenant_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      if (typeof record[key] !== 'string') {
        throw new CrudHttpError(400, {
          error: translate ? translate('calendar_sync.errors.validation', 'Validation failed') : 'Validation failed',
        })
      }
      const requested = normalizeScopeId(record[key])
      if (!requested) {
        throw new CrudHttpError(400, {
          error: translate ? translate('calendar_sync.errors.validation', 'Validation failed') : 'Validation failed',
        })
      }
      if (requested !== resolved.tenantId) {
        throw forbidden()
      }
      if (record[key] !== requested) {
        ensureCopy()[key] = requested
      }
    }
  }
  return normalized ?? rawInput
}

export function assertExplicitBodyScopeAllowed(
  rawInput: unknown,
  resolved: {
    tenantId: string
    organizationId: string | null
    allowedOrganizationIds: readonly string[] | null
  },
  translate?: ScopeTranslateFn,
): { requestedOrganizationId: string | null } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { requestedOrganizationId: null }
  }
  const record = rawInput as Record<string, unknown>
  let seenOrgId: string | null = null
  for (const key of ['organizationId', 'organization_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      if (typeof record[key] !== 'string') {
        throw new CrudHttpError(400, {
          error: translate ? translate('calendar_sync.errors.validation', 'Validation failed') : 'Validation failed',
        })
      }
      const requested = normalizeScopeId(record[key])
      if (!requested || isAllOrganizationsSelection(requested)) {
        throw new CrudHttpError(400, {
          error: translate ? translate('calendar_sync.errors.validation', 'Validation failed') : 'Validation failed',
        })
      }
      if (seenOrgId !== null && seenOrgId !== requested) {
        throw forbidden()
      }
      seenOrgId = requested
      if (resolved.organizationId !== null) {
        if (requested !== resolved.organizationId) {
          throw forbidden()
        }
      } else if (resolved.allowedOrganizationIds !== null && !resolved.allowedOrganizationIds.includes(requested)) {
        throw forbidden()
      }
    }
  }
  for (const key of ['tenantId', 'tenant_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      if (typeof record[key] !== 'string') {
        throw new CrudHttpError(400, {
          error: translate ? translate('calendar_sync.errors.validation', 'Validation failed') : 'Validation failed',
        })
      }
      const requested = normalizeScopeId(record[key])
      if (!requested) {
        throw new CrudHttpError(400, {
          error: translate ? translate('calendar_sync.errors.validation', 'Validation failed') : 'Validation failed',
        })
      }
      if (requested !== resolved.tenantId) {
        throw forbidden()
      }
    }
  }
  return { requestedOrganizationId: seenOrgId }
}

export function readExplicitBodyOrganizationId(rawBody: unknown): string | undefined {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) return undefined
  const record = rawBody as Record<string, unknown>
  for (const key of ['organizationId', 'organization_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      if (typeof record[key] !== 'string') return undefined
      const trimmed = record[key].trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

export async function resolveAuthorizedSingleOrgScope(input: {
  container?: AwilixContainer
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  requestedOrganizationId?: string | null
  rejectedBodyOrganizationStatus?: 'forbid' | 'invalid_selection'
  organizationForbiddenError?: () => CrudHttpError
  translate: ScopeTranslateFn
}): Promise<AuthorizedSingleOrgScope> {
  const {
    container,
    scope,
    auth,
    request,
    requestedOrganizationId,
    rejectedBodyOrganizationStatus = 'forbid',
    organizationForbiddenError,
    translate,
  } = input
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate('calendar_sync.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate)
  }
  const tenantId = assertAuthorizedTenantId(scope, auth, translate)
  const normalizedRequestedId = normalizeScopeId(requestedOrganizationId)
  if (normalizedRequestedId && scope.selectionRejected === true && rejectedBodyOrganizationStatus === 'forbid') {
    throw organizationForbiddenError ? organizationForbiddenError() : forbidden()
  }
  throwIfSelectionRejected(scope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
  if (!normalizedRequestedId && isAllOrganizationsCookieSelected(request)) {
    throw organizationScopeRequiredError(translate)
  }
  const selectedId = normalizeScopeId(scope.selectedId)
  if (normalizedRequestedId) {
    if (isAllOrganizationsSelection(normalizedRequestedId)) {
      throw organizationScopeRequiredError(translate)
    }
    if (selectedId !== normalizedRequestedId) {
      throw organizationForbiddenError ? organizationForbiddenError() : forbidden()
    }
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
  if (!normalizedRequestedId) {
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
  }
  throw organizationScopeRequiredError(translate)
}

export function resolveAuthorizedMultiOrgScope(input: {
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
  emptyScopeBehavior?: 'empty' | 'forbid'
}): AuthorizedMultiOrgScope {
  const { scope, auth, request, translate, emptyScopeBehavior = 'empty' } = input
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate('calendar_sync.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate)
  }
  const tenantId = assertAuthorizedTenantId(scope, auth, translate)
  throwIfSelectionRejected(scope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(scope)) {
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
    if (effectiveIds.length === 0) {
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
