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
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`
const SELECTION_INVALID_KEY = 'api.errors.organizationSelectionInvalid'
const DEFAULT_SELECTION_INVALID_MESSAGE =
  'Your selected organization is no longer available. Please re-select an organization and try again.'

export type ScopeTranslateFn = (key: string, fallback?: string) => string

export type AuthorizedPlannerCrudWriteScope = {
  tenantId: string
  organizationId: string | null
  ctx: CrudCtx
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

export function throwIfSelectionRejected(
  scope: OrganizationScope | null | undefined,
  request?: Request | null,
  translate?: ScopeTranslateFn,
): void {
  if (scope?.selectionRejected !== true) return
  if (isFeatureRejectedSelection(scope)) {
    throw forbidden()
  }
  const method = request?.method?.toUpperCase()
  const headers = method === 'GET' || method === 'HEAD'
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

function isUnrestrictedAllOrganizationsScope(
  scope: OrganizationScope | null | undefined,
): boolean {
  if (!scope) return false
  return scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
    && normalizeScopeId(scope.tenantId) !== null
}

function hasSelectedOrganizationCookie(request?: Request | null): boolean {
  if (!request) return false
  const cookieHeader = typeof request.headers?.get === 'function' ? request.headers.get('cookie') : null
  return Boolean(parseSelectedOrganizationCookie(cookieHeader))
}

function buildOrganizationRequiredError(translate?: ScopeTranslateFn): CrudHttpError {
  return new CrudHttpError(400, {
    error: translate
      ? translate('planner.availability.errors.organizationRequired', 'Organization context is required')
      : 'Organization context is required',
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

async function resolveSuperAdminDefaultOrganizationScope(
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
    || homeScope.selectionRejected === true
    || (homeScope.tenantId !== undefined && normalizeScopeId(homeScope.tenantId) !== tenantId)
    || normalizeScopeId(homeScope.selectedId) !== homeOrgId
    || !isOrganizationAllowedByScope(homeScope, homeOrgId)
  ) {
    return null
  }
  return { organizationId: homeOrgId, scope: homeScope }
}

/**
 * Resolves the authorized single-organization command context for custom
 * planner write routes (`availability-weekly`, `availability-date-specific`).
 * Never falls back to raw home `auth.orgId`:
 * - 401 when unauthenticated or missing tenant context;
 * - 403 when scope is explicitly empty, feature-rejected, tenant-mismatched, or
 *   excludes the selected organization;
 * - 422 (`organization_selection_invalid`) when an explicit org selection was rejected;
 * - 400 (`organization_scope_required`) when no single authorized organization is
 *   selected (e.g. under `om_selected_org=__all__`).
 */
export async function resolveAuthorizedPlannerRequestContext(input: {
  container: AwilixContainer
  auth: AuthContext | null | undefined
  scope: OrganizationScope | null | undefined
  request?: Request
  translate: ScopeTranslateFn
}): Promise<CommandRuntimeContext> {
  const { container, auth, scope, request, translate } = input
  const authTenantId = normalizeScopeId(auth?.tenantId)
  if (!auth || !authTenantId) {
    throw new CrudHttpError(401, {
      error: translate('planner.availability.errors.unauthorized', 'Unauthorized'),
    })
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw buildOrganizationRequiredError(translate)
  }
  throwIfSelectionRejected(scope, request, translate)
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }

  const scopeTenantId = normalizeScopeId(scope.tenantId)
  if (scopeTenantId && scopeTenantId !== authTenantId && !isSuperAdminAuth(auth)) {
    throw forbidden()
  }
  const tenantId = scopeTenantId ?? authTenantId

  let effectiveScope = scope
  let organizationId = normalizeScopeId(scope.selectedId)
  if (organizationId) {
    if (!isOrganizationAllowedByScope(scope, organizationId)) {
      throw forbidden()
    }
  } else {
    const superAdminDefault = await resolveSuperAdminDefaultOrganizationScope(
      scope,
      auth,
      tenantId,
      container,
      request,
    )
    if (superAdminDefault) {
      organizationId = superAdminDefault.organizationId
      effectiveScope = superAdminDefault.scope
    }
  }

  if (!organizationId) {
    throw buildOrganizationRequiredError(translate)
  }

  const filterIds = normalizeScopeIds(effectiveScope.filterIds)
  const allowedIds = normalizeScopeIds(effectiveScope.allowedIds)
  const scopedIds = intersectOrganizationIds(filterIds, allowedIds)
  if (Array.isArray(scopedIds) && (scopedIds.length === 0 || !scopedIds.includes(organizationId))) {
    throw forbidden()
  }
  const organizationIds = scopedIds ?? [organizationId]

  const scopedAuth: NonNullable<AuthContext> = {
    ...auth,
    tenantId,
    orgId: organizationId,
  }

  return {
    container,
    auth: scopedAuth,
    organizationScope: effectiveScope,
    selectedOrganizationId: organizationId,
    organizationIds,
    request,
  }
}

/**
 * Resolves the authorized organization scope for `makeCrudRoute` planner write
 * actions (`availability`, `availability-rule-sets`). Never falls back to raw
 * `ctx.auth?.orgId`:
 * - 401 when unauthenticated or missing tenant context;
 * - 403 when scope is missing/unresolved, explicitly empty, feature-rejected,
 *   tenant-mismatched, or excludes the selected organization;
 * - 422 (`organization_selection_invalid`) when an explicit org selection was rejected;
 * - 400 (`organization_scope_required`) when no single authorized organization is
 *   selected (including `om_selected_org=__all__`).
 */
export function resolveAuthorizedPlannerCrudWriteScope(
  ctx: CrudCtx,
  translate: ScopeTranslateFn,
  options?: { allowSuperAdminUnselected?: boolean },
): AuthorizedPlannerCrudWriteScope {
  const auth = ctx.auth ?? null
  const authTenantId = normalizeScopeId(auth?.tenantId)
  if (!auth || !authTenantId) {
    throw new CrudHttpError(401, {
      error: translate('planner.availability.errors.unauthorized', 'Unauthorized'),
    })
  }

  const scope = ctx.organizationScope ?? null
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw forbidden()
  }
  throwIfSelectionRejected(scope, ctx.request, translate)
  if (
    isExplicitlyEmptyOrganizationScope(scope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
  ) {
    throw forbidden()
  }

  const scopeTenantId = normalizeScopeId(scope.tenantId)
  if (scopeTenantId && scopeTenantId !== authTenantId && !isSuperAdminAuth(auth)) {
    throw forbidden()
  }
  const tenantId = scopeTenantId ?? authTenantId

  const selectedOrganizationId = normalizeScopeId(ctx.selectedOrganizationId)
    ?? normalizeScopeId(scope.selectedId)
  if (selectedOrganizationId) {
    if (!isOrganizationAllowedByScope(scope, selectedOrganizationId)) {
      throw forbidden()
    }
    if (Array.isArray(ctx.organizationIds) && !ctx.organizationIds.includes(selectedOrganizationId)) {
      throw forbidden()
    }
    const scopedCtx: CrudCtx = {
      ...ctx,
      auth: { ...auth, tenantId, orgId: selectedOrganizationId },
      selectedOrganizationId,
    }
    return {
      tenantId,
      organizationId: selectedOrganizationId,
      ctx: scopedCtx,
    }
  }

  if (
    options?.allowSuperAdminUnselected === true
    && isSuperAdminAuth(auth)
    && isUnrestrictedAllOrganizationsScope(scope)
    && !hasSelectedOrganizationCookie(ctx.request)
  ) {
    const scopedCtx: CrudCtx = {
      ...ctx,
      auth: { ...auth, tenantId, orgId: null },
      selectedOrganizationId: null,
    }
    return {
      tenantId,
      organizationId: null,
      ctx: scopedCtx,
    }
  }

  throw buildOrganizationRequiredError(translate)
}

export function assertValidCommandOrganizationScope(
  ctx: CommandRuntimeContext,
  translate?: ScopeTranslateFn,
): void {
  const scope = ctx.organizationScope ?? null
  if (!scope) return
  if (isUnresolvedScopeSentinel(scope)) {
    throw buildOrganizationRequiredError(translate)
  }
  throwIfSelectionRejected(scope, ctx.request, translate)
  if (
    isExplicitlyEmptyOrganizationScope(scope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
  ) {
    throw forbidden()
  }
  const scopeTenantId = normalizeScopeId(scope.tenantId)
  const authTenantId = normalizeScopeId(ctx.auth?.tenantId)
  if (scopeTenantId && authTenantId && scopeTenantId !== authTenantId && !isSuperAdminAuth(ctx.auth)) {
    throw forbidden()
  }
}

export function hasExplicitBodyOrganizationId(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const record = raw as Record<string, unknown>
  return normalizeScopeId(record.organizationId) !== null
    || normalizeScopeId(record.organization_id) !== null
}
