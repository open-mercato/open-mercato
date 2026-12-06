import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import type { CrudEntityIdentifiers, CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { E } from '#generated/entities.ids.generated'

export const priceCrudEvents: CrudEventsConfig = {
  module: 'catalog',
  entity: 'price',
  persistent: true,
  buildPayload: ({ identifiers: { id, organizationId, tenantId } }) => ({ id, organizationId, tenantId }),
}

export const priceCrudIndexer: CrudIndexerConfig = {
  entityType: E.catalog.catalog_product_price,
}

export async function emitRelatedPriceChanges(opts: {
  ctx: CommandRuntimeContext
  dataEngine: DataEngine
  prices: CrudEntityIdentifiers[]
  action: 'created' | 'deleted'
  undo?: boolean
  cacheReason?: string
}): Promise<void> {
  const { ctx, dataEngine, prices, action, undo, cacheReason } = opts
  const emit = undo ? emitCrudUndoSideEffects : emitCrudSideEffects
  for (const price of prices) {
    const identifiers = { id: price.id, organizationId: price.organizationId, tenantId: price.tenantId }
    await emit({ dataEngine, action, entity: price, identifiers, events: priceCrudEvents, indexer: priceCrudIndexer })
    if (cacheReason) {
      await invalidateCrudCache(ctx.container, 'catalog.price', identifiers, price.tenantId, cacheReason)
    }
  }
}
