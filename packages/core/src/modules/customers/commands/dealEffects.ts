import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { CrudEventAction, CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { E } from '#generated/entities.ids.generated'
import type { CustomerDeal, CustomerDealLineItem } from '../data/entities'

export const dealCacheAliases = ['customers.deal']

export const dealCrudIndexer: CrudIndexerConfig<CustomerDeal> = {
  entityType: E.customers.customer_deal,
}

export const dealCrudEvents: CrudEventsConfig = {
  module: 'customers',
  entity: 'deal',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export async function emitDealLineEffects(
  emit: typeof emitCrudSideEffects | typeof emitCrudUndoSideEffects,
  ctx: CommandRuntimeContext,
  dataEngine: DataEngine,
  { deal, line, action }: { deal: CustomerDeal; line: CustomerDealLineItem; action: CrudEventAction },
): Promise<void> {
  const options = { dataEngine, syncOrigin: ctx.syncOrigin, actorUserId: ctx.auth?.sub }
  const scope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  const versions = { updatedAt: line.updatedAt.toISOString(), dealUpdatedAt: deal.updatedAt.toISOString() }
  await emit({
    ...options, action, entity: line, identifiers: { ...scope, id: line.id },
    indexer: { entityType: E.customers.customer_deal_line_item, cacheAliases: dealCacheAliases },
    events: {
      module: 'customers', entity: 'deal_line_item', persistent: true,
      buildPayload: ({ identifiers }) => ({ ...identifiers, dealId: deal.id, ...versions }),
    },
  })
  await emit({
    ...options, action: 'updated', entity: deal, identifiers: { ...scope, id: deal.id },
    indexer: dealCrudIndexer, events: dealCrudEvents,
  })
}
