import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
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
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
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
  organizationIds: string[]
  scope: OrganizationScope
  scopedAuth: NonNullable<AuthContext>
}

export type AuthorizedMultiOrgScope = {
  tenantId: string
  selectedOrganizationId: string | null
  organizationIds: string[] | null
  scope: OrganizationScope
  scopedAuth: NonNullable<AuthContext>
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
  return !scope || normalizeScopeId(scope.tenantId) === null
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

export function isAllOrganizationsCookieSelected(request?: Request): boolean {
  const cookieValue = readSelectedOrganizationCookie(request)
  return Boolean(cookieValue && isAllOrganizationsSelection(cookieValue))
}

export function isOrganizationSelectionRejected(scope: OrganizationScope | null | undefined): boolean {
  if (!scope) return false
  if (scope.selectionRejected === true) return true
  return typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)
}

export function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request: Request | undefined,
  translate?: ScopeTranslateFn,
  options?: {
    bodyMode?: 'standard' | 'report'
    messageKey?: string
    messageFallback?: string
  },
): void {
  if (!isOrganizationSelectionRejected(scope)) return
  const headers = request?.method?.toUpperCase() === 'GET'
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  const messageKey = options?.messageKey ?? SELECTION_INVALID_KEY
  const messageFallback = options?.messageFallback ?? DEFAULT_SELECTION_INVALID_MESSAGE
  const message = translate ? translate(messageKey, messageFallback) : messageFallback
  const body = options?.bodyMode === 'report'
    ? {
        error: 'organization_selection_invalid',
        code: 'organization_selection_invalid',
        message,
      }
    : {
        error: message,
        code: 'organization_selection_invalid',
      }
  throw new CrudHttpError(422, body, headers ? { headers } : undefined)
}

export function assertAuthorizedTenantId(
  scope: OrganizationScope | null | undefined,
  auth: AuthContext | null | undefined,
  translate?: ScopeTranslateFn,
): string {
  const authTenantId = normalizeScopeId(auth?.tenantId)
  const scopeTenantId = normalizeScopeId(scope?.tenantId)
  const superAdmin = isSuperAdminAuth(auth)
  if (!superAdmin) {
    if (!authTenantId) {
      throw new CrudHttpError(401, {
        error: translate ? translate('ledger.errors.unauthorized', 'Unauthorized') : 'Unauthorized',
      })
    }
    if (scopeTenantId && scopeTenantId !== authTenantId) {
      throw forbidden()
    }
    return authTenantId
  }
  const tenantId = scopeTenantId ?? authTenantId
  if (!tenantId) {
    throw new CrudHttpError(400, {
      error: translate ? translate('ledger.errors.tenantRequired', 'Tenant context is required') : 'Tenant context is required',
    })
  }
  return tenantId
}

export function organizationScopeRequiredError(translate?: ScopeTranslateFn): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate
      ? translate('api.errors.organizationRequired', 'Organization context is required')
      : 'Organization context is required',
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

export function assertExplicitBodyScopeMatches(
  rawInput: unknown,
  resolved: {
    tenantId: string
    organizationId?: string | null
    scope?: OrganizationScope | null
  },
): void {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return
  const record = rawInput as Record<string, unknown>
  for (const key of ['tenantId', 'tenant_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      const requested = normalizeScopeId(record[key])
      if (!requested || requested !== resolved.tenantId) {
        throw forbidden()
      }
    }
  }
  for (const key of ['organizationId', 'organization_id'] as const) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined && record[key] !== null) {
      const requested = normalizeScopeId(record[key])
      if (!requested) {
        throw forbidden()
      }
      if (resolved.organizationId) {
        if (requested !== resolved.organizationId) {
          throw forbidden()
        }
      } else if (resolved.scope) {
        if (!isOrganizationAllowedByScope(resolved.scope, requested)) {
          throw forbidden()
        }
      } else {
        throw forbidden()
      }
    }
  }
}

export function resolveSelectedOrganizationIds(
  scope: OrganizationScope,
  organizationId: string,
): string[] {
  const filterIds = normalizeScopeIds(scope.filterIds)
  if (filterIds === null) return [organizationId]
  const allowedIds = normalizeScopeIds(scope.allowedIds)
  const effectiveIds = intersectOrganizationIds(filterIds, allowedIds)
  if (effectiveIds && effectiveIds.length > 0 && effectiveIds.includes(organizationId)) {
    return effectiveIds
  }
  return [organizationId]
}

