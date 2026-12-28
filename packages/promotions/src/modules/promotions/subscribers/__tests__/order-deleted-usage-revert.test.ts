import handle, { metadata } from '../order-deleted-usage-revert'
import {
  ORDER_ID,
  ORG,
  TENANT,
  buildCtx,
  createFakeEm,
  seedCode,
  seedCodeUsage,
  seedPromotionUsage,
} from './orderUsageFakeEm'

jest.mock('../../events', () => ({ emitPromotionsEvent: jest.fn(async () => {}) }))

const payload = { id: ORDER_ID, orderId: ORDER_ID, orderNumber: 'SO-1', tenantId: TENANT, organizationId: ORG }

describe('promotions order-deleted-usage-revert subscriber', () => {
  it('declares a persistent subscription on sales.order.deleted', () => {
    expect(metadata).toEqual({
      event: 'sales.order.deleted',
      persistent: true,
      id: 'promotions:order-deleted-usage-revert',
    })
  })

  it('reverts the promotion usage ledger and the code usage of the deleted order', async () => {
    const { em, tables } = createFakeEm({ orderStatus: null })
    const usage = seedPromotionUsage(tables)
    const code = seedCode(tables)
    const codeUsage = seedCodeUsage(tables, { codeId: code.id })

    await handle(payload, buildCtx(em))

    expect(usage.revertedAt).toBeInstanceOf(Date)
    expect(codeUsage.revertedAt).toBeInstanceOf(Date)
    expect(code.used).toBe(0)
    expect(code.active).toBe(true)
  })

  it('reverts a deleted order whose last status was not cancelled', async () => {
    const { em, tables } = createFakeEm({ orderStatus: null })
    const usage = seedPromotionUsage(tables)

    await handle({ ...payload, status: 'confirmed' }, buildCtx(em))

    expect(usage.revertedAt).toBeInstanceOf(Date)
  })

  it('is idempotent on redelivery: a second deletion reverts nothing further', async () => {
    const { em, tables } = createFakeEm({ orderStatus: null })
    seedPromotionUsage(tables)
    const code = seedCode(tables)
    seedCodeUsage(tables, { codeId: code.id })
    const ctx = buildCtx(em)

    await handle(payload, ctx)
    await handle(payload, ctx)

    expect(code.used).toBe(0)
  })

  it('is a no-op when the deleted order has no usage to revert', async () => {
    const { em } = createFakeEm({ orderStatus: null })

    await expect(handle(payload, buildCtx(em))).resolves.toBeUndefined()
  })

  it('skips a delete redelivered after an undo restored the order', async () => {
    const { em, tables } = createFakeEm({ orderStatus: 'confirmed' })
    const usage = seedPromotionUsage(tables)
    const code = seedCode(tables)
    const codeUsage = seedCodeUsage(tables, { codeId: code.id })

    await handle(payload, buildCtx(em))

    expect(usage.revertedAt).toBeNull()
    expect(codeUsage.revertedAt).toBeNull()
    expect(code.used).toBe(1)
  })

  it('skips a delete redelivered after an undo restored a cancelled order', async () => {
    const { em, tables } = createFakeEm({ orderStatus: 'canceled' })
    const usage = seedPromotionUsage(tables)

    await handle(payload, buildCtx(em))

    expect(usage.revertedAt).toBeNull()
  })
})
