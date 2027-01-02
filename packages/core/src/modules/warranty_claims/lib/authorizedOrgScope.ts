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
  parseSelectedOrganizationCookie,
} from '@open-mercato/shared/lib/scope/cookies'
import { CrudHttpError, forbidden, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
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

export type ScopeTranslateFn = (key: string, fallback?: string) => string

export type AuthorizedSingleOrgScope = {
  tenantId: string
  organizationId: string
  scopedAuth: NonNullable<AuthContext>
}

export type AuthorizedMultiOrgReadScope = {
  tenantId: string
  selectedOrganizationId: string | null
  organizationIds: string[] | null
  isEmpty: boolean
}

export type AuthorizedCrudReadScope = {
  tenantId: string
  organizationIds: string[] | null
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
        : SELECTION_INVALID_KEY,
      code: 'organization_selection_invalid',
    },
    headers ? { headers } : undefined,
  )
}

function assertAuthorizedTenantId(
  scope: OrganizationScope | null | undefined,
  auth: AuthContext | null | undefined,
  translate?: ScopeTranslateFn,
): string {
  const authTenantId = normalizeScopeId(auth?.tenantId)
  const scopeTenantId = normalizeScopeId(scope?.tenantId)
  if (scopeTenantId && authTenantId && scopeTenantId !== authTenantId && !isSuperAdminAuth(auth)) {
    throw forbidden()
  }
  const tenantId = scopeTenantId ?? authTenantId
  if (!tenantId) {
    throw new CrudHttpError(401, {
      error: translate ? translate('warranty_claims.errors.unauthorized', 'Unauthorized') : 'Unauthorized',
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

function hasSelectedOrganizationCookie(request?: Request): boolean {
  if (!request) return false
  const cookieHeader = typeof request.headers?.get === 'function' ? request.headers.get('cookie') : null
  return Boolean(parseSelectedOrganizationCookie(cookieHeader))
}

async function resolveSuperAdminDefaultOrganizationId(
  scope: OrganizationScope,
  auth: NonNullable<AuthContext>,
  tenantId: string,
  container?: AwilixContainer,
  request?: Request,
): Promise<string | null> {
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
  return homeOrgId
}

export async function resolveAuthorizedSingleOrgScope(input: {
  container?: AwilixContainer
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
}): Promise<AuthorizedSingleOrgScope> {
  const { container, scope, auth, request, translate } = input
  if (!auth || !normalizeScopeId(auth.sub) || !normalizeScopeId(auth.tenantId)) {
    throw new CrudHttpError(401, {
      error: translate('warranty_claims.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw new CrudHttpError(400, {
      error: translate('warranty_claims.errors.organization_required', 'Organization context is required.'),
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  throwIfSelectionRejected(scope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
  const tenantId = assertAuthorizedTenantId(scope, auth, translate)
  const selectedId = normalizeScopeId(scope.selectedId)
  if (selectedId) {
    if (!isOrganizationAllowedByScope(scope, selectedId)) {
      throw forbidden()
    }
    return {
      tenantId,
      organizationId: selectedId,
      scopedAuth: { ...auth, tenantId, orgId: selectedId },
    }
  }
  const superAdminDefaultOrgId = await resolveSuperAdminDefaultOrganizationId(
    scope,
    auth,
    tenantId,
    container,
    request,
  )
  if (superAdminDefaultOrgId) {
    return {
      tenantId,
      organizationId: superAdminDefaultOrgId,
      scopedAuth: { ...auth, tenantId, orgId: superAdminDefaultOrgId },
    }
  }
  throw new CrudHttpError(400, {
    error: translate('warranty_claims.errors.organization_required', 'Organization context is required.'),
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

export function resolveAuthorizedMultiOrgReadScope(input: {
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
}): AuthorizedMultiOrgReadScope {
  const { scope, auth, request, translate } = input
  const authTenantId = normalizeScopeId(auth?.tenantId)
  if (!auth || !normalizeScopeId(auth.sub) || !authTenantId) {
    throw new CrudHttpError(401, {
      error: translate('warranty_claims.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    return {
      tenantId: authTenantId,
      selectedOrganizationId: null,
      organizationIds: [],
      isEmpty: true,
    }
  }
  throwIfSelectionRejected(scope, request, translate)
  const tenantId = assertAuthorizedTenantId(scope, auth, translate)
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return { tenantId, selectedOrganizationId: null, organizationIds: [], isEmpty: true }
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
      return { tenantId, selectedOrganizationId: null, organizationIds: [], isEmpty: true }
    }
    return {
      tenantId,
      selectedOrganizationId: selectedId,
      organizationIds: effectiveIds,
      isEmpty: false,
    }
  }
  if (isUnrestrictedAllOrganizationsScope(scope)) {
    return { tenantId, selectedOrganizationId: null, organizationIds: null, isEmpty: false }
  }
  const effectiveIds = intersectOrganizationIds(filterIds, allowedIds)
  if (!effectiveIds || effectiveIds.length === 0) {
    return { tenantId, selectedOrganizationId: null, organizationIds: [], isEmpty: true }
  }
  return {
    tenantId,
    selectedOrganizationId: null,
    organizationIds: effectiveIds,
    isEmpty: false,
  }
}

function assertExplicitBodyScopeMatches(
  rawInput: unknown,
  resolved: { organizationId: string; tenantId: string },
): void {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return
  const record = rawInput as Record<string, unknown>
  for (const key of ['organizationId', 'organization_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      const requested = normalizeScopeId(record[key])
      if (!requested || requested !== resolved.organizationId) {
        throw forbidden()
      }
    }
  }
  for (const key of ['tenantId', 'tenant_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      const requested = normalizeScopeId(record[key])
      if (!requested || requested !== resolved.tenantId) {
        throw forbidden()
      }
    }
  }
}

export function resolveCrudWriteOrganizationScope(
  ctx: CrudCtx,
  rawInput?: unknown,
): { organizationId: string; tenantId: string } {
  if (!ctx.auth || !normalizeScopeId(ctx.auth.sub)) {
    throw new CrudHttpError(401, { error: 'Unauthorized' })
  }
  const scope = ctx.organizationScope
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw new CrudHttpError(400, {
      error: 'warranty_claims.errors.organization_required',
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  throwIfSelectionRejected(scope, ctx.request)
  if (
    isExplicitlyEmptyOrganizationScope(scope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
  ) {
    throw forbidden()
  }
  const tenantId = assertAuthorizedTenantId(scope, ctx.auth)
  const ctxSelectedId = normalizeScopeId(ctx.selectedOrganizationId)
  const scopeSelectedId = normalizeScopeId(scope.selectedId)
  if (ctxSelectedId && scopeSelectedId && ctxSelectedId !== scopeSelectedId) {
    throw forbidden()
  }
  const organizationId = ctxSelectedId ?? scopeSelectedId
  if (!organizationId) {
    throw new CrudHttpError(400, {
      error: 'warranty_claims.errors.organization_required',
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  if (!isOrganizationAllowedByScope(scope, organizationId)) {
    throw forbidden()
  }
  if (Array.isArray(ctx.organizationIds) && !ctx.organizationIds.includes(organizationId)) {
    throw forbidden()
  }
  const resolved = { organizationId, tenantId }
  assertExplicitBodyScopeMatches(rawInput, resolved)
  return resolved
}

export function resolveCrudReadOrganizationScope(ctx: CrudCtx): AuthorizedCrudReadScope | null {
  if (!ctx.auth || !normalizeScopeId(ctx.auth.sub)) return null
  const scope = ctx.organizationScope
  if (!scope || isUnresolvedScopeSentinel(scope)) return null
  if (scope.selectionRejected === true) return null
  if (
    isExplicitlyEmptyOrganizationScope(scope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
  ) {
    return null
  }
  const authTenantId = normalizeScopeId(ctx.auth.tenantId)
  const scopeTenantId = normalizeScopeId(scope.tenantId)
  if (scopeTenantId && authTenantId && scopeTenantId !== authTenantId && !isSuperAdminAuth(ctx.auth)) {
    return null
  }
  const tenantId = scopeTenantId ?? authTenantId
  if (!tenantId) return null

  const ctxSelectedId = normalizeScopeId(ctx.selectedOrganizationId)
  const scopeSelectedId = normalizeScopeId(scope.selectedId)
  if (ctxSelectedId && scopeSelectedId && ctxSelectedId !== scopeSelectedId) {
    return null
  }
  const selectedId = ctxSelectedId ?? scopeSelectedId
  const ctxOrgIds = normalizeScopeIds(ctx.organizationIds)
  const scopeFilterIds = normalizeScopeIds(scope.filterIds)
  const scopeAllowedIds = normalizeScopeIds(scope.allowedIds)
  const scopeEffectiveIds = intersectOrganizationIds(scopeFilterIds, scopeAllowedIds)

  if (selectedId) {
    if (!isOrganizationAllowedByScope(scope, selectedId)) return null
    if (ctxOrgIds && !ctxOrgIds.includes(selectedId)) return null
    const selectedScopeIds = scopeFilterIds !== null ? scopeEffectiveIds : [selectedId]
    if (ctxOrgIds !== null) {
      const narrowed = intersectOrganizationIds(ctxOrgIds, selectedScopeIds)
      return narrowed && narrowed.length > 0 ? { tenantId, organizationIds: narrowed } : null
    }
    if (selectedScopeIds && selectedScopeIds.length > 0) {
      return { tenantId, organizationIds: selectedScopeIds }
    }
    return null
  }

  if (ctxOrgIds !== null) {
    const narrowed = intersectOrganizationIds(ctxOrgIds, scopeEffectiveIds)
    if (!narrowed || narrowed.length === 0) return null
    return { tenantId, organizationIds: narrowed }
  }

  if (isUnrestrictedAllOrganizationsScope(scope)) {
    return { tenantId, organizationIds: null }
  }

  if (scopeEffectiveIds && scopeEffectiveIds.length > 0) {
    return { tenantId, organizationIds: scopeEffectiveIds }
  }

  return null
}

export function buildCrudErrorResponse(
  err: CrudHttpError,
  translate: ScopeTranslateFn,
): NextResponse {
  return NextResponse.json(translateCrudErrorBody(err.body, translate), {
    status: err.status,
    ...(err.headers ? { headers: err.headers } : {}),
  })
}
