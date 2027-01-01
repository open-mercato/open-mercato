import type { FilterQuery } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildScopedWhere } from '@open-mercato/shared/lib/api/crud'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import {
  hasSelectedOrganizationCookie,
  isAllOrganizationsCookieSelected,
  isOrganizationAllowedByScope,
  isUnrestrictedAllOrganizationsScope,
  normalizeScopeId,
} from '../lib/authorizedOrgScope'

export function resolveAuthorizedCommandTenantId(ctx: CommandRuntimeContext): string | undefined {
  const authTenantId = normalizeScopeId(ctx.auth?.tenantId)
  const scopeTenantId = normalizeScopeId(ctx.organizationScope?.tenantId)
  if (ctx.auth && !isSuperAdminAuth(ctx.auth)) {
    if (!authTenantId) return undefined
    if (scopeTenantId && scopeTenantId !== authTenantId) return undefined
    return authTenantId
  }
  return scopeTenantId ?? authTenantId ?? undefined
}

/**
 * Resolves the single authorized organization id for binding commands without ever falling back to
 * raw `ctx.auth?.orgId` for non-superadmin callers. Returns `null` (fail-closed) when tenant or
 * organization scope is missing, mismatched, explicitly empty, rejected, or all-orgs.
 */
export function resolveBindingCommandOrganizationId(ctx: CommandRuntimeContext): string | null {
  const tenantId = resolveAuthorizedCommandTenantId(ctx)
  if (!tenantId) return null

  const scope = ctx.organizationScope
  if (
    scope?.selectionRejected === true
    || isExplicitlyEmptyOrganizationScope(scope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
    || isAllOrganizationsCookieSelected(ctx.request)
  ) {
    return null
  }
  const ctxSelectedId = normalizeScopeId(ctx.selectedOrganizationId)
  const scopeSelectedId = normalizeScopeId(scope?.selectedId)
  if (ctxSelectedId && scopeSelectedId && ctxSelectedId !== scopeSelectedId) {
    return null
  }
  const selectedOrgId = ctxSelectedId ?? scopeSelectedId
  if (selectedOrgId) {
    if (scope && !isOrganizationAllowedByScope(scope, selectedOrgId)) {
      return null
    }
    if (Array.isArray(ctx.organizationIds) && !ctx.organizationIds.includes(selectedOrgId)) {
      return null
    }
    return selectedOrgId
  }
  if (
    isSuperAdminAuth(ctx.auth)
    && isUnrestrictedAllOrganizationsScope(scope)
    && !hasSelectedOrganizationCookie(ctx.request)
  ) {
    const actorTenantId = ctx.auth?.actorTenantId === undefined
      ? normalizeScopeId(ctx.auth?.tenantId)
      : normalizeScopeId(ctx.auth?.actorTenantId)
    if (actorTenantId && actorTenantId === tenantId) {
      return resolveActiveOrganizationId(ctx.auth)
    }
  }
  return null
}

export function buildBindingCommandWhere<T extends object>(ctx: CommandRuntimeContext, base: FilterQuery<T>): FilterQuery<T> {
  const tenantId = resolveAuthorizedCommandTenantId(ctx)
  const organizationId = resolveBindingCommandOrganizationId(ctx)
  if (!tenantId || !organizationId) {
    return buildScopedWhere(base as Record<string, unknown>, {
      organizationIds: [],
      ...(tenantId ? { tenantId } : {}),
    }) as FilterQuery<T>
  }
  return buildScopedWhere(base as Record<string, unknown>, {
    organizationId,
    organizationIds: [organizationId],
    tenantId,
  }) as FilterQuery<T>
}

export function ensureBindingCommandScope(ctx: CommandRuntimeContext, record: { tenantId: string; organizationId: string }): void {
  ensureTenantScope(ctx, record.tenantId)
  ensureOrganizationScope(ctx, record.organizationId)
  const authorizedTenantId = resolveAuthorizedCommandTenantId(ctx)
  const authorizedOrgId = resolveBindingCommandOrganizationId(ctx)
  if (!authorizedTenantId || authorizedTenantId !== record.tenantId || !authorizedOrgId || authorizedOrgId !== record.organizationId) {
    throw forbidden()
  }
}

export function integrationScopeOf(record: { tenantId: string; organizationId: string }): IntegrationScope {
  return { tenantId: record.tenantId, organizationId: record.organizationId }
}
