import type { FilterQuery } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildScopedWhere } from '@open-mercato/shared/lib/api/crud'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'

export function buildBindingCommandWhere<T extends object>(ctx: CommandRuntimeContext, base: FilterQuery<T>): FilterQuery<T> {
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? undefined
  return buildScopedWhere(base as Record<string, unknown>, {
    organizationId,
    organizationIds: ctx.organizationIds ?? undefined,
    tenantId: ctx.auth?.tenantId ?? undefined,
  }) as FilterQuery<T>
}

export function ensureBindingCommandScope(ctx: CommandRuntimeContext, record: { tenantId: string; organizationId: string }): void {
  ensureTenantScope(ctx, record.tenantId)
  ensureOrganizationScope(ctx, record.organizationId)
}

export function integrationScopeOf(record: { tenantId: string; organizationId: string }): IntegrationScope {
  return { tenantId: record.tenantId, organizationId: record.organizationId }
}
