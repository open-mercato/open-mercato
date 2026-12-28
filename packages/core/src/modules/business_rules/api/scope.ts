import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  isExplicitlyEmptyOrganizationScope,
  organizationScopeRequiredResponse,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveDetailTenantScope } from '@open-mercato/shared/lib/crud/detailTenantScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '../../directory/utils/organizationScope'

export type BusinessRulesRouteContext<TParams = Record<string, string | undefined>> = {
  params?: TParams
  auth?: AuthContext | null
}

export async function resolveRequestAuth(
  req: Request,
  ctx?: { auth?: AuthContext | null },
): Promise<AuthContext | null> {
  if (ctx && 'auth' in ctx && ctx.auth !== undefined) {
    return ctx.auth
  }
  return getAuthFromRequest(req)
}

export type SingleOrgScopeResolution =
  | {
      ok: true
      tenantId: string
      organizationId: string
    }
  | {
      ok: false
      response: Response
    }

/**
 * Resolve the single authorized organization for mutating, executing, or
 * single-org option endpoints. Never falls back to raw `auth.orgId` for
 * non-superadmins and never returns HTTP 401 when org scope is missing.
 */
export async function resolveBusinessRulesSingleOrgScope(input: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
}): Promise<SingleOrgScopeResolution> {
  let organizationId: string | null = null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container: input.container,
      auth: input.auth,
      request: input.request,
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return {
        ok: false,
        response: NextResponse.json(error.body, { status: error.status, headers: error.headers }),
      }
    }
    throw error
  }

  const tenantId = typeof input.auth.tenantId === 'string' && input.auth.tenantId.trim().length > 0
    ? input.auth.tenantId.trim()
    : null

  if (!tenantId || !organizationId) {
    return { ok: false, response: organizationScopeRequiredResponse() }
  }

  return { ok: true, tenantId, organizationId }
}

export type ListScopeResolution =
  | {
      ok: true
      tenantId: string
      organizationFilter?: string | { $in: string[] }
      decryptOrganizationId: string | null
      scope: OrganizationScope
    }
  | {
      ok: false
      response: Response
    }

/**
 * Resolve multi-organization read scope for list endpoints (`rules`, `sets`, `logs`).
 * Rejects explicitly empty scopes with 403 and invalid selections with 422.
 */
export async function resolveBusinessRulesListScope(input: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
}): Promise<ListScopeResolution> {
  const scope = await resolveOrganizationScopeForRequest({
    container: input.container,
    auth: input.auth,
    request: input.request,
  })

  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) {
    const { translate } = await resolveTranslations()
    return { ok: false, response: NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 }) }
  }

  if (scope.selectionRejected) {
    const { translate } = await resolveTranslations()
    const headers = input.request.method === 'GET'
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: translate(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422, ...(headers ? { headers } : {}) },
      ),
    }
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    const { translate } = await resolveTranslations()
    return { ok: false, response: NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 }) }
  }

  const tenantId = scope.tenantId
    ?? (typeof input.auth.tenantId === 'string' && input.auth.tenantId.trim().length > 0
      ? input.auth.tenantId.trim()
      : null)

  if (!tenantId) {
    return { ok: false, response: organizationScopeRequiredResponse() }
  }

  if (Array.isArray(scope.filterIds)) {
    const organizationFilter = scope.filterIds.length === 1
      ? scope.filterIds[0]
      : { $in: scope.filterIds }
    const decryptOrganizationId = scope.selectedId
      ?? (scope.filterIds.length === 1 ? scope.filterIds[0] : null)
    return {
      ok: true,
      tenantId,
      organizationFilter,
      decryptOrganizationId,
      scope,
    }
  }

  // `filterIds === null`: unrestricted within tenant (e.g. superadmin viewing "All organizations")
  return {
    ok: true,
    tenantId,
    organizationFilter: undefined,
    decryptOrganizationId: scope.selectedId ?? null,
    scope,
  }
}

export type DetailScopeResolution =
  | {
      ok: true
      where: Record<string, unknown>
      tenantId: string | null
      decryptOrganizationId: string | null
      scope: OrganizationScope
    }
  | {
      ok: false
      response: Response
    }

/**
 * Resolve tenant + multi-org scope for detail GET endpoints (`rules/[id]`, `sets/[id]`, `logs/[id]`).
 * Collapses explicitly empty scopes and missing tenant scope for non-superadmins to 404 to prevent
 * existence oracles (#2825, #5504).
 */
export async function resolveBusinessRulesDetailScope(input: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
  baseWhere: Record<string, unknown>
  notFoundKey: string
  notFoundFallback: string
}): Promise<DetailScopeResolution> {
  const tenantCheck = resolveDetailTenantScope(input.baseWhere, input.auth)
  if (!tenantCheck.allowed) {
    const { translate } = await resolveTranslations()
    return {
      ok: false,
      response: NextResponse.json(
        { error: translate(input.notFoundKey, input.notFoundFallback) },
        { status: 404 },
      ),
    }
  }

  const scope = await resolveOrganizationScopeForRequest({
    container: input.container,
    auth: input.auth,
    request: input.request,
  })

  if (scope.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) {
    const { translate } = await resolveTranslations()
    return {
      ok: false,
      response: NextResponse.json(
        { error: translate(input.notFoundKey, input.notFoundFallback) },
        { status: 404 },
      ),
    }
  }

  const where: Record<string, unknown> = { ...tenantCheck.where }
  let decryptOrganizationId: string | null = scope.selectedId ?? null

  if (Array.isArray(scope.filterIds)) {
    where.organizationId = scope.filterIds.length === 1
      ? scope.filterIds[0]
      : { $in: scope.filterIds }
    if (!decryptOrganizationId && scope.filterIds.length === 1) {
      decryptOrganizationId = scope.filterIds[0]
    }
  }

  return {
    ok: true,
    where,
    tenantId: scope.tenantId ?? tenantCheck.tenantId,
    decryptOrganizationId,
    scope,
  }
}
