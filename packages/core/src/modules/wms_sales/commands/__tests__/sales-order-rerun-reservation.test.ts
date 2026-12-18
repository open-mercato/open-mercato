/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const reserveInventoryForConfirmedOrderMock = jest.fn(async () => undefined)

jest.mock('../../lib/salesOrderInventoryAutomation', () => ({
  ...jest.requireActual<typeof import('../../lib/salesOrderInventoryAutomation')>('../../lib/salesOrderInventoryAutomation'),
  reserveInventoryForConfirmedOrder: (...args: unknown[]) => reserveInventoryForConfirmedOrderMock(...args),
}))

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
    reserveInventoryForConfirmedOrderMock.mockClear()
  })

  it.each([
    { status: 'cancelled', fulfillment_status: null },
    { status: 'confirmed', fulfillment_status: 'cancelled' },
    { status: 'confirmed', fulfillment_status: 'canceled' },
  ])('refuses to reserve stock for a cancelled order (%j) with a 409', async (order) => {
    query.mockResolvedValue({ items: [order] })
    const handler = commandRegistry.get('wms.sales-order.re-run-reservation')
    const run = handler!.execute!(input, ctx as never)
    await expect(run).rejects.toBeInstanceOf(CrudHttpError)
    await expect(run).rejects.toMatchObject({
      status: 409,
      body: { error: 'A cancelled order cannot hold a stock reservation.' },
    })
    expect(reserveInventoryForConfirmedOrderMock).not.toHaveBeenCalled()
    expect(deleteByTags).not.toHaveBeenCalled()
  })

  it('re-runs the reservation for an order that is not cancelled and invalidates the enricher cache (#11526)', async () => {
    query.mockResolvedValue({ items: [{ status: 'confirmed', fulfillment_status: 'partially_fulfilled' }] })
    const handler = commandRegistry.get('wms.sales-order.re-run-reservation')
    await expect(handler!.execute!(input, ctx as never)).resolves.toEqual({ ok: true })
    expect(reserveInventoryForConfirmedOrderMock).toHaveBeenCalledWith(
      { orderId: input.salesOrderId, tenantId: input.tenantId, organizationId: input.organizationId },
      expect.objectContaining({ resolve: expect.any(Function) }),
    )
    expect(deleteByTags).toHaveBeenCalled()
  })
<<<<<<< HEAD
=======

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
    expect(reserveInventoryForConfirmedOrderMock).not.toHaveBeenCalled()
  })
>>>>>>> c9f4f155a7 (fix(wms_sales): reject reservation re-runs for cancelled fulfillment (#12928) (#13062))
})
