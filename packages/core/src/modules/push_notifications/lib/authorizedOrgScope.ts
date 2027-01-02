import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { FilterQuery } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { readScopeToMikroFilter } from '@open-mercato/shared/lib/auth/readScope'
import { parseEffectiveOrganizationHeader } from '@open-mercato/shared/lib/access/effectiveOrganization'
import {
  SELECTED_ORGANIZATION_COOKIE,
  isAllOrganizationsSelection,
  parseSelectedOrganizationCookie,
} from '@open-mercato/shared/lib/scope/cookies'
import {
  CrudHttpError,
  forbidden,
  translateCrudErrorBody,
} from '@open-mercato/shared/lib/crud/errors'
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
const ORGANIZATION_REQUIRED_KEY = 'api.errors.organizationRequired'
const DEFAULT_ORGANIZATION_REQUIRED_MESSAGE = 'Organization context is required'
const FORBIDDEN_KEY = 'api.errors.forbidden'
const DEFAULT_FORBIDDEN_MESSAGE = 'Forbidden'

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
      if (scopeTenantId) {
        throw forbiddenError(translate)
      }
      throw organizationScopeRequiredError(translate)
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
  if (!container || !request || !isSuperAdminAuth(auth)) return null
  if (!isUnrestrictedAllOrganizationsScope(scope)) return null
  if (hasExplicitOrganizationSelection(request)) return null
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
    tenantId,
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
      error: translate('push_notifications.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate)
  }
  const activeScope = scope as OrganizationScope
  const tenantId = assertAuthorizedTenantId(activeScope, auth, translate)
  throwIfSelectionRejected(activeScope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(activeScope)) {
    throw forbiddenError(translate)
  }
  if (isAllOrganizationsCookieSelected(request)) {
    throw organizationScopeRequiredError(translate)
  }
  const selectedId = normalizeScopeId(activeScope.selectedId)
  if (selectedId) {
    if (!isOrganizationAllowedByScope(activeScope, selectedId)) {
      throw forbiddenError(translate)
    }
    const organizationIds = resolveAuthorizedOrganizationIdsForSelected(activeScope, selectedId, translate)
    return {
      tenantId,
      organizationId: selectedId,
      scopedAuth: { ...auth, tenantId, orgId: selectedId },
      organizationScope: activeScope,
      organizationIds,
    }
  }
  const superAdminDefault = await resolveSuperAdminDefaultScope(
    activeScope,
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

export function resolveAuthorizedMultiOrgScope(input: {
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
}): AuthorizedMultiOrgScope {
  const { scope, auth, request, translate } = input
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate('push_notifications.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate)
  }
  const activeScope = scope as OrganizationScope
  const tenantId = assertAuthorizedTenantId(activeScope, auth, translate)
  throwIfSelectionRejected(activeScope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(activeScope)) {
    throw forbiddenError(translate)
  }
  const selectedId = normalizeScopeId(activeScope.selectedId)
  const filterIds = normalizeScopeIds(activeScope.filterIds)
  const allowedIds = normalizeScopeIds(activeScope.allowedIds)
  if (selectedId) {
    if (!isOrganizationAllowedByScope(activeScope, selectedId)) {
      throw forbiddenError(translate)
    }
    const effectiveIds = filterIds !== null
      ? (intersectOrganizationIds(filterIds, allowedIds) ?? [])
      : [selectedId]
    if (effectiveIds.length === 0) {
      throw forbiddenError(translate)
    }
    return {
      tenantId,
      selectedOrganizationId: selectedId,
      organizationIds: effectiveIds,
      scopedAuth: { ...auth, tenantId, orgId: selectedId },
      organizationScope: activeScope,
    }
  }
  if (isUnrestrictedAllOrganizationsScope(activeScope)) {
    return {
      tenantId,
      selectedOrganizationId: null,
      organizationIds: null,
      scopedAuth: { ...auth, tenantId, orgId: null },
      organizationScope: activeScope,
    }
  }
  const effectiveIds = intersectOrganizationIds(filterIds, allowedIds)
  if (!effectiveIds || effectiveIds.length === 0) {
    throw forbiddenError(translate)
  }
  return {
    tenantId,
    selectedOrganizationId: null,
    organizationIds: effectiveIds,
    scopedAuth: { ...auth, tenantId, orgId: null },
    organizationScope: activeScope,
  }
}

export type OrganizationScopedEntity = {
  id: string
  tenantId: string
  organizationId?: string | null
}

export function allowsNullOrganizationRead(
  resolved: AuthorizedMultiOrgScope,
  request?: Request,
): boolean {
  if (resolved.organizationScope.allowedIds !== null) return false
  return resolved.organizationIds === null || !hasExplicitOrganizationSelection(request)
}

export function buildAuthorizedOrganizationReadWhere<TEntity extends OrganizationScopedEntity>(
  id: string,
  resolved: AuthorizedMultiOrgScope,
  request?: Request,
): FilterQuery<TEntity> {
  if (resolved.organizationIds === null) {
    const scopeFilter = readScopeToMikroFilter(
      { kind: 'tenant', tenantId: resolved.tenantId, organizations: { kind: 'all' } },
      { tenantField: 'tenantId', organizationField: 'organizationId' },
    )
    if (!('tenantId' in scopeFilter)) {
      return scopeFilter as unknown as FilterQuery<TEntity>
    }
    return { id, ...scopeFilter } as unknown as FilterQuery<TEntity>
  }
  if (resolved.organizationIds.length === 0) {
    return readScopeToMikroFilter(
      { kind: 'none' },
      { tenantField: 'tenantId', organizationField: 'organizationId' },
    ) as unknown as FilterQuery<TEntity>
  }
  const orgIds = resolved.organizationIds as [string, ...string[]]
  const scopeFilter = readScopeToMikroFilter(
    { kind: 'tenant', tenantId: resolved.tenantId, organizations: { kind: 'some', ids: orgIds } },
    { tenantField: 'tenantId', organizationField: 'organizationId' },
  )
  if (!('tenantId' in scopeFilter) || !('organizationId' in scopeFilter)) {
    return scopeFilter as unknown as FilterQuery<TEntity>
  }
  if (allowsNullOrganizationRead(resolved, request)) {
    return {
      id,
      tenantId: scopeFilter.tenantId,
      $or: [{ organizationId: scopeFilter.organizationId }, { organizationId: null }],
    } as unknown as FilterQuery<TEntity>
  }
  return { id, ...scopeFilter } as unknown as FilterQuery<TEntity>
}

export function isOrganizationRecordReadable(
  resolved: AuthorizedMultiOrgScope,
  recordOrganizationId: string | null | undefined,
  request?: Request,
): boolean {
  const normalizedRecordOrgId = normalizeScopeId(recordOrganizationId)
  if (normalizedRecordOrgId === null) {
    return allowsNullOrganizationRead(resolved, request)
  }
  if (resolved.organizationIds === null) return true
  return resolved.organizationIds.includes(normalizedRecordOrgId)
}

export function buildCrudErrorResponse(
  err: CrudHttpError,
  translate?: ScopeTranslateFn,
): NextResponse {
  const headers = new Headers()
  if (err.headers) {
    new Headers(err.headers).forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') {
        headers.append(key, value)
      } else {
        headers.set(key, value)
      }
    })
  }
  const body = translate ? translateCrudErrorBody(err.body, translate) : err.body
  const hasHeaders = Array.from(headers.keys()).length > 0
  return NextResponse.json(body, {
    status: err.status,
    ...(hasHeaders ? { headers } : {}),
  })
}