export async function resolveSuperAdminDefaultOrganizationScope(
  scope: OrganizationScope,
  auth: NonNullable<AuthContext>,
  tenantId: string,
  container?: AwilixContainer,
  request?: Request,
): Promise<{ organizationId: string; scope: OrganizationScope } | null> {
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
    || isOrganizationSelectionRejected(homeScope)
    || (homeScope.tenantId !== undefined && normalizeScopeId(homeScope.tenantId) !== tenantId)
    || normalizeScopeId(homeScope.selectedId) !== homeOrgId
    || !isOrganizationAllowedByScope(homeScope, homeOrgId)
  ) {
    return null
  }
  return { organizationId: homeOrgId, scope: homeScope }
}

export async function resolveAuthorizedSingleOrgScope(input: {
  container?: AwilixContainer
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
  allowSuperAdminHomeDefault?: boolean
}): Promise<AuthorizedSingleOrgScope> {
  const {
    container,
    scope,
    auth,
    request,
    translate,
    allowSuperAdminHomeDefault = true,
  } = input
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate('ledger.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId)) {
    throw new CrudHttpError(401, {
      error: translate('ledger.errors.unauthorized', 'Unauthorized'),
    })
  }
  throwIfSelectionRejected(scope, request, translate)
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate)
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
  const tenantId = assertAuthorizedTenantId(scope, auth, translate)
  if (isAllOrganizationsCookieSelected(request)) {
    throw organizationScopeRequiredError(translate)
  }
  const selectedId = normalizeScopeId(scope.selectedId)
  if (selectedId) {
    if (!isOrganizationAllowedByScope(scope, selectedId)) {
      throw forbidden()
    }
    return {
      tenantId,
      organizationId: selectedId,
      organizationIds: resolveSelectedOrganizationIds(scope, selectedId),
      scope,
      scopedAuth: { ...auth, tenantId, orgId: selectedId },
    }
  }
  if (allowSuperAdminHomeDefault) {
    const superAdminDefault = await resolveSuperAdminDefaultOrganizationScope(
      scope,
      auth,
      tenantId,
      container,
      request,
    )
    if (superAdminDefault) {
      return {
        tenantId,
        organizationId: superAdminDefault.organizationId,
        organizationIds: resolveSelectedOrganizationIds(superAdminDefault.scope, superAdminDefault.organizationId),
        scope: superAdminDefault.scope,
        scopedAuth: { ...auth, tenantId, orgId: superAdminDefault.organizationId },
      }
    }
  }
  throw organizationScopeRequiredError(translate)
}

export async function resolveAuthorizedMultiOrgScope(input: {
  scope: OrganizationScope | null | undefined
  auth: AuthContext | null | undefined
  request?: Request
  translate: ScopeTranslateFn
  emptyScopeBehavior?: 'forbidden' | 'empty'
}): Promise<AuthorizedMultiOrgScope> {
  const {
    scope,
    auth,
    request,
    translate,
    emptyScopeBehavior = 'forbidden',
  } = input
  if (!auth || !normalizeScopeId(auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate('ledger.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId)) {
    throw new CrudHttpError(401, {
      error: translate('ledger.errors.unauthorized', 'Unauthorized'),
    })
  }
  throwIfSelectionRejected(scope, request, translate)
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    if (emptyScopeBehavior === 'empty') {
      const fallbackTenantId = normalizeScopeId(auth.tenantId)
      return {
        tenantId: fallbackTenantId ?? '',
        selectedOrganizationId: null,
        organizationIds: [],
        scope: scope ?? { selectedId: null, filterIds: [], allowedIds: [], tenantId: fallbackTenantId },
        scopedAuth: { ...auth, tenantId: fallbackTenantId, orgId: null },
        isEmpty: true,
      }
    }
    throw organizationScopeRequiredError(translate)
  }
  const tenantId = assertAuthorizedTenantId(scope, auth, translate)
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    if (emptyScopeBehavior === 'empty') {
      return {
        tenantId,
        selectedOrganizationId: null,
        organizationIds: [],
        scope,
        scopedAuth: { ...auth, tenantId, orgId: null },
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
      if (emptyScopeBehavior === 'empty') {
        return {
          tenantId,
          selectedOrganizationId: null,
          organizationIds: [],
          scope,
          scopedAuth: { ...auth, tenantId, orgId: null },
          isEmpty: true,
        }
      }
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
          scope,
          scopedAuth: { ...auth, tenantId, orgId: null },
          isEmpty: true,
        }
      }
      throw forbidden()
    }
    return {
      tenantId,
      selectedOrganizationId: selectedId,
      organizationIds: effectiveIds,
      scope,
      scopedAuth: { ...auth, tenantId, orgId: selectedId },
      isEmpty: false,
    }
  }
  if (isUnrestrictedAllOrganizationsScope(scope)) {
    return {
      tenantId,
      selectedOrganizationId: null,
      organizationIds: null,
      scope,
      scopedAuth: { ...auth, tenantId, orgId: null },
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
        scope,
        scopedAuth: { ...auth, tenantId, orgId: null },
        isEmpty: true,
      }
    }
    throw forbidden()
  }
  return {
    tenantId,
    selectedOrganizationId: null,
    organizationIds: effectiveIds,
    scope,
    scopedAuth: { ...auth, tenantId, orgId: null },
    isEmpty: false,
  }
}

