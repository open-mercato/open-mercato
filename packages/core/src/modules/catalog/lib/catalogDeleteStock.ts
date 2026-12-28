import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'

type CatalogDeleteStockGuard = (
  em: EntityManager,
  target: 'product' | 'variant',
  scope: { tenantId: string; organizationId: string },
  variantIds: string[],
) => Promise<void>

export async function assertCatalogDeletionStockSafe(
  ctx: CommandRuntimeContext,
  ...args: Parameters<CatalogDeleteStockGuard>
): Promise<void> {
  const guard = tryResolve<CatalogDeleteStockGuard>(ctx.container, 'catalogDeleteStockGuard')
  await guard?.(...args)
}
