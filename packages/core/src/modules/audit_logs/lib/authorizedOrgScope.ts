import { NextResponse } from 'next/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  normalizeReadScopeData,
  type ReadScope,
} from '@open-mercato/shared/lib/auth/readScope'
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
  type FeatureCheckContext,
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

type CookieCapableRequest = Request & {
  cookies?: { get?: (name: string) => { value?: string } | undefined }
}

export type AuthorizedAuditReadScope = {
  tenantId: string | null
  organizationId: string | null
  authorizedOrganizationId: string | null
  scopedAuth: NonNullable<AuthContext>
  readScope: ReadScope
  organizationScope: OrganizationScope
}

export type AuthorizedAuditReplayScope = {
  tenantId: string | null
  featureOrganizationId: string | null
  selectedOrganizationId: string | null
  allOrganizationsSelected: boolean
  singleOrganizationId: string | null
  organizationIds: string[] | null
  scopedAuth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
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

export function isAllOrganizationsCookieSelected(request?: Request): boolean {
  const value = readSelectedOrganizationCookie(request)
  return Boolean(value && isAllOrganizationsSelection(value))
}

/**
 * Detects an unresolved scope sentinel (`scope` missing, `tenantId === ''`, or
 * `tenantId === null` for a non-global caller).
 *
 * A tenant-less superadmin (`isSuperAdminAuth(auth) && !auth.tenantId`) legitimately
 * carries `scope.tenantId === null` when performing cross-tenant audit operations,
 * so callers may opt into allowing that case via `allowTenantlessSuperAdmin`.
 */
export function isUnresolvedScopeSentinel(
  scope: OrganizationScope | null | undefined,
  options?: { allowTenantlessSuperAdmin?: boolean; auth?: AuthContext | null },
): boolean {
  if (!scope) return true
  if (typeof scope.tenantId === 'string' && scope.tenantId.trim().length === 0) return true
  if (scope.tenantId === null) {
    if (
      options?.allowTenantlessSuperAdmin
      && isSuperAdminAuth(options.auth)
      && !normalizeScopeId(options.auth?.tenantId)
    ) {
      return false
    }
    return true
  }
  return false
}

export function isOrganizationAllowedByScope(
  scope: OrganizationScope | null | undefined,
  organizationId: string | null | undefined,
  options?: { allowTenantlessSuperAdmin?: boolean; auth?: AuthContext | null },
): boolean {
  if (!scope || isUnresolvedScopeSentinel(scope, options)) return false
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
  options?: {
    allowTenantless?: boolean
    allowTenantlessSuperAdmin?: boolean
    translate?: ScopeTranslateFn
  },
): string | null {
  const translate = options?.translate
  const authTenantId = normalizeScopeId(auth?.tenantId)
  const scopeTenantId = normalizeScopeId(scope?.tenantId)
  const superAdmin = isSuperAdminAuth(auth)

  if (auth && !superAdmin) {
    if (!authTenantId) {
      if (scopeTenantId) {
        throw forbiddenError(translate)
      }
      if (options?.allowTenantless) {
        return null
      }
      throw forbiddenError(translate)
    }
    if (scopeTenantId && scopeTenantId !== authTenantId) {
      throw forbiddenError(translate)
    }
    return authTenantId
  }

  const tenantId = scopeTenantId ?? authTenantId
  if (!tenantId) {
    if (options?.allowTenantlessSuperAdmin) {
      return null
    }
    throw organizationScopeRequiredError(translate)
  }
  return tenantId
}

/**
 * Validates the resolved read scope for audit-log list/export routes (`actions`, `actions/export`,
 * `access`) without falling back to raw home `auth.orgId`.
 *
 * - Rejects unresolved scope sentinels (`tenantId: null` for tenant-bound/non-superadmin callers,
 *   empty string `tenantId`, or missing scope).
 * - Rejects cross-tenant scope mismatches for non-superadmin callers.
 * - Fails closed on `scope.selectionRejected`: 403 for feature-rejected selections, 422
 *   (`organization_selection_invalid`) with `Set-Cookie` clear on GET for stale/unauthorized cookies.
 * - Enforces `emptyScopeBehavior`: `'forbid'` throws 403 (`actions`, `actions/export`); `'empty'`
 *   preserves the fail-closed empty `readScope` (`access`).
 * - Returns `scopedAuth` with `tenantId` and `orgId` bound to the authorized scope (never raw home `auth.orgId`).
 */
export function resolveAuthorizedAuditReadScope(input: {
  auth: NonNullable<AuthContext>
  featureContext: FeatureCheckContext
  readScope: ReadScope
  organizationId: string | null
  request: Request
  emptyScopeBehavior: 'forbid' | 'empty'
  translate?: ScopeTranslateFn
}): AuthorizedAuditReadScope {
  const { auth, featureContext, readScope, organizationId, request, emptyScopeBehavior, translate } = input
  const scope = featureContext?.scope
  const sentinelOpts = { allowTenantlessSuperAdmin: true, auth }

  if (isUnresolvedScopeSentinel(scope, sentinelOpts)) {
    throw organizationScopeRequiredError(translate)
  }
  const activeScope = scope as OrganizationScope
  const authorizedTenantId = assertAuthorizedTenantId(activeScope, auth, {
    allowTenantlessSuperAdmin: true,
    translate,
  })
  throwIfSelectionRejected(activeScope, request, translate)

  const readScopeData = normalizeReadScopeData(readScope)
  // Keep downstream tenant scope aligned with the exact tenant predicate queried by `readScope`
  // so superadmin tenant switches cannot split-brain query vs RBAC/redaction/export-audit.
  const effectiveTenantId = readScopeData.kind === 'tenant'
    ? readScopeData.tenantId
    : (readScopeData.kind === 'allTenants' ? null : authorizedTenantId)

  if (isExplicitlyEmptyOrganizationScope(activeScope)) {
    if (emptyScopeBehavior === 'forbid') {
      throw forbiddenError(translate)
    }
    return {
      tenantId: effectiveTenantId,
      organizationId,
      authorizedOrganizationId: null,
      scopedAuth: { ...auth, tenantId: effectiveTenantId, orgId: null },
      readScope,
      organizationScope: activeScope,
    }
  }

  const selectedId = normalizeScopeId(activeScope.selectedId)
  if (selectedId && !isOrganizationAllowedByScope(activeScope, selectedId, sentinelOpts)) {
    throw forbiddenError(translate)
  }

  // On read routes, `?organizationId=` may switch to any organization inside `allowedIds`
  // (matching `deriveReadScope`), so validate the effective read org against `allowedIds`
  // and force `null` whenever the read scope itself collapsed to `none`.
  const normalizedOrgId = normalizeScopeId(organizationId)
  const visibleAllowedIds = normalizeScopeIds(activeScope.allowedIds)
  const orgAllowedForRead = Boolean(
    normalizedOrgId
    && readScopeData.kind !== 'none'
    && (visibleAllowedIds === null || visibleAllowedIds.includes(normalizedOrgId)),
  )
  const authorizedOrganizationId = orgAllowedForRead ? normalizedOrgId : null

  return {
    tenantId: effectiveTenantId,
    organizationId,
    authorizedOrganizationId,
    scopedAuth: { ...auth, tenantId: effectiveTenantId, orgId: authorizedOrganizationId },
    readScope,
    organizationScope: activeScope,
  }
}

/**
 * Validates the resolved feature-check context for audit replay routes (`undo`, `redo`)
 * without ever falling back to raw home `auth.orgId`.
 */
export function resolveAuthorizedAuditReplayScope(input: {
  auth: NonNullable<AuthContext>
  scope: OrganizationScope | null | undefined
  organizationId: string | null | undefined
  request: Request
  translate?: ScopeTranslateFn
}): AuthorizedAuditReplayScope {
  const { auth, scope, organizationId, request, translate } = input
  const sentinelOpts = { allowTenantlessSuperAdmin: true, auth }

  if (isUnresolvedScopeSentinel(scope, sentinelOpts)) {
    throw organizationScopeRequiredError(translate)
  }
  const activeScope = scope as OrganizationScope
  const tenantId = assertAuthorizedTenantId(activeScope, auth, {
    allowTenantless: true,
    allowTenantlessSuperAdmin: true,
    translate,
  })
  throwIfSelectionRejected(activeScope, request, translate)

  if (isExplicitlyEmptyOrganizationScope(activeScope)) {
    throw forbiddenError(translate)
  }

  const filterIds = normalizeScopeIds(activeScope.filterIds)
  const allowedIds = normalizeScopeIds(activeScope.allowedIds)
  const effectiveOrgIds = intersectOrganizationIds(filterIds, allowedIds)
  if (effectiveOrgIds !== null && effectiveOrgIds.length === 0) {
    throw forbiddenError(translate)
  }

  // Case 1: Concrete selected organization in scope.
  const concreteSelectedId = normalizeScopeId(activeScope.selectedId)
  if (concreteSelectedId) {
    if (!isOrganizationAllowedByScope(activeScope, concreteSelectedId, sentinelOpts)) {
      throw forbiddenError(translate)
    }
    const scopedFilterIds = filterIds !== null
      ? (intersectOrganizationIds(filterIds, allowedIds) ?? [])
      : null
    if (scopedFilterIds !== null && (scopedFilterIds.length === 0 || !scopedFilterIds.includes(concreteSelectedId))) {
      throw forbiddenError(translate)
    }
    return {
      tenantId,
      featureOrganizationId: concreteSelectedId,
      selectedOrganizationId: concreteSelectedId,
      allOrganizationsSelected: false,
      singleOrganizationId: concreteSelectedId,
      organizationIds: scopedFilterIds ?? effectiveOrgIds,
      scopedAuth: { ...auth, tenantId, orgId: concreteSelectedId },
      organizationScope: activeScope,
    }
  }

  // Case 2: Explicit null selectedId ("All organizations" or unselected concrete org).
  // Never fall back to raw home `auth.orgId`.
  if (activeScope.selectedId === null) {
    const normalizedOrgId = normalizeScopeId(organizationId)
    const validatedFeatureOrgId = normalizedOrgId && isOrganizationAllowedByScope(activeScope, normalizedOrgId, sentinelOpts)
      ? normalizedOrgId
      : null
    const allOrganizationsSelected = isAllOrganizationsCookieSelected(request) || Boolean(validatedFeatureOrgId)
    return {
      tenantId,
      featureOrganizationId: validatedFeatureOrgId,
      selectedOrganizationId: null,
      allOrganizationsSelected,
      singleOrganizationId: null,
      organizationIds: effectiveOrgIds,
      scopedAuth: { ...auth, tenantId, orgId: null },
      organizationScope: activeScope,
    }
  }

  // Case 3: `scope.selectedId === undefined` (minimal unit-test double or non-cookie caller).
  // Only trust `organizationId` when it is permitted by the resolved scope; never fall back to raw `auth.orgId`.
  const normalizedOrgId = normalizeScopeId(organizationId)
  if (normalizedOrgId && !isOrganizationAllowedByScope(activeScope, normalizedOrgId, sentinelOpts)) {
    throw forbiddenError(translate)
  }
  return {
    tenantId,
    featureOrganizationId: normalizedOrgId,
    selectedOrganizationId: normalizedOrgId,
    allOrganizationsSelected: false,
    singleOrganizationId: normalizedOrgId,
    organizationIds: effectiveOrgIds,
    scopedAuth: { ...auth, tenantId, orgId: normalizedOrgId },
    organizationScope: activeScope,
  }
}

function translateAuditScopeErrorBody(
  status: number,
  body: Record<string, unknown>,
  translate: ScopeTranslateFn,
): Record<string, unknown> {
  if (body.code === 'organization_selection_invalid') {
    return {
      ...body,
      error: translate(SELECTION_INVALID_KEY, DEFAULT_SELECTION_INVALID_MESSAGE),
    }
  }
  if (body.code === ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE) {
    return {
      ...body,
      error: translate(ORGANIZATION_REQUIRED_KEY, DEFAULT_ORGANIZATION_REQUIRED_MESSAGE),
    }
  }
  if (status === 403 && body.error === DEFAULT_FORBIDDEN_MESSAGE) {
    return {
      ...body,
      error: translate(FORBIDDEN_KEY, DEFAULT_FORBIDDEN_MESSAGE),
    }
  }
  return translateCrudErrorBody(body, translate)
}

export function buildCrudErrorResponse(
  err: CrudHttpError,
  options?: {
    body?: Record<string, unknown>
    translate?: ScopeTranslateFn
  },
): NextResponse {
  const headers = new Headers()
  if (err.headers) {
    const source = new Headers(err.headers)
    const setCookies = typeof source.getSetCookie === 'function' ? source.getSetCookie() : []
    for (const cookie of setCookies) {
      headers.append('set-cookie', cookie)
    }
    source.forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') {
        if (setCookies.length === 0) headers.append(key, value)
      } else {
        headers.set(key, value)
      }
    })
  }
  const body = options?.body ?? (options?.translate ? translateAuditScopeErrorBody(err.status, err.body, options.translate) : err.body)
  const hasHeaders = Array.from(headers.keys()).length > 0
  return NextResponse.json(body, {
    status: err.status,
    ...(hasHeaders ? { headers } : {}),
  })
}
