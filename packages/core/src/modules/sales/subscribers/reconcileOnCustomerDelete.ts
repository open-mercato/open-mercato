import { IsolationLevel } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CustomerReferenceReader } from '@open-mercato/core/modules/customers/services/customerReferenceReader'
import { SalesOrder, SalesQuote } from '@open-mercato/core/modules/sales/data/entities'
import type { SubscriberContext } from '@open-mercato/events/types'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { z } from 'zod'

const logger = createLogger('sales')

const personDeleted = z.object({
  id: z.string().min(1).optional(),
  entityId: z.string().min(1).optional(),
  organizationId: z.string().min(1).optional(),
  tenantId: z.string().min(1),
  deletedAddressIds: z.array(z.string().min(1)).optional(),
})

export const metadata = {
  event: 'customers.person.deleted',
  persistent: true,
  id: 'sales:reconcile-on-person-delete',
}

export default async function handle(
  payload: unknown,
  ctx: SubscriberContext,
): Promise<void> {
  const parsed = personDeleted.safeParse(payload)
  if (!parsed.success) return
  const { id, entityId, tenantId, deletedAddressIds } = parsed.data
  const organizationId = parsed.data.organizationId ?? ctx.organizationId
  if ((ctx.tenantId && ctx.tenantId !== tenantId) || (ctx.organizationId && ctx.organizationId !== organizationId)) return
  const customerEntityId = entityId ?? id
  if (!customerEntityId) return

  const em = ctx.resolve<EntityManager>('em')
  try {
    await em.transactional(async (transaction) => {
      if (organizationId) {
        const reader = tryResolve<CustomerReferenceReader>(ctx, 'customerReferenceReader')
        if (!reader) return
        const scope = { tenantId, organizationId }
        const restored = reader.resolveBuyerCustomerIds
          ? (await reader.resolveBuyerCustomerIds(transaction, scope, customerEntityId)).length > 0
          : await reader.resolveCustomerSnapshot(transaction, scope, customerEntityId)
        if (restored) return
      }
      const scope = organizationId ? { tenantId, organizationId } : { tenantId }
      for (const document of [SalesOrder, SalesQuote] as const) {
        await transaction.nativeUpdate<SalesOrder | SalesQuote>(document, { ...scope, customerEntityId }, { customerEntityId: null })
        if (!organizationId) continue
        if (entityId && id && id !== entityId) {
          await transaction.nativeUpdate<SalesOrder | SalesQuote>(document, { ...scope, customerContactId: id }, { customerContactId: null })
        }
        if (deletedAddressIds?.length) {
          const removed = { $in: deletedAddressIds }
          await transaction.nativeUpdate<SalesOrder | SalesQuote>(document, { ...scope, billingAddressId: removed }, { billingAddressId: null })
          await transaction.nativeUpdate<SalesOrder | SalesQuote>(document, { ...scope, shippingAddressId: removed }, { shippingAddressId: null })
        }
      }
    }, { clear: true, isolationLevel: IsolationLevel.REPEATABLE_READ })
  } catch (err) {
    logger.error('sales.reconcile-on-person-delete Failed to null customerEntityId on sales documents', {
      err,
      entityId: customerEntityId,
      tenantId,
    })
    throw err
  }
}
