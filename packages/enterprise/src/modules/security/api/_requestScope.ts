import type { AwilixContainer } from 'awilix'
import { getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { ALL_ORGANIZATIONS_COOKIE_VALUE, SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import {
  getSelectedOrganizationFromRequest,
  isSelectionRejectedByFeatureScope,
  resolveFeatureCheckContext,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

type Auth = NonNullable<AuthContext>

export type ResolvedSecurityRequestOrganizationScope = {
  organizationId: string | null
  organizationScope: OrganizationScope
  selectedOrganizationId: string | null
  organizationIds: string[] | null
  scopedAuth: Auth
}

export type ResolveSecurityRequestScopeOptions = {
  requiredFeatures?: readonly string[]
  legacyFeatureSets?: readonly (readonly string[])[]
  /**
   * When true, a feature-scope rejection caused only by an implicit home-org
   * fallback (when the request carried no explicit `om_selected_org` cookie)
   * narrows to the caller's feature-approved organizations instead of 403.
   * Explicit unauthorized `om_selected_org` selections always fail closed.
   */
  allowImplicitHomeFallbackToFeatureScope?: boolean
}

function isReadHttpMethod(method: string | undefined): boolean {
  const normalized = (method ?? 'GET').toUpperCase()
  return normalized === 'GET' || normalized === 'HEAD'
}

function hasExplicitConcreteOrganizationSelection(req: Request): boolean {
  const selected = getSelectedOrganizationFromRequest(req)
  if (!selected) return false
  const trimmed = selected.trim()
  return trimmed.length > 0 && trimmed !== ALL_ORGANIZATIONS_COOKIE_VALUE
}

function dedupeIds(ids: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(ids)) return null
  return Array.from(new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0)))
}

function isDispatcherBoundForFeatures(
  req: Request,
  requiredFeatures: readonly string[] | undefined,
  legacyFeatureSets: readonly (readonly string[])[] | undefined,
): boolean {
  if (!requiredFeatures?.length || (legacyFeatureSets && legacyFeatureSets.length > 0)) {
    return false
  }
  const bound = getRouteFeatureContext(req)
  if (!bound || !Array.isArray(bound.requireFeatures) || bound.requireFeatures.length === 0) {
    return false
  }
  const boundSet = new Set(bound.requireFeatures)
  return requiredFeatures.every((feature) => boundSet.has(feature))
}

export async function resolveSecurityRequestOrganizationScope(
  container: AwilixContainer,
  auth: Auth,
  req: Request,
  options: ResolveSecurityRequestScopeOptions = {},
): Promise<ResolvedSecurityRequestOrganizationScope> {
  const isGetRequest = (req.method ?? 'GET').toUpperCase() === 'GET'
  let organizationScope: OrganizationScope
  let featureCheckOrgId: string | null = null

  if (isSuperAdminAuth(auth)) {
    organizationScope = await resolveOrganizationScopeForRequest({
      container,
      auth,
      request: req,
    })
  } else {
    const reuseDispatcherBinding = isDispatcherBoundForFeatures(
      req,
      options.requiredFeatures,
      options.legacyFeatureSets,
    )
    const featureContext = await resolveFeatureCheckContext({
      container,
      auth,
      request: req,
      ...(!reuseDispatcherBinding && options.requiredFeatures?.length
        ? { requiredFeatures: options.requiredFeatures }
        : {}),
      ...(!reuseDispatcherBinding && options.legacyFeatureSets?.length
        ? { legacyFeatureSets: options.legacyFeatureSets }
        : {}),
    })
    if (featureContext.outsideScope) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, {
        error: translate('api.errors.organizationOutsideScope', 'The selected organization is outside your access scope.'),
        code: 'organization_outside_scope',
      })
    }
    if (featureContext.adjusted && !isReadHttpMethod(req.method)) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: translate(
          'api.errors.organizationSelectionAdjusted',
          'Your organization selection was adjusted. Review the page and try again.',
        ),
        code: 'organization_selection_adjusted',
      })
    }
    organizationScope = featureContext.scope
    featureCheckOrgId = featureContext.organizationId
  }

  const allowedIds = dedupeIds(organizationScope.allowedIds)
  if (Array.isArray(allowedIds) && allowedIds.length === 0) {
    throw forbidden()
  }

  if (isSelectionRejectedByFeatureScope(organizationScope)) {
    const allowImplicitFallback = options.allowImplicitHomeFallbackToFeatureScope === true
      && !hasExplicitConcreteOrganizationSelection(req)
      && Array.isArray(allowedIds)
      && allowedIds.length > 0
    if (allowImplicitFallback) {
      organizationScope = {
        selectedId: allowedIds.length === 1 ? allowedIds[0] : null,
        filterIds: [...allowedIds],
        allowedIds: [...allowedIds],
        tenantId: organizationScope.tenantId,
      }
      featureCheckOrgId = allowedIds[0] ?? null
    } else {
      throw forbidden()
    }
  }

  if (organizationScope.selectionRejected) {
    const { translate } = await resolveTranslations()
    const headers = isGetRequest
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    throw new CrudHttpError(422, {
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    }, headers ? { headers } : undefined)
  }

  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw forbidden()
  }

  const scopedOrganizationIds = dedupeIds(organizationScope.filterIds) ?? allowedIds
  const isAllOrganizationsScope =
    organizationScope.selectedId === null
    && organizationScope.filterIds === null
    && organizationScope.allowedIds === null
  const selectedOrganizationId = isAllOrganizationsScope
    ? null
    : (organizationScope.selectedId
      ?? (scopedOrganizationIds && scopedOrganizationIds.length === 1 ? scopedOrganizationIds[0] : null))
  const organizationIds = isAllOrganizationsScope
    ? null
    : (scopedOrganizationIds ?? (selectedOrganizationId ? [selectedOrganizationId] : null))
  const organizationId = isAllOrganizationsScope
    ? null
    : (selectedOrganizationId
      ?? (featureCheckOrgId
        && (!scopedOrganizationIds || scopedOrganizationIds.includes(featureCheckOrgId))
        ? featureCheckOrgId
        : null))
  const scopedAuth: Auth = {
    ...auth,
    tenantId: organizationScope.tenantId ?? auth.tenantId ?? null,
    orgId: selectedOrganizationId,
  }
  return {
    organizationId,
    organizationScope,
    selectedOrganizationId,
    organizationIds,
    scopedAuth,
  }
}
