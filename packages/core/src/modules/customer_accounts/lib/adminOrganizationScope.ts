import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isExplicitlyEmptyOrganizationScope,
  organizationScopeRequiredResponse,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

type ScopeFailure = { ok: false; response: Response }

export type AdminTargetOrganizationResult = { ok: true; organizationId: string } | ScopeFailure

const organizationIdSchema = z.string().uuid()

async function organizationNotFound(): Promise<ScopeFailure> {
  const { translate } = await resolveTranslations()
  return {
    ok: false,
    response: NextResponse.json({ ok: false, error: translate('customer_accounts.admin.errors.organizationNotFound', 'Organization not found') }, { status: 400 }),
  }
}

/**
 * Resolves the organization a staff-initiated customer-accounts write targets.
 *
 * Without a request the caller's active organization is used, falling back to the
 * actor's own organization under an "all organizations" selection.
 *
 * An explicitly requested organization is honored only when the organization-scope
 * resolver grants it for the caller's own tenant: it must exist, not be deleted, and
 * sit inside the caller's allowed organization set.
 */
export async function resolveAdminTargetOrganization({
  container,
  auth,
  request,
  requestedOrganizationId,
}: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
  requestedOrganizationId?: string | null
}): Promise<AdminTargetOrganizationResult> {
  const requested = typeof requestedOrganizationId === 'string' && requestedOrganizationId.trim().length > 0
    ? requestedOrganizationId.trim()
    : null

  if (!requested) {
    let organizationId: string | null
    try {
      organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request })
    } catch (error) {
      if (isCrudHttpError(error)) {
        let body: Record<string, unknown>
        if (typeof error.body === 'object' && error.body !== null && !Array.isArray(error.body)) {
          body = { ...error.body, ok: false }
        } else {
          const { translate } = await resolveTranslations()
          body = {
            ok: false,
            error: error.message || translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions'),
          }
        }
        return {
          ok: false,
          response: NextResponse.json(body, { status: error.status, headers: error.headers }),
        }
      }
      throw error
    }
    if (!organizationId) return { ok: false, response: organizationScopeRequiredResponse() }
    return { ok: true, organizationId }
  }

  const activeOrganizationId = resolveActiveOrganizationId(auth)
  if (!organizationIdSchema.safeParse(requested).success) return organizationNotFound()
  if (requested === activeOrganizationId) return { ok: true, organizationId: requested }

  const scope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request,
    selectedId: requested,
    tenantId: auth.tenantId ?? null,
  })
  if (scope.selectionRejected || scope.selectedId !== requested || scope.tenantId !== (auth.tenantId ?? null)) {
    return organizationNotFound()
  }
  return { ok: true, organizationId: requested }
}

async function insufficientRolePermissions(): Promise<ScopeFailure> {
  const { translate } = await resolveTranslations()
  return {
    ok: false,
    response: NextResponse.json({ ok: false, error: translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions') }, { status: 403 }),
  }
}

export async function resolveAdminRoleScope({
  container,
  auth,
  request,
  feature,
  requestedOrganizationId,
}: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
  feature: 'customer_accounts.view' | 'customer_accounts.roles.manage'
  requestedOrganizationId?: string | null
}): Promise<{ ok: true; scope: { tenantId: string; organizationId: string } } | ScopeFailure> {
  const tenantId = auth.tenantId
  if (!tenantId) return insufficientRolePermissions()

  const rbac = container.resolve<RbacService>('rbacService')
  const requested = requestedOrganizationId?.trim() || undefined

  // Keep the existing home-organization grant requirement for explicit role pickers.
  if (requested && !await rbac.userHasAllFeatures(auth.sub, [feature], { tenantId, organizationId: auth.orgId })) {
    return insufficientRolePermissions()
  }
  if (requested && !organizationIdSchema.safeParse(requested).success) return organizationNotFound()

  const scopeInput = { container, auth, request, tenantId }
  let resolved = await resolveOrganizationScopeForRequest({ ...scopeInput, selectedId: requested })
  if (resolved.tenantId !== tenantId || resolved.selectionRejected || (requested && resolved.selectedId !== requested)) {
    return organizationNotFound()
  }
  if (isExplicitlyEmptyOrganizationScope(resolved)) return insufficientRolePermissions()

  if (!resolved.selectedId) {
    const activeOrganizationId = resolveActiveOrganizationId(auth)
    if (!activeOrganizationId) return organizationNotFound()
    resolved = await resolveOrganizationScopeForRequest({ ...scopeInput, selectedId: activeOrganizationId })
    if (resolved.tenantId !== tenantId || resolved.selectionRejected || resolved.selectedId !== activeOrganizationId) {
      return organizationNotFound()
    }
    if (isExplicitlyEmptyOrganizationScope(resolved)) return insufficientRolePermissions()
  }

  const scope = { tenantId, organizationId: resolved.selectedId }
  if ((!requested || scope.organizationId !== auth.orgId) && !await rbac.userHasAllFeatures(auth.sub, [feature], scope)) {
    return insufficientRolePermissions()
  }
  return { ok: true, scope }
}
