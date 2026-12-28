/** @jest-environment node */

jest.mock('@open-mercato/core/generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_order: 'sales:sales_order',
      sales_quote: 'sales:sales_quote',
      sales_document_address: 'sales:sales_document_address',
    },
  },
}))

jest.mock('../../commands/returns', () => ({
  recalculateOrderTotalsForDisplay: jest.fn(),
}))

import type { ZodTypeAny } from 'zod'
import { buildDocumentOpenApi } from '../documents/factory'
import { SalesOrder, SalesQuote } from '../../data/entities'
import { E } from '#generated/entities.ids.generated'

const orderBinding = {
  kind: 'order' as const,
  entity: SalesOrder,
  entityId: E.sales.sales_order,
  numberField: 'orderNumber' as const,
  createCommandId: 'sales.orders.create',
  updateCommandId: 'sales.orders.update',
  deleteCommandId: 'sales.orders.delete',
  manageFeature: 'sales.orders.manage',
  viewFeature: 'sales.orders.view',
}

const quoteBinding = {
  kind: 'quote' as const,
  entity: SalesQuote,
  entityId: E.sales.sales_quote,
  numberField: 'quoteNumber' as const,
  createCommandId: 'sales.quotes.create',
  updateCommandId: 'sales.quotes.update',
  deleteCommandId: 'sales.quotes.delete',
  manageFeature: 'sales.quotes.manage',
  viewFeature: 'sales.quotes.view',
}

type MethodDoc = {
  requestBody?: { schema?: ZodTypeAny }
  errors?: Array<{ status: number; schema?: ZodTypeAny }>
}

function method(binding: typeof orderBinding | typeof quoteBinding, name: 'POST' | 'PUT'): MethodDoc {
  const doc = buildDocumentOpenApi(binding) as { methods: Record<string, MethodDoc> }
  return doc.methods[name]
}

describe('order transition fence in the OpenAPI document', () => {
  it('documents the 409 order_status_conflict and 503 order_event_not_enqueued answers on the order update', () => {
    const errors = method(orderBinding, 'PUT').errors ?? []
    const conflict = errors.find((entry) => entry.status === 409)
    const notEnqueued = errors.find((entry) => entry.status === 503)

    expect(conflict?.schema?.safeParse({
      error: 'x',
      code: 'order_status_conflict',
      currentStatus: 'confirmed',
      currentStatusEntryId: '66666666-6666-4666-8666-666666666666',
    }).success).toBe(true)
    expect(notEnqueued?.schema?.safeParse({ error: 'x', code: 'order_event_not_enqueued' }).success).toBe(true)
    expect(errors.some((entry) => entry.status === 400)).toBe(true)
  })

  it('leaves the quote update without the order-only answers', () => {
    const statuses = (method(quoteBinding, 'PUT').errors ?? []).map((entry) => entry.status)

    expect(statuses).not.toContain(409)
    expect(statuses).not.toContain(503)
  })

  it('lists expectedStatusEntryId in the update request and suppressStaffNotification in the order create request', () => {
    const updateBody = method(orderBinding, 'PUT').requestBody?.schema
    const createBody = method(orderBinding, 'POST').requestBody?.schema

    expect(updateBody?.safeParse({
      id: '11111111-1111-4111-8111-111111111111',
      statusEntryId: '66666666-6666-4666-8666-666666666666',
      expectedStatusEntryId: 'not-a-uuid',
    }).success).toBe(false)
    expect(createBody?.safeParse({
      organizationId: '22222222-2222-4222-8222-222222222222',
      tenantId: '33333333-3333-4333-8333-333333333333',
      currencyCode: 'USD',
      suppressStaffNotification: 'yes',
      lines: [{ name: 'Item', currencyCode: 'USD', quantity: 1, unitPriceNet: 1, unitPriceGross: 1 }],
    }).success).toBe(false)
  })
})
