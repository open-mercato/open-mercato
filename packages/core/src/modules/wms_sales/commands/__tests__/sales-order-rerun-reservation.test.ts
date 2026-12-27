/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InventoryBalance, InventoryReservation } from '@open-mercato/core/modules/wms/data/entities'
import { forkWithLockTransaction } from '../../lib/__tests__/support/orderHoldLockEm'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(async () => null),
}))

const execute = jest.fn()
const journal: string[] = []

const input = {
  salesOrderId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
}

const query = jest.fn()
const deleteByTags = jest.fn(async () => 1)

const ctx = {
  container: {
    resolve: jest.fn((name: string) => {
      if (name === 'rbacService') return { userHasAllFeatures: async () => true }
      if (name === 'queryEngine') return { query }
      if (name === 'em') return { fork: () => forkWithLockTransaction(journal) }
      if (name === 'commandBus') return { execute }
      if (name === 'cache') return { deleteByTags }
      return undefined
    }),
  },
  auth: { sub: 'user-1', tenantId: input.tenantId, orgId: input.organizationId },
  organizationScope: null,
  selectedOrganizationId: input.organizationId,
  organizationIds: [input.organizationId],
}

describe('wms.sales-order.re-run-reservation', () => {
  beforeAll(async () => {
    await import('../re-run-reservation')
  })

  beforeEach(() => {
    query.mockReset()
    deleteByTags.mockClear()
    execute.mockReset()
    jest.mocked(findWithDecryption).mockReset().mockResolvedValue([])
    journal.length = 0
  })

  it.each([
    { status: 'cancelled', fulfillment_status: null },
    { status: 'confirmed', fulfillment_status: 'cancelled' },
    { status: 'confirmed', fulfillment_status: 'canceled' },
  ])('refuses to reserve stock for a cancelled order (%j) with a 409', async (order) => {
    query.mockResolvedValue({ items: [{ id: input.salesOrderId, ...order }] })
    const handler = commandRegistry.get('wms.sales-order.re-run-reservation')
    const run = handler!.execute!(input, ctx as never)
    await expect(run).rejects.toBeInstanceOf(CrudHttpError)
    await expect(run).rejects.toMatchObject({
      status: 409,
      body: { error: 'A cancelled order cannot hold a stock reservation.' },
    })
    expect(execute).not.toHaveBeenCalled()
    expect(deleteByTags).not.toHaveBeenCalled()
  })

  it.each([
    { order: null, status: 404 },
    { order: { status: 'fulfilled' }, status: 409 },
    { order: { status: 'confirmed', fulfillment_status: 'fulfilled' }, status: 409 },
  ])('refuses retries for missing or terminal orders (%j)', async ({ order, status }) => {
    query.mockResolvedValue({ items: order ? [{ id: input.salesOrderId, ...order }] : [] })
    const handler = commandRegistry.get('wms.sales-order.re-run-reservation')
<<<<<<< HEAD
    await expect(handler!.execute!(input, ctx as never)).resolves.toEqual({ ok: true })
    expect(reserveInventoryForConfirmedOrderMock).toHaveBeenCalledWith(
      { orderId: input.salesOrderId, tenantId: input.tenantId, organizationId: input.organizationId },
      expect.objectContaining({ resolve: expect.any(Function) }),
=======
    await expect(handler!.execute!(input, ctx as never)).rejects.toMatchObject({ status })
    expect(execute).not.toHaveBeenCalled()
    expect(deleteByTags).not.toHaveBeenCalled()
  })

  it.each([
    { status: null, held: 0, expected: 'unreserved' },
    { status: 'draft', held: 0, expected: 'unreserved' },
    { status: 'on_hold', held: 1, expected: 'partially_reserved' },
  ])('reports existing coverage without creating holds on an unconfirmed order with no lifecycle release (%j)', async ({ status, held, expected }) => {
    query.mockImplementation(async (entity: string) => ({
      items: entity === 'sales:sales_order'
        ? [{ id: input.salesOrderId, status }]
        : [{ kind: 'product', product_variant_id: 'variant', quantity: '2' }],
    }))
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation && held) {
        return [{ catalogVariantId: 'variant', quantity: String(held), status: 'active' }] as never
      }
      if (entity === InventoryBalance) return [{
        catalogVariantId: 'variant', warehouse: { id: 'warehouse' }, quantityOnHand: '2', quantityAllocated: '0', quantityReserved: '0',
      }] as never
      return []
    })
    const handler = commandRegistry.get('wms.sales-order.re-run-reservation')
    await expect(handler!.execute!(input, ctx as never)).resolves.toEqual({ ok: true, status: expected, unitMismatch: false })
    expect(execute).not.toHaveBeenCalled()
    expect(deleteByTags).toHaveBeenCalled()
  })

  it('re-reads eligibility under the lock, reports the resulting coverage and invalidates the cache', async () => {
    query.mockImplementation(async (entity: string) => {
      expect(journal).toEqual(['begin', `lock:wms_sales_order_hold_lifecycle:${input.salesOrderId}`])
      return { items: entity === 'sales:sales_order'
        ? [{ id: input.salesOrderId, status: 'confirmed', fulfillment_status: 'partially_fulfilled' }]
        : [{ kind: 'product', product_variant_id: 'variant', quantity: '2' }] }
    })
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => {
      if (entity === InventoryBalance) return [{
        catalogVariantId: 'variant', warehouse: { id: 'warehouse' }, quantityOnHand: '2', quantityAllocated: '0', quantityReserved: '0',
      }] as never
      if (entity === InventoryReservation && execute.mock.calls.length) {
        return [{ catalogVariantId: 'variant', quantity: '2', status: 'active' }] as never
      }
      return []
    })
    const handler = commandRegistry.get('wms.sales-order.re-run-reservation')
    await expect(handler!.execute!(input, ctx as never)).resolves.toEqual({ ok: true, status: 'fully_reserved', unitMismatch: false })
    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.reserve',
      expect.objectContaining({ input: expect.objectContaining({ sourceId: input.salesOrderId, quantity: 2 }) }),
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
    )
    expect(journal.at(-1)).toBe('commit')
    expect(deleteByTags).toHaveBeenCalled()
  })

  it('requires the reservation feature in the target organization before re-running', async () => {
    const childOrgId = '44444444-4444-4444-8444-444444444444'
    const userHasAllFeatures = jest.fn(async (_user: string, _features: string[], scope: { organizationId: string }) =>
      scope.organizationId === input.organizationId)
    const scopedCtx = {
      ...ctx,
      organizationScope: {
        tenantId: input.tenantId,
        selectedId: input.organizationId,
        allowedIds: [input.organizationId, childOrgId],
        filterIds: [input.organizationId, childOrgId],
      },
      container: {
        resolve: jest.fn((name: string) =>
          name === 'rbacService' ? { userHasAllFeatures } : undefined,
        ),
      },
    }
    const handler = commandRegistry.get('wms.sales-order.re-run-reservation')
    await expect(
      handler!.execute!({ ...input, organizationId: childOrgId }, scopedCtx as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['wms.manage_reservations'], {
      tenantId: input.tenantId,
      organizationId: childOrgId,
    })
    expect(query).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
})
