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
  scopedAuth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
  organizationIds: string[]
}

export type AuthorizedCrudReadScope = {
  tenantId: string
  organizationIds: string[] | null
}

type CrudReadScopeContext = Pick<
  CrudCtx,
  'auth' | 'organizationScope' | 'organizationIds' | 'selectedOrganizationId'
>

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
        : DEFAULT_SELECTION_INVALID_MESSAGE,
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
        ? translate('resources.availability.errors.organizationRequired', 'Organization context is required.')
        : 'Organization context is required.',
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
      error: translate('resources.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId)) {
    throw forbidden()
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw new CrudHttpError(400, {
      error: translate('resources.availability.errors.organizationRequired', 'Organization context is required.'),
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
      error: translate('resources.availability.errors.organizationRequired', 'Organization context is required.'),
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
    error: translate('resources.availability.errors.organizationRequired', 'Organization context is required.'),
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

export function resolveAuthorizedCrudReadScope(ctx: CrudReadScopeContext): AuthorizedCrudReadScope | null {
  const scope = ctx.organizationScope
  const superAdmin = isSuperAdminAuth(ctx.auth)
  const authTenantId = normalizeScopeId(ctx.auth?.tenantId)

  if (scope) {
    if (isUnresolvedScopeSentinel(scope)) return null
    if (scope.selectionRejected === true) return null
    if (
      isExplicitlyEmptyOrganizationScope(scope)
      || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
    ) {
      return null
    }
    const scopeTenantId = normalizeScopeId(scope.tenantId)
    if (ctx.auth && !superAdmin) {
      if (!authTenantId) return null
      if (scopeTenantId && scopeTenantId !== authTenantId) return null
    }
    const tenantId = superAdmin ? (scopeTenantId ?? authTenantId) : (authTenantId ?? scopeTenantId)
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

  if (!authTenantId) return null
  const selectedId = normalizeScopeId(ctx.selectedOrganizationId)
  if (Array.isArray(ctx.organizationIds)) {
    const normalized = normalizeScopeIds(ctx.organizationIds)
    if (!normalized || normalized.length === 0) return null
    if (selectedId && !normalized.includes(selectedId)) return null
    return { tenantId: authTenantId, organizationIds: normalized }
  }
  if (selectedId) {
    return { tenantId: authTenantId, organizationIds: [selectedId] }
  }
  if (superAdmin) {
    return { tenantId: authTenantId, organizationIds: null }
  }
  return null
}

export function resolveCommandOrganizationId(
  ctx: Pick<CommandRuntimeContext, 'selectedOrganizationId' | 'organizationScope'>,
): string | null {
  return normalizeScopeId(ctx.selectedOrganizationId)
    ?? normalizeScopeId(ctx.organizationScope?.selectedId)
    ?? null
}
