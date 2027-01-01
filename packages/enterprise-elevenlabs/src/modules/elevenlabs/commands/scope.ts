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
  resolveCommandOrganizationId,
} from '../lib/authorizedOrgScope'

function resolveAuthorizedCommandTenantId(ctx: CommandRuntimeContext): string | undefined {
  return normalizeScopeId(ctx.organizationScope?.tenantId)
    ?? normalizeScopeId(ctx.auth?.tenantId)
    ?? undefined
}

/**
 * Resolves the single authorized organization id for binding commands without ever falling back to
 * raw `ctx.auth?.orgId` for non-superadmin callers. Returns `null` (fail-closed) when scope is
 * explicitly empty, rejected, all-orgs, or missing a validated organization selection.
 */
export function resolveBindingCommandOrganizationId(ctx: CommandRuntimeContext): string | null {
  const scope = ctx.organizationScope
  if (
    scope?.selectionRejected === true
    || isExplicitlyEmptyOrganizationScope(scope)
    || (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0)
    || isAllOrganizationsCookieSelected(ctx.request)
  ) {
    return null
  }
  const selectedOrgId = resolveCommandOrganizationId(ctx)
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
    const tenantId = resolveAuthorizedCommandTenantId(ctx)
    const actorTenantId = ctx.auth?.actorTenantId === undefined
      ? normalizeScopeId(ctx.auth?.tenantId)
      : normalizeScopeId(ctx.auth?.actorTenantId)
    if (tenantId && actorTenantId && actorTenantId === tenantId) {
      return resolveActiveOrganizationId(ctx.auth)
    }
  }
  return null
}

export function buildBindingCommandWhere<T extends object>(ctx: CommandRuntimeContext, base: FilterQuery<T>): FilterQuery<T> {
  const tenantId = resolveAuthorizedCommandTenantId(ctx)
  const organizationId = resolveBindingCommandOrganizationId(ctx)
  if (!organizationId) {
    return buildScopedWhere(base as Record<string, unknown>, {
      organizationIds: [],
      tenantId,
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
  const authorizedOrgId = resolveBindingCommandOrganizationId(ctx)
  if (!authorizedOrgId || authorizedOrgId !== record.organizationId) {
    throw forbidden()
  }
}

export function integrationScopeOf(record: { tenantId: string; organizationId: string }): IntegrationScope {
  return { tenantId: record.tenantId, organizationId: record.organizationId }
}
