import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects, flushCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { CrudEventAction, CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'
import { E } from '#generated/entities.ids.generated'
import type { IdentifierSnapshot } from './companyIdentifierRecords'

export const companyCacheAliases = ['customers.company']
const identifierEvents: CrudEventsConfig<IdentifierSnapshot> = {
  module: 'customers',
  entity: 'company_identifier',
  persistent: true,
  buildPayload: ({ identifiers, entity }) => ({ ...identifiers, companyEntityId: entity.companyEntityId }),
}

export async function emitCompanyIdentifierEffects(
  ctx: CommandRuntimeContext, dataEngine: DataEngine, row: IdentifierSnapshot, action: CrudEventAction, undo = false,
) {
  const emit = undo ? emitCrudUndoSideEffects : emitCrudSideEffects
  const { id, tenantId, organizationId } = row
  await emit({
    dataEngine, syncOrigin: ctx.syncOrigin, actorUserId: ctx.auth?.sub,
    action, entity: row, identifiers: { id, tenantId, organizationId },
    indexer: { entityType: E.customers.customer_company_identifier, cacheAliases: companyCacheAliases },
    events: identifierEvents,
  })
}

export async function afterCompanyCommit(ctx: CommandRuntimeContext, notify: (dataEngine: DataEngine) => Promise<void>) {
  const em = ctx.transactionalEm
  const engine = ctx.container.resolve<DataEngine>('dataEngine')
  if (!em?.isInTransaction()) return notify(engine)
  await deferAfterTransactionCommit(em, async () => {
    if (ctx.transactionLifetime) return notify(engine)
    const scope = engine.createCommandTransactionScope?.(em, ctx.container)
    try {
      await notify(scope?.dataEngine ?? engine)
    } finally {
      if (scope) await scope.complete('committed', ctx.bulkImport)
      else await flushCrudSideEffects(engine, ctx.bulkImport)
    }
  })
}
