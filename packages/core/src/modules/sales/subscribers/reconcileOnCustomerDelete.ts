import type { EntityManager } from '@mikro-orm/postgresql'
import { SalesOrder, SalesQuote } from '@open-mercato/core/modules/sales/data/entities'
import { z } from 'zod'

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
  ctx: { resolve: <T = unknown>(name: string) => T; eventName?: string },
): Promise<void> {
  const parsed = personDeleted.safeParse(payload)
  if (!parsed.success) return
  const { id, entityId, tenantId, organizationId, deletedAddressIds } = parsed.data
  const customerEntityId = entityId ?? id
  if (!customerEntityId) return

  const em = ctx.resolve<EntityManager>('em')
  const scope = organizationId ? { tenantId, organizationId } : { tenantId }
  for (const document of [SalesOrder, SalesQuote] as const) {
    await em.nativeUpdate<SalesOrder | SalesQuote>(document, { ...scope, customerEntityId }, { customerEntityId: null })
    if (!organizationId) continue
    if (entityId && id && id !== entityId) {
      await em.nativeUpdate<SalesOrder | SalesQuote>(document, { ...scope, customerContactId: id }, { customerContactId: null })
    }
    if (deletedAddressIds?.length) {
      const removed = { $in: deletedAddressIds }
      await em.nativeUpdate<SalesOrder | SalesQuote>(document, { ...scope, billingAddressId: removed }, { billingAddressId: null })
      await em.nativeUpdate<SalesOrder | SalesQuote>(document, { ...scope, shippingAddressId: removed }, { shippingAddressId: null })
    }
  }
}
