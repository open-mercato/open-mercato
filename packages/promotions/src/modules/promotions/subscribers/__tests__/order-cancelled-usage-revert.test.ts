import handle, { metadata } from '../order-cancelled-usage-revert'
import { CodeUsage, PromotionUsage } from '../../data/entities'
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

const timelineSink: { current: string[] | null } = { current: null }

jest.mock('../../events', () => ({
  emitPromotionsEvent: jest.fn(async () => {
    timelineSink.current?.push('emit')
  }),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: jest.fn(async () => {
    timelineSink.current?.push('invalidate')
  }),
}))
const reportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))

const { emitPromotionsEvent } = require('../../events') as { emitPromotionsEvent: jest.Mock }
const { invalidateCrudCache } = require('@open-mercato/shared/lib/crud/cache') as { invalidateCrudCache: jest.Mock }

const payload = { id: ORDER_ID, orderId: ORDER_ID, tenantId: TENANT, organizationId: ORG }

beforeEach(() => {
  timelineSink.current = null
  emitPromotionsEvent.mockClear()
  invalidateCrudCache.mockClear()
  reportError.mockClear()
})

describe('promotions order-cancelled-usage-revert subscriber', () => {
  it('declares a persistent subscription on sales.order.cancelled', () => {
    expect(metadata).toEqual({
      event: 'sales.order.cancelled',
      persistent: true,
      id: 'promotions:order-cancelled-usage-revert',
    })
  })

  it('reverts the promotion usage ledger and the code usage of the cancelled order', async () => {
    const { em, tables } = createFakeEm()
    const promotionUsage = seedPromotionUsage(tables)
    const code = seedCode(tables)
    const codeUsage = seedCodeUsage(tables, { codeId: code.id })

    await handle(payload, buildCtx(em))

    expect(promotionUsage.revertedAt).toBeInstanceOf(Date)
    expect(codeUsage.revertedAt).toBeInstanceOf(Date)
    expect(code.used).toBe(0)
    expect(code.active).toBe(true)
  })

  it('takes the lifecycle advisory lock before reading the order row on the same transaction', async () => {
    const { em, tables, executedSql } = createFakeEm()
    seedPromotionUsage(tables)

    await handle(payload, buildCtx(em))

    expect(executedSql[0]).toBe('select pg_advisory_xact_lock(hashtextextended(?, 0))')
    expect(executedSql[1]).toContain('from sales_orders where id = ? and tenant_id = ? and organization_id = ?')
  })

  it('runs the usage.reverted emit and the code cache invalidation only after the transaction commits', async () => {
    const { em, tables, timeline } = createFakeEm()
    seedPromotionUsage(tables)
    const code = seedCode(tables)
    seedCodeUsage(tables, { codeId: code.id })
    timelineSink.current = timeline

    await handle(payload, buildCtx(em))

    expect(timeline).toEqual(['begin', 'commit', 'emit', 'invalidate'])
  })

  it('is idempotent on redelivery: a second cancellation reverts and emits nothing further', async () => {
    const { em, tables } = createFakeEm()
    seedPromotionUsage(tables)
    const code = seedCode(tables)
    seedCodeUsage(tables, { codeId: code.id })
    const ctx = buildCtx(em)

    await handle(payload, ctx)
    const firstRevertedAt = (tables.get(PromotionUsage) ?? [])[0].revertedAt
    await handle(payload, ctx)

    expect((tables.get(PromotionUsage) ?? [])[0].revertedAt).toBe(firstRevertedAt)
    expect((tables.get(CodeUsage) ?? []).filter((row) => row.revertedAt != null)).toHaveLength(1)
    expect(code.used).toBe(0)
    expect(emitPromotionsEvent).toHaveBeenCalledTimes(1)
  })

  it('is a no-op when the cancelled order has no recorded usage', async () => {
    const { em } = createFakeEm()

    await expect(handle(payload, buildCtx(em))).resolves.toBeUndefined()
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('skips an incomplete payload without opening a transaction', async () => {
    const { em, executedSql } = createFakeEm()

    await expect(handle({ orderId: ORDER_ID }, buildCtx(em))).resolves.toBeUndefined()
    await expect(handle({ tenantId: TENANT, organizationId: ORG }, buildCtx(em))).resolves.toBeUndefined()
    expect(executedSql).toEqual([])
  })

  it('prefers the trusted ctx scope over the payload scope', async () => {
    const { em, tables } = createFakeEm()
    const ownUsage = seedPromotionUsage(tables)
    const foreignUsage = seedPromotionUsage(tables, { tenantId: 'tenant-2', organizationId: 'org-2' })

    await handle(
      { orderId: ORDER_ID, tenantId: 'tenant-2', organizationId: 'org-2' },
      buildCtx(em, { tenantId: TENANT, organizationId: ORG }),
    )

    expect(ownUsage.revertedAt).toBeInstanceOf(Date)
    expect(foreignUsage.revertedAt).toBeNull()
  })

  it('never mixes a trusted ctx tenant with a payload organization', async () => {
    const { em, tables, executedSql } = createFakeEm()
    const usage = seedPromotionUsage(tables)

    await handle(payload, buildCtx(em, { tenantId: TENANT, organizationId: null }))

    expect(usage.revertedAt).toBeNull()
    expect(executedSql).toEqual([])
  })

  it('falls back to the payload scope when the ctx scope is null', async () => {
    const { em, tables } = createFakeEm()
    const usage = seedPromotionUsage(tables)

    await handle(payload, buildCtx(em, { tenantId: null, organizationId: null }))

    expect(usage.revertedAt).toBeInstanceOf(Date)
  })

  it("never reverts another tenant's usage, even on an orderId collision", async () => {
    const { em, tables } = createFakeEm()
    const otherTenantUsage = seedPromotionUsage(tables, { tenantId: 'tenant-2', organizationId: 'org-2' })
    const code = seedCode(tables, { tenantId: 'tenant-2', organizationId: 'org-2' })
    const otherTenantCodeUsage = seedCodeUsage(tables, { codeId: code.id, tenantId: 'tenant-2', organizationId: 'org-2' })

    await handle(payload, buildCtx(em))

    expect(otherTenantUsage.revertedAt).toBeNull()
    expect(otherTenantCodeUsage.revertedAt).toBeNull()
    expect(code.used).toBe(1)
    expect(code.active).toBe(false)
  })

  it("never reverts another organization's usage in the same tenant", async () => {
    const { em, tables } = createFakeEm()
    const otherOrgUsage = seedPromotionUsage(tables, { organizationId: 'org-2' })
    const code = seedCode(tables, { organizationId: 'org-2' })
    const otherOrgCodeUsage = seedCodeUsage(tables, { codeId: code.id, organizationId: 'org-2' })

    await handle(payload, buildCtx(em))

    expect(otherOrgUsage.revertedAt).toBeNull()
    expect(otherOrgCodeUsage.revertedAt).toBeNull()
    expect(code.used).toBe(1)
  })

  it('skips the order of the same id in another organization: the order read is scoped', async () => {
    const { em, tables, salesOrders } = createFakeEm({ orderStatus: null })
    salesOrders.push({ id: ORDER_ID, tenantId: TENANT, organizationId: 'org-2', status: 'canceled' })
    const usage = seedPromotionUsage(tables)

    await handle(payload, buildCtx(em))

    expect(usage.revertedAt).toBeNull()
  })

  it('does not revert usage when a delayed cancellation arrives after the order was revived', async () => {
    const { em, tables } = createFakeEm({ orderStatus: 'confirmed' })
    const usage = seedPromotionUsage(tables)
    const code = seedCode(tables)
    const codeUsage = seedCodeUsage(tables, { codeId: code.id })

    await handle(payload, buildCtx(em))

    expect(usage.revertedAt).toBeNull()
    expect(codeUsage.revertedAt).toBeNull()
    expect(code.used).toBe(1)
  })

  it('does not revert usage for a cancellation once the order no longer exists', async () => {
    const { em, tables } = createFakeEm({ orderStatus: null })
    const usage = seedPromotionUsage(tables)

    await handle(payload, buildCtx(em))

    expect(usage.revertedAt).toBeNull()
  })

  it.each(['cancelled', ' canceled '])('treats the %p status as cancelled', async (status) => {
    const { em, tables } = createFakeEm({ orderStatus: status })
    const usage = seedPromotionUsage(tables)
    const code = seedCode(tables)
    const codeUsage = seedCodeUsage(tables, { codeId: code.id })

    await handle(payload, buildCtx(em))

    expect(usage.revertedAt).toBeInstanceOf(Date)
    expect(codeUsage.revertedAt).toBeInstanceOf(Date)
    expect(code.used).toBe(0)
  })

  it('reports and rethrows a failure, rolls back and runs no post-commit effect', async () => {
    const { em, tables, timeline } = createFakeEm()
    seedPromotionUsage(tables)
    timelineSink.current = timeline
    const failure = new Error('[internal] code service unavailable')
    const ctx = buildCtx(em)
    const resolve = ctx.resolve
    ctx.resolve = <T,>(name: string): T => {
      if (name === 'promotionCodeService') throw failure
      return resolve<T>(name)
    }

    await expect(handle(payload, ctx)).rejects.toBe(failure)

    expect(timeline).toEqual(['begin', 'rollback'])
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ module: 'promotions', code: 'promotions.order_cancelled_usage_revert_failed' }),
    )
  })
})
