import { z } from 'zod'
import { E } from '#generated/entities.ids.generated'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesOrder, SalesOrderRecurrence } from '../../../../data/entities'
import { SALES_RECURRENCE_FREQUENCIES, type SalesRecurrenceFrequency } from '../../../../lib/recurrence'
import { extractCustomerName } from '../helpers'
import { makeDashboardWidgetRoute } from '../../../../widgets/dashboard/makeDashboardWidgetRoute'

const orderItemSchema = z.object({
  id: z.string().uuid(),
  orderNumber: z.string(),
  status: z.string().nullable(),
  fulfillmentStatus: z.string().nullable(),
  paymentStatus: z.string().nullable(),
  customerName: z.string().nullable(),
  customerEntityId: z.string().uuid().nullable(),
  netAmount: z.string(),
  grossAmount: z.string(),
  currency: z.string().nullable(),
  createdAt: z.string(),
  recurrenceFrequency: z
    .enum(SALES_RECURRENCE_FREQUENCIES)
    .nullable()
    .describe('Billing frequency of a recurring order; null for a one-time order. Amounts are per billing period.'),
})

type OrderItem = z.infer<typeof orderItemSchema>

const { GET, metadata, openApi } = makeDashboardWidgetRoute<SalesOrder, OrderItem>({
  entity: SalesOrder,
  entityId: E.sales.sales_order,
  cacheId: 'sales:new-orders',
  cacheTags: ['widget-data:sales:orders'],
  feature: 'sales.widgets.new-orders',
  documentViewFeature: 'sales.orders.view',
  itemSchema: orderItemSchema,
  errorPrefix: 'sales.widgets.newOrders',
  openApi: {
    summary: 'New orders dashboard widget',
    description: 'Fetches recently created sales orders for the dashboard widget with a configurable date period.',
    getSummary: 'Fetch recently created sales orders',
    itemDescription: 'List of recent orders',
    errorFallback: 'Failed to load orders',
  },
  mapItem: (order) => ({
    id: order.id as string,
    orderNumber: order.orderNumber as string,
    status: (order.status as string) ?? null,
    fulfillmentStatus: (order.fulfillmentStatus as string) ?? null,
    paymentStatus: (order.paymentStatus as string) ?? null,
    customerName: extractCustomerName(order.customerSnapshot) ?? null,
    customerEntityId: (order.customerEntityId as string) ?? null,
    netAmount: (order.grandTotalNetAmount as string) ?? '0',
    grossAmount: (order.grandTotalGrossAmount as string) ?? '0',
    currency: (order.currencyCode as string) ?? null,
    createdAt: order.createdAt ? (order.createdAt as Date).toISOString() : new Date().toISOString(),
    recurrenceFrequency: null,
  }),
  enrichItems: async (items, { em, tenantId, organizationIds }) => {
    const organizationScope = Array.isArray(organizationIds) ? Array.from(new Set(organizationIds)) : null
    const recurrences = await findWithDecryption(
      em,
      SalesOrderRecurrence,
      {
        orderId: { $in: items.map((item) => item.id) },
        tenantId,
        deletedAt: null,
        ...(organizationScope ? { organizationId: { $in: organizationScope } } : {}),
      },
      { fields: ['orderId', 'frequency'] },
      { tenantId, organizationId: organizationScope?.length === 1 ? organizationScope[0] : null },
    )
    const frequencyByOrder = new Map<string, SalesRecurrenceFrequency>(
      recurrences.map((recurrence) => [recurrence.orderId, recurrence.frequency]),
    )
    return items.map((item) => ({ ...item, recurrenceFrequency: frequencyByOrder.get(item.id) ?? null }))
  },
})

export { GET, metadata, openApi }
