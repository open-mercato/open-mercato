import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildScopedWhere } from '@open-mercato/shared/lib/api/crud'
import {
  ensureOrganizationScope,
  ensureTenantScope,
} from '@open-mercato/shared/lib/commands/scope'
type BaseCurrencyScope = { tenantId: string; organizationId: string }

type CurrencyCommandScopedRecord = {
  organizationId: string
  tenantId: string
}

/**
 * Serialize every currency write and every exchange-rate write that can
 * change what counts as "active" against a currency code, inside one
 * tenant and organization. Shares the exact advisory lock key owned by
 * `lockBaseCurrencyScope` so both the base-currency invariant and the
 * code-rename-vs-active-rates guard are decided on fresh rows.
 * The transaction owns the lock, so PostgreSQL releases it on commit/rollback.
 */
export async function lockCurrencyWriteScope(em: EntityManager, scope: BaseCurrencyScope): Promise<void> {
  if (!em.isInTransaction()) throw new Error('[internal] Currency write lock requires an active transaction')
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`currencies:base:${scope.tenantId}:${scope.organizationId}`])
}

export function buildCurrencyCommandWhere<T extends object>(
  ctx: CommandRuntimeContext,
  base: FilterQuery<T>,
): FilterQuery<T> {
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? undefined
  return buildScopedWhere(base as Record<string, unknown>, {
    organizationId,
    organizationIds: ctx.organizationIds ?? undefined,
    tenantId: ctx.auth?.tenantId ?? undefined,
  }) as FilterQuery<T>
}

export function ensureCurrencyCommandScope(
  ctx: CommandRuntimeContext,
  record: CurrencyCommandScopedRecord,
): void {
  ensureTenantScope(ctx, record.tenantId)
  ensureOrganizationScope(ctx, record.organizationId)
}
