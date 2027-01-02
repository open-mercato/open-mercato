import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  isExplicitlyEmptyOrganizationScope,
  organizationScopeRequiredResponse,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertAuthorizedTenantId,
  buildCrudErrorResponse,
  hasSelectedOrganizationCookie,
  isAllOrganizationsCookieSelected,
  isOrganizationAllowedByScope,
  isUnresolvedScopeSentinel,
  normalizeScopeId,
  resolveAuthorizedOrganizationIdsForSelected,
  throwIfSelectionRejected,
  type ScopeTranslateFn,
} from '../lib/authorizedOrgScope'

export type FormsAuthorizedScopeResolution =
  | {
      ok: true
      tenantId: string
      organizationId: string
      scopedAuth: NonNullable<AuthContext>
      organizationScope: OrganizationScope
      organizationIds: string[]
    }
  | {
      ok: false
      response: Response
    }

export async function resolveAuthorizedFormsScope(input: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
}): Promise<FormsAuthorizedScopeResolution> {
  const { translate } = await resolveTranslations()
  const translateFn = translate as ScopeTranslateFn
  const authTenantId = normalizeScopeId(input.auth.tenantId)
  if (!authTenantId && !isSuperAdminAuth(input.auth)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: translateFn('forms.errors.tenant_required', 'Tenant scope required') },
        { status: 403 },
      ),
    }
  }

  try {
    const scope = await resolveOrganizationScopeForRequest({
      container: input.container,
      auth: input.auth,
      request: input.request,
    })
    if (!scope || isUnresolvedScopeSentinel(scope)) {
      return { ok: false, response: organizationScopeRequiredResponse() }
    }
    const tenantId = assertAuthorizedTenantId(scope, input.auth, translateFn)
    throwIfSelectionRejected(scope, input.request, translateFn)
    if (isExplicitlyEmptyOrganizationScope(scope)) {
      throw forbidden()
    }
    if (isAllOrganizationsCookieSelected(input.request)) {
      return { ok: false, response: organizationScopeRequiredResponse() }
    }

    const selectedId = normalizeScopeId(scope.selectedId)
    let organizationId: string | null = null
    let organizationIds: string[] = []

    if (selectedId) {
      if (!isOrganizationAllowedByScope(scope, selectedId)) {
        throw forbidden()
      }
      organizationId = selectedId
      organizationIds = resolveAuthorizedOrganizationIdsForSelected(scope, selectedId)
    } else if (isSuperAdminAuth(input.auth)) {
      if (!hasSelectedOrganizationCookie(input.request)) {
        organizationId = normalizeScopeId(
          await resolveAuthorizedOrganizationIdForRequest({
            container: input.container,
            auth: input.auth,
            request: input.request,
          }),
        )
        if (organizationId) {
          organizationIds = [organizationId]
        }
      }
    } else {
      const candidateOrgId = normalizeScopeId(
        await resolveAuthorizedOrganizationIdForRequest({
          container: input.container,
          auth: input.auth,
          request: input.request,
        }),
      )
      if (candidateOrgId && isOrganizationAllowedByScope(scope, candidateOrgId)) {
        organizationId = candidateOrgId
        organizationIds = [candidateOrgId]
      }
    }

    if (!organizationId) {
      return { ok: false, response: organizationScopeRequiredResponse() }
    }

    const narrowedScope: OrganizationScope = {
      ...scope,
      tenantId,
      selectedId: organizationId,
      filterIds: [...organizationIds],
      allowedIds: [...organizationIds],
    }

    return {
      ok: true,
      tenantId,
      organizationId,
      scopedAuth: { ...input.auth, tenantId, orgId: organizationId },
      organizationScope: narrowedScope,
      organizationIds,
    }
  } catch (error) {
    if (isCrudHttpError(error)) {
      return {
        ok: false,
        response: buildCrudErrorResponse(error),
      }
    }
    throw error
  }
}
