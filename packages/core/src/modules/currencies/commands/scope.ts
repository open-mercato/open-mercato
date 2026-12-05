import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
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

type CurrencyWriteScope = {
  tenantId: string
  organizationId: string
}

const CURRENCY_WRITE_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?, 0))'

function currencyWriteLockKey(scope: CurrencyWriteScope): string {
  return `currencies:base:${scope.tenantId}:${scope.organizationId}`
}

/**
 * Serialize every currency write and every exchange-rate write that can
 * change what counts as "active" against a currency code, inside one
 * tenant and organization. Both the base-currency invariant and the
 * code-rename-vs-active-rates guard are decided on fresh rows this way.
 * The transaction owns the lock, so PostgreSQL releases it on commit/rollback.
 */
export async function lockCurrencyWriteScope(em: EntityManager, scope: CurrencyWriteScope): Promise<void> {
  if (!em.isInTransaction()) {
    throw new Error('[internal] Currency write lock requires an active transaction')
  }
  await em.execute(CURRENCY_WRITE_LOCK_SQL, [currencyWriteLockKey(scope)])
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
