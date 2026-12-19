import { reconcileInventoryForUpdatedOrder } from '../../lib/salesOrderInventoryAutomation'
import handleOrderTotals from '../sales-document-totals-calculated'

jest.mock('../../lib/salesOrderInventoryAutomation', () => ({
  reconcileInventoryForUpdatedOrder: jest.fn(),
}))

const scope = { tenantId: 'tenant', organizationId: 'org' }
const payload = { ...scope, documentKind: 'order', documentId: 'order-id' }

beforeEach(() => { jest.clearAllMocks() })

it.each([
  { tenantId: 'another-tenant' },
  { organizationId: 'another-org' },
  { organizationId: null },
  { tenantId: null },
  { organizationId: undefined },
  { tenantId: undefined },
  { databaseTenantInferred: true },
])('ignores totals without matching trusted event scope %j', async (override) => {
  await handleOrderTotals(payload, { resolve: jest.fn(), ...scope, ...override })
  expect(reconcileInventoryForUpdatedOrder).not.toHaveBeenCalled()
})

it('does not trust a payload without an event scope', async () => {
  await handleOrderTotals(payload, { resolve: jest.fn() })
  expect(reconcileInventoryForUpdatedOrder).not.toHaveBeenCalled()
})

it('only reconciles order totals in the verified scope', async () => {
  const context = { ...scope, resolve: jest.fn() }
  await handleOrderTotals({ ...payload, documentKind: 'quote' }, context)
  await handleOrderTotals(payload, context)
  expect(reconcileInventoryForUpdatedOrder).toHaveBeenCalledTimes(1)
  expect(reconcileInventoryForUpdatedOrder).toHaveBeenCalledWith({ ...scope, orderId: payload.documentId }, context)
})
