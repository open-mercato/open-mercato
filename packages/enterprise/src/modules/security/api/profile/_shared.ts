import { NextResponse } from 'next/server'
import type { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isAllOrganizationsSelection,
  SELECTED_ORGANIZATION_COOKIE,
} from '@open-mercato/core/modules/directory/constants'
import {
  getSelectedOrganizationFromRequest,
  isSelectionRejectedByFeatureScope,
  resolveAuthorizedOrganizationIdForRequest,
  resolveFeatureCheckContext,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { localizeSecurityApiBody } from '../i18n'

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>
type Auth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>

export type ResolvedProfileOrganizationScope = {
  organizationId: string | null
  organizationScope: OrganizationScope
  tenantId: string | null
  scopedAuth: Auth
}

export type ResolveSecuritySelfServiceScopeOptions = {
  validateSuperAdminSelection?: boolean
  resolveOrganizationScope?: typeof resolveOrganizationScopeForRequest
  resolveAuthorizedOrganizationId?: typeof resolveAuthorizedOrganizationIdForRequest
}

async function createInvalidOrganizationSelectionError(req: Request): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const headers = (req.method ?? 'GET').toUpperCase() === 'GET'
    ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
    : undefined
  return new CrudHttpError(
    422,
    {
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    },
    headers ? { headers } : undefined,
  )
}

export async function resolveProfileOrganizationScope(
  container: RequestContainer,
  auth: Auth,
  req: Request,
  options?: ResolveSecuritySelfServiceScopeOptions,
): Promise<ResolvedProfileOrganizationScope> {
  const resolveScope = options?.resolveOrganizationScope ?? resolveOrganizationScopeForRequest
  const resolveAuthorizedOrgId = options?.resolveAuthorizedOrganizationId ?? resolveAuthorizedOrganizationIdForRequest

  if (isSuperAdminAuth(auth)) {
    const selectedFromCookie = getSelectedOrganizationFromRequest(req)
    const tenantId = auth.tenantId ?? null
    if (selectedFromCookie && isAllOrganizationsSelection(selectedFromCookie)) {
      return {
        organizationId: null,
        organizationScope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
        tenantId,
        scopedAuth: { ...auth, tenantId, orgId: null },
      }
    }
    if (selectedFromCookie && options?.validateSuperAdminSelection !== false) {
      const scope = await resolveScope({
        container,
        auth,
        request: req,
        tenantId,
      })
      if (scope.selectionRejected) {
        throw await createInvalidOrganizationSelectionError(req)
      }
      const resolvedTenantId = scope.tenantId ?? tenantId
      return {
        organizationId: scope.selectedId,
        organizationScope: scope,
        tenantId: resolvedTenantId,
        scopedAuth: { ...auth, tenantId: resolvedTenantId, orgId: scope.selectedId },
      }
    }
    const hasSwitchedTenantWithoutOrgOverride = 'actorTenantId' in auth
      && (auth.actorTenantId ?? null) !== tenantId
      && !('actorOrgId' in auth)
    const organizationId = hasSwitchedTenantWithoutOrgOverride
      ? null
      : await resolveAuthorizedOrgId({
        container,
        auth,
        request: req,
        allowAllOrganizations: true,
      })
    return {
      organizationId,
      organizationScope: {
        selectedId: organizationId,
        filterIds: organizationId ? [organizationId] : null,
        allowedIds: null,
        tenantId,
      },
      tenantId,
      scopedAuth: { ...auth, tenantId, orgId: organizationId },
    }
  }

  const featureContext = await resolveFeatureCheckContext({
    container,
    auth,
    request: req,
  })
  if (featureContext.outsideScope) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(403, {
      error: translate('api.errors.organizationOutsideScope', 'The selected organization is outside your access scope.'),
      code: 'organization_outside_scope',
    })
  }
  const method = (req.method ?? 'GET').toUpperCase()
  if (featureContext.adjusted && method !== 'GET' && method !== 'HEAD') {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(409, {
      error: translate(
        'api.errors.organizationSelectionAdjusted',
        'Your organization selection was adjusted. Review the page and try again.',
      ),
      code: 'organization_selection_adjusted',
    })
  }
  const organizationScope = featureContext.scope
  if (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0) {
    throw forbidden()
  }
  if (isSelectionRejectedByFeatureScope(organizationScope)) {
    throw forbidden()
  }
  if (organizationScope.selectionRejected) {
    throw await createInvalidOrganizationSelectionError(req)
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw forbidden()
  }
  const organizationId = featureContext.organizationId
  const tenantId = organizationScope.tenantId ?? auth.tenantId ?? null
  return {
    organizationId,
    organizationScope,
    tenantId,
    scopedAuth: { ...auth, tenantId, orgId: organizationId },
  }
}

export async function mapProfileScopeError(error: unknown): Promise<NextResponse | null> {
  if (!isCrudHttpError(error)) return null
  return NextResponse.json(await localizeSecurityApiBody(error.body), {
    status: error.status,
    ...(error.headers ? { headers: error.headers } : {}),
  })
}
