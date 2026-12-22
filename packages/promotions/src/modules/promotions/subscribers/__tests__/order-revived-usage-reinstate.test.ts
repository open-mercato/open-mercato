import handle, { metadata } from '../order-revived-usage-reinstate'
import { ORDER_ID, ORG, TENANT, buildCtx, createFakeEm, seedCode, seedCodeUsage, seedPromotionUsage } from './orderUsageFakeEm'

jest.mock('../../events', () => ({ emitPromotionsEvent: jest.fn(async () => {}) }))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: jest.fn(async () => {}),
}))
jest.mock('../../lib/usageAccountingNotifications', () => ({
  createUsageReinstateBlockedNotification: jest.fn(async () => {}),
}))

const REVERTED_AT = new Date('2026-12-01T00:00:00.000Z')

describe('promotions order-revived-usage-reinstate subscriber', () => {
  it('declares a persistent subscription on sales.order.revived', () => {
    expect(metadata).toEqual({
      event: 'sales.order.revived',
      persistent: true,
      id: 'promotions:order-revived-usage-reinstate',
    })
  })

  it.each(['on_hold', 'in_fulfillment', 'draft'])('reinstates usage when the order is revived to %s', async (status) => {
    const { em, tables } = createFakeEm({ orderStatus: status })
    const promotionUsage = seedPromotionUsage(tables, { revertedAt: REVERTED_AT })
    const code = seedCode(tables, { used: 0, active: true })
    const codeUsage = seedCodeUsage(tables, { codeId: code.id, revertedAt: REVERTED_AT })

    await handle(
      { id: ORDER_ID, orderId: ORDER_ID, tenantId: TENANT, organizationId: ORG, previousStatus: 'canceled', status },
      buildCtx(em),
    )

    expect(promotionUsage.revertedAt).toBeNull()
    expect(codeUsage.revertedAt).toBeNull()
    expect(code.used).toBe(1)
  })

  it('skips a revival event delivered after the order was cancelled again', async () => {
    const { em, tables } = createFakeEm({ orderStatus: 'canceled' })
    const promotionUsage = seedPromotionUsage(tables, { revertedAt: REVERTED_AT })

    await handle({ orderId: ORDER_ID, tenantId: TENANT, organizationId: ORG, status: 'on_hold' }, buildCtx(em))

    expect(promotionUsage.revertedAt).toBe(REVERTED_AT)
  })
})
