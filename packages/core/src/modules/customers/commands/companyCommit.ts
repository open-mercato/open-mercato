import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { flushCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { deferAfterTransactionCommit } from '@open-mercato/shared/lib/db/afterCommit'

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
