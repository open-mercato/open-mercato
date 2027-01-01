import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
  resolveSingleOrganizationIdOrDeny,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  SELECTED_ORGANIZATION_COOKIE,
  isAllOrganizationsSelection,
  parseSelectedOrganizationCookie,
} from '@open-mercato/shared/lib/scope/cookies'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`
const ORGANIZATION_SELECTION_INVALID_KEY = 'api.errors.organizationSelectionInvalid'
const ORGANIZATION_SELECTION_INVALID_FALLBACK =
  'Your selected organization is no longer available. Please re-select an organization and try again.'
const ORGANIZATION_REQUIRED_KEY = 'api.errors.organizationRequired'

function normalizeScopeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isFeatureRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

function organizationSelectionInvalidError(req?: Request, message?: string): CrudHttpError {
  const headers = req?.method?.toUpperCase() === 'GET'
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  return new CrudHttpError(
    422,
    {
      error: message ?? ORGANIZATION_SELECTION_INVALID_KEY,
      code: 'organization_selection_invalid',
    },
    headers ? { headers } : undefined,
  )
}

async function translatedSelectionInvalidMessage(): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate(ORGANIZATION_SELECTION_INVALID_KEY, ORGANIZATION_SELECTION_INVALID_FALLBACK)
  } catch {
    return ORGANIZATION_SELECTION_INVALID_FALLBACK
  }
}

export function isExplicitAllOrganizationsRequest(req?: Request): boolean {
  const cookieHeader = req?.headers?.get('cookie') ?? null
  if (!cookieHeader) return false
  const selected = parseSelectedOrganizationCookie(cookieHeader)
  return selected !== null && isAllOrganizationsSelection(selected)
}

export function assertValidRequestOrganizationScope(
  scope: OrganizationScope | null | undefined,
  auth: AuthContext | null | undefined,
  req?: Request,
  options?: {
    requireTenantId?: boolean
    allowEmptyScope?: boolean
    selectionInvalidMessage?: string
  },
): void {
  if (!scope) {
    throw forbidden()
  }
  const authTenantId = normalizeScopeId(auth?.tenantId)
  const scopeTenantId = normalizeScopeId(scope.tenantId)
  if (options?.requireTenantId && scope.tenantId !== undefined && !scopeTenantId && !isSuperAdminAuth(auth)) {
    throw forbidden()
  }
  if (scopeTenantId && authTenantId && scopeTenantId !== authTenantId && !isSuperAdminAuth(auth)) {
    throw forbidden()
  }
  if (scope.selectionRejected === true) {
    if (isFeatureRejectedSelection(scope)) {
      throw forbidden()
    }
    throw organizationSelectionInvalidError(req, options?.selectionInvalidMessage)
  }
  if (!options?.allowEmptyScope && isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
}

export async function assertValidRequestOrganizationSelection(
  scope: OrganizationScope | null | undefined,
  auth: AuthContext | null | undefined,
  req?: Request,
  options?: { allowEmptyScope?: boolean },
): Promise<void> {
  try {
    assertValidRequestOrganizationScope(scope, auth, req, {
      allowEmptyScope: options?.allowEmptyScope,
    })
  } catch (err) {
    if (isCrudHttpError(err) && err.status === 422 && err.body?.code === 'organization_selection_invalid') {
      const message = await translatedSelectionInvalidMessage()
      throw organizationSelectionInvalidError(req, message)
    }
    throw err
  }
}

export function isOrganizationAllowedInScope(
  scope: OrganizationScope | null | undefined,
  organizationIds: readonly string[] | null | undefined,
  organizationId: string,
): boolean {
  if (!scope) return false
  if (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(organizationId)) {
    return false
  }
  if (Array.isArray(scope.filterIds) && !scope.filterIds.includes(organizationId)) {
    return false
  }
  if (Array.isArray(organizationIds) && !organizationIds.includes(organizationId)) {
    return false
  }
  return true
}

/**
 * Resolves the single authorized organization for a `makeCrudRoute` write handler
 * (`create.mapToEntity` / `beforeCreate`). Never falls back to raw `ctx.auth?.orgId`:
 * - 403 when scope is missing, tenant-mismatched, explicitly empty, feature-rejected,
 *   or excludes the resolved organization id;
 * - 422 (`organization_selection_invalid`) when an explicit org selection was rejected;
 * - 400 (`organization_scope_required`) when no single authorized organization is selected
 *   (e.g. under "All organizations").
 */
export function resolveAuthorizedCrudWriteScope(ctx: CrudCtx): { tenantId: string; organizationId: string } {
  const auth = ctx.auth ?? null
  const tenantId = normalizeScopeId(auth?.tenantId)
  if (!auth || !tenantId) {
    throw new CrudHttpError(400, {
      error: ORGANIZATION_REQUIRED_KEY,
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  const scope = ctx.organizationScope ?? null
  assertValidRequestOrganizationScope(scope, auth, ctx.request, { requireTenantId: true })
  if (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0) {
    throw forbidden()
  }
  const organizationId = normalizeScopeId(ctx.selectedOrganizationId ?? scope!.selectedId)
  if (!organizationId) {
    throw new CrudHttpError(400, {
      error: ORGANIZATION_REQUIRED_KEY,
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  if (!isOrganizationAllowedInScope(scope, ctx.organizationIds, organizationId)) {
    throw forbidden()
  }
  return { tenantId, organizationId }
}

/**
 * Resolves the authorized organization id for one item returned by a `makeCrudRoute`
 * list query (used by `afterList` projections). Never falls back to raw `ctx.auth?.orgId`.
 */
export function resolveAuthorizedCrudListItemOrganizationId(
  ctx: CrudCtx,
  item: Record<string, unknown>,
): string | null {
  const auth = ctx.auth ?? null
  const tenantId = normalizeScopeId(auth?.tenantId)
  const scope = ctx.organizationScope ?? null
  if (!auth || !tenantId || !scope || scope.selectionRejected === true) {
    return null
  }
  if (scope.tenantId !== undefined) {
    const scopeTenantId = normalizeScopeId(scope.tenantId)
    if (!scopeTenantId && !isSuperAdminAuth(auth)) {
      return null
    }
    if (scopeTenantId && scopeTenantId !== tenantId && !isSuperAdminAuth(auth)) {
      return null
    }
  }
  if (
    isExplicitlyEmptyOrganizationScope(scope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
  ) {
    return null
  }
  const organizationId = normalizeScopeId(item.organization_id)
    ?? normalizeScopeId(ctx.selectedOrganizationId ?? scope.selectedId)
  if (!organizationId) return null
  if (!isOrganizationAllowedInScope(scope, ctx.organizationIds, organizationId)) {
    return null
  }
  return organizationId
}

/**
 * The organization a custom route scopes its data to: the one selected in the
 * organization switcher (validated against the caller's accessible orgs), else the
 * caller's home organization when authorized and not under explicit "All organizations".
 * Throws a 403 `CrudHttpError` when the caller's organization scope is explicitly empty,
 * feature-rejected, or tenant-mismatched, and a 422 `CrudHttpError` when a concrete
 * selected organization was rejected.
 */
export async function resolveRequestOrganizationId({
  req,
  auth,
  container,
}: {
  req: Request
  auth: AuthContext
  container: AwilixContainer
}): Promise<string | null> {
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  await assertValidRequestOrganizationSelection(scope, auth, req)
  const selectedId = normalizeScopeId(scope.selectedId)
  if (!selectedId && isExplicitAllOrganizationsRequest(req)) {
    return null
  }
  return resolveSingleOrganizationIdOrDeny(scope, auth) ?? null
}
