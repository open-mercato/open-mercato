import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildScopedWhere } from '@open-mercato/shared/lib/api/crud'
import {
  ensureOrganizationScope,
  ensureTenantScope,
} from '@open-mercato/shared/lib/commands/scope'

type CurrencyCommandScopedRecord = {
  organizationId: string
  tenantId: string
}

export function buildCurrencyCommandWhere<T extends object>(
  ctx: CommandRuntimeContext,
  base: FilterQuery<T>,
  options?: { deletedOnly?: boolean },
): FilterQuery<T> {
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? undefined
  const where = buildScopedWhere(base as Record<string, unknown>, {
    organizationId,
    organizationIds: ctx.organizationIds ?? undefined,
    tenantId: ctx.auth?.tenantId ?? undefined,
  })
  if (options?.deletedOnly) where.deletedAt = { $ne: null }
  return where as FilterQuery<T>
}

export function ensureCurrencyCommandScope(
  ctx: CommandRuntimeContext,
  record: CurrencyCommandScopedRecord,
): void {
  ensureTenantScope(ctx, record.tenantId)
  ensureOrganizationScope(ctx, record.organizationId)
}

export async function lockCurrencyWriteScope(em: EntityManager, scope: CurrencyCommandScopedRecord) {
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
    `currencies:base:${scope.tenantId}:${scope.organizationId}`,
  ])
}