export async function resolveCrudWriteOrganizationScope(
  ctx: CrudCtx,
  translate?: ScopeTranslateFn,
  rawInput?: unknown,
): Promise<{ organizationId: string; tenantId: string }> {
  if (!ctx.auth || !normalizeScopeId(ctx.auth.sub)) {
    throw new CrudHttpError(401, {
      error: translate ? translate('ledger.errors.unauthorized', 'Unauthorized') : 'Unauthorized',
    })
  }
  const scope = ctx.organizationScope
  throwIfSelectionRejected(scope, ctx.request, translate)
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw organizationScopeRequiredError(translate)
  }
  if (
    isExplicitlyEmptyOrganizationScope(scope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
  ) {
    throw forbidden()
  }
  const tenantId = assertAuthorizedTenantId(scope, ctx.auth, translate)
  if (isAllOrganizationsCookieSelected(ctx.request)) {
    throw organizationScopeRequiredError(translate)
  }
  const ctxSelectedId = normalizeScopeId(ctx.selectedOrganizationId)
  const scopeSelectedId = normalizeScopeId(scope.selectedId)
  if (ctxSelectedId && scopeSelectedId && ctxSelectedId !== scopeSelectedId) {
    throw forbidden()
  }
  let organizationId = ctxSelectedId ?? scopeSelectedId
  let effectiveScope = scope
  if (
    !organizationId
    && isSuperAdminAuth(ctx.auth)
    && isUnrestrictedAllOrganizationsScope(scope)
    && !hasSelectedOrganizationCookie(ctx.request)
    && ctx.container
  ) {
    const rawAuth = ctx.request ? ((await getAuthFromRequest(ctx.request).catch(() => null)) ?? ctx.auth) : ctx.auth
    const superAdminDefault = await resolveSuperAdminDefaultOrganizationScope(
      scope,
      rawAuth,
      tenantId,
      ctx.container,
      ctx.request,
    )
    if (superAdminDefault) {
      organizationId = superAdminDefault.organizationId
      effectiveScope = superAdminDefault.scope
    }
  }
  if (!organizationId) {
    throw organizationScopeRequiredError(translate)
  }
  if (!isOrganizationAllowedByScope(effectiveScope, organizationId)) {
    throw forbidden()
  }
  if (Array.isArray(ctx.organizationIds) && !ctx.organizationIds.includes(organizationId)) {
    throw forbidden()
  }
  const resolved = { organizationId, tenantId }
  assertExplicitBodyScopeMatches(rawInput, { ...resolved, scope: effectiveScope })
  return resolved
}

export function resolveCommandOrganizationId(
  ctx: Pick<CommandRuntimeContext, 'selectedOrganizationId' | 'organizationScope'>,
): string | null {
  return normalizeScopeId(ctx.selectedOrganizationId)
    ?? normalizeScopeId(ctx.organizationScope?.selectedId)
    ?? null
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
