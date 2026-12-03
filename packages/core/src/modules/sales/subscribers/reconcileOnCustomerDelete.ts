import type { EntityManager } from '@mikro-orm/postgresql'
import { SalesOrder, SalesQuote } from '@open-mercato/core/modules/sales/data/entities'
import { eraseQuoteViewsForCustomer } from '@open-mercato/core/modules/sales/lib/quoteViewErasure'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('sales')

export const metadata = {
  event: 'customers.person.deleted',
  persistent: true,
  id: 'sales:reconcile-on-person-delete',
}

export default async function handle(
  payload: unknown,
  ctx: { resolve: <T = unknown>(name: string) => T; eventName?: string },
): Promise<void> {
  const data = payload as Record<string, unknown>
  const explicitEntityId = data?.entityId as string | undefined
  const entityId = explicitEntityId ?? (data?.id as string | undefined)
  const tenantId = data?.tenantId as string | undefined
  if (!entityId || !tenantId) return
  const profileId = explicitEntityId && typeof data?.id === 'string' && data.id !== explicitEntityId ? data.id : null

  const em = ctx.resolve<EntityManager>('em')

  try {
    await em.transactional(async (tx) => {
      await eraseQuoteViewsForCustomer(tx, { tenantId, customerEntityId: entityId, personProfileId: profileId })
      await Promise.all([
        tx.nativeUpdate(
          SalesOrder,
          { customerEntityId: entityId, tenantId },
          { customerEntityId: null },
        ),
        tx.nativeUpdate(
          SalesQuote,
          { customerEntityId: entityId, tenantId },
          { customerEntityId: null },
        ),
      ])
    })
  } catch (err) {
    logger.error('sales.reconcile-on-person-delete Failed to erase quote views and null customerEntityId on sales documents', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'sales', code: 'sales.reconcile_person_delete_failed' })
    throw err
  }
}
