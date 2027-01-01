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
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`
const SELECTION_INVALID_KEY = 'directory.errors.organizationSelectionInvalid'
const DEFAULT_SELECTION_INVALID_MESSAGE =
  'Your selected organization is no longer available. Please re-select an organization and try again.'
const ORGANIZATION_REQUIRED_KEY = 'staff.availability.errors.organizationRequired'
const DEFAULT_ORGANIZATION_REQUIRED_MESSAGE = 'Organization context is required.'

export type ScopeTranslateFn = (key: string, fallback?: string) => string

export type AuthorizedSingleOrgScope = {
  tenantId: string
  organizationId: string
  scopedAuth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
  organizationIds: string[]
}

export type AuthorizedCrudCtxScope = {
  tenantId: string | null
  organizationId: string | null
  organizationIds: string[] | null
  isEmpty: boolean
}

type CookieCapableRequest = Request & {
  cookies?: { get: (name: string) => { value: string } | undefined }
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

function isFeatureRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

export function buildSelectionRejectedError(
  scope: OrganizationScope,
  request?: Request,
  translate?: ScopeTranslateFn,
): CrudHttpError {
  if (isFeatureRejectedSelection(scope)) {
    return forbidden()
  }
  const headers = request?.method?.toUpperCase() === 'GET'
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  return new CrudHttpError(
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

export function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request?: Request,
  translate?: ScopeTranslateFn,
): void {
  if (scope?.selectionRejected !== true) return
  throw buildSelectionRejectedError(scope, request, translate)
}

export function crudHttpErrorToResponse(err: CrudHttpError): NextResponse {
  return NextResponse.json(err.body, {
    status: err.status,
    ...(err.headers ? { headers: err.headers } : {}),
  })
}

function assertAuthorizedTenantId(
  scope: OrganizationScope | null | undefined,
  auth: AuthContext | null | undefined,
  translate?: ScopeTranslateFn,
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
    throw new CrudHttpError(400, {
      error: translate
        ? translate(ORGANIZATION_REQUIRED_KEY, DEFAULT_ORGANIZATION_REQUIRED_MESSAGE)
        : DEFAULT_ORGANIZATION_REQUIRED_MESSAGE,
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  return tenantId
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

function hasSelectedOrganizationCookie(request?: Request): boolean {
  return Boolean(readSelectedOrganizationCookie(request))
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
      if (requested !== resolved.organizationId) {
        throw forbidden()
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
          error: translate ? translate('errors.invalid_input', 'Invalid input') : 'Invalid input',
        })
      }
      const requested = normalizeScopeId(record[key])
      if (!requested) {
        throw new CrudHttpError(400, {
          error: translate ? translate('errors.invalid_input', 'Invalid input') : 'Invalid input',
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
      error: translate('staff.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId)) {
    throw forbidden()
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw new CrudHttpError(400, {
      error: translate(ORGANIZATION_REQUIRED_KEY, DEFAULT_ORGANIZATION_REQUIRED_MESSAGE),
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  const tenantId = assertAuthorizedTenantId(scope, auth, translate)
  throwIfSelectionRejected(scope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
  const explicitSelectedOrgCookie = readSelectedOrganizationCookie(request)
  if (explicitSelectedOrgCookie && isAllOrganizationsSelection(explicitSelectedOrgCookie)) {
    throw new CrudHttpError(400, {
      error: translate(ORGANIZATION_REQUIRED_KEY, DEFAULT_ORGANIZATION_REQUIRED_MESSAGE),
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  const selectedId = normalizeScopeId(scope.selectedId)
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
  throw new CrudHttpError(400, {
    error: translate(ORGANIZATION_REQUIRED_KEY, DEFAULT_ORGANIZATION_REQUIRED_MESSAGE),
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

const EMPTY_CRUD_SCOPE: AuthorizedCrudCtxScope = {
  tenantId: null,
  organizationId: null,
  organizationIds: [],
  isEmpty: true,
}

/**
 * Resolves the authorized tenant/organization scope from a `CrudCtx` without ever
 * falling back to raw `ctx.auth.orgId`. Rejects unresolved, rejected, and
 * explicitly empty organization scopes by returning `{ isEmpty: true }`.
 */
export function resolveAuthorizedCrudCtxScope(
  ctx: Pick<CrudCtx, 'auth' | 'organizationScope' | 'selectedOrganizationId' | 'organizationIds'>,
): AuthorizedCrudCtxScope {
  const auth = ctx.auth
  if (!auth) return { ...EMPTY_CRUD_SCOPE }

  const superAdmin = isSuperAdminAuth(auth)
  const authTenantId = normalizeScopeId(auth.tenantId)
  const scope = ctx.organizationScope

  if (scope) {
    if (isUnresolvedScopeSentinel(scope) || scope.selectionRejected === true || isExplicitlyEmptyOrganizationScope(scope)) {
      return { ...EMPTY_CRUD_SCOPE }
    }
    const scopeTenantId = normalizeScopeId(scope.tenantId)
    if (!superAdmin) {
      if (!authTenantId || (scopeTenantId && scopeTenantId !== authTenantId)) {
        return { ...EMPTY_CRUD_SCOPE }
      }
    }
    const tenantId = superAdmin ? (scopeTenantId ?? authTenantId) : authTenantId
    if (!tenantId) return { ...EMPTY_CRUD_SCOPE }

    const filterIds = normalizeScopeIds(scope.filterIds)
    const allowedIds = normalizeScopeIds(scope.allowedIds)
    const scopeEffectiveIds = intersectOrganizationIds(filterIds, allowedIds)
    const ctxOrgIds = normalizeScopeIds(ctx.organizationIds)
    const effectiveIds = intersectOrganizationIds(ctxOrgIds, scopeEffectiveIds)

    if (effectiveIds !== null && effectiveIds.length === 0) {
      return { tenantId, organizationId: null, organizationIds: [], isEmpty: true }
    }

    const selectedId = normalizeScopeId(scope.selectedId)
    if (selectedId) {
      if (!isOrganizationAllowedByScope(scope, selectedId)) {
        return { tenantId, organizationId: null, organizationIds: [], isEmpty: true }
      }
      if (effectiveIds !== null && !effectiveIds.includes(selectedId)) {
        return { tenantId, organizationId: null, organizationIds: [], isEmpty: true }
      }
      return {
        tenantId,
        organizationId: selectedId,
        organizationIds: effectiveIds ?? [selectedId],
        isEmpty: false,
      }
    }

    return {
      tenantId,
      organizationId: null,
      organizationIds: effectiveIds,
      isEmpty: false,
    }
  }

  // No `organizationScope` on ctx (direct unit-test invocation of exported filter helpers):
  // still never fall back to raw `ctx.auth.orgId`, and honor explicitly empty `ctx.organizationIds`.
  if (!authTenantId) return { ...EMPTY_CRUD_SCOPE }
  if (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0) {
    return { tenantId: authTenantId, organizationId: null, organizationIds: [], isEmpty: true }
  }
  const ctxOrgIds = normalizeScopeIds(ctx.organizationIds)
  if (ctxOrgIds !== null && ctxOrgIds.length === 0) {
    return { tenantId: authTenantId, organizationId: null, organizationIds: [], isEmpty: true }
  }
  const selectedId = normalizeScopeId(ctx.selectedOrganizationId)
  if (selectedId && ctxOrgIds !== null && !ctxOrgIds.includes(selectedId)) {
    return { tenantId: authTenantId, organizationId: null, organizationIds: [], isEmpty: true }
  }
  const organizationId = selectedId
  const organizationIds = ctxOrgIds ?? (selectedId ? [selectedId] : null)
  return {
    tenantId: authTenantId,
    organizationId,
    organizationIds,
    isEmpty: false,
  }
}

export function withAuthorizedCrudCtxScope<T extends CrudCtx>(
  ctx: T,
  scope: AuthorizedCrudCtxScope,
): T {
  return {
    ...ctx,
    auth: ctx.auth
      ? { ...ctx.auth, tenantId: scope.tenantId, orgId: scope.organizationId }
      : null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: scope.organizationIds,
  }
}
