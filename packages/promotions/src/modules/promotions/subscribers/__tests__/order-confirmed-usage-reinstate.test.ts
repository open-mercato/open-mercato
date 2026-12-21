import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import handle, { handleOrderUsageReinstate, metadata } from '../order-confirmed-usage-reinstate'
import { CodeUsage, PromotionUsage } from '../../data/entities'
import {
  ORDER_ID,
  ORG,
  TENANT,
  buildCtx,
  createFakeEm,
  seedCode,
  seedCodeUsage,
  seedPromotion,
  seedPromotionUsage,
  type FakeEmHarness,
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
jest.mock('../../lib/usageAccountingNotifications', () => ({
  createUsageReinstateBlockedNotification: jest.fn(async () => {}),
}))

const { emitPromotionsEvent } = require('../../events') as { emitPromotionsEvent: jest.Mock }
const { createUsageReinstateBlockedNotification: notify } = require('../../lib/usageAccountingNotifications') as {
  createUsageReinstateBlockedNotification: jest.Mock
}

const REVERTED_AT = new Date('2026-12-01T00:00:00.000Z')
const payload = { id: ORDER_ID, orderId: ORDER_ID, tenantId: TENANT, organizationId: ORG, previousStatus: 'canceled', status: 'confirmed' }

type CommandOptions = {
  input: { id: string; statusEntryId: string }
  ctx: Record<string, unknown> & { beforeTransactionalWrite?: (em: unknown, input?: unknown) => Promise<void> }
  metadata: Record<string, unknown>
}

function salesOrdersUpdate(
  harness: FakeEmHarness,
  behaviour: { beforeCommand?: () => void; error?: unknown } = {},
) {
  const calls: Array<{ commandId: string; options: CommandOptions }> = []
  const commandBus = {
    execute: jest.fn(async (commandId: string, options: CommandOptions) => {
      calls.push({ commandId, options })
      behaviour.beforeCommand?.()
      await harness.em.transactional(async (tx) => {
        await options.ctx.beforeTransactionalWrite?.(tx, options.input)
        if (behaviour.error) throw behaviour.error
        const order = harness.salesOrders.find((row) => row.id === options.input.id)
        if (order) order.status = 'canceled'
      })
      return { result: { orderId: options.input.id } }
    }),
  }
  return { commandBus, calls }
}

function seedRevertedUsage(harness: FakeEmHarness, codeOverrides: Record<string, unknown> = {}) {
  const promotionUsage = seedPromotionUsage(harness.tables, { revertedAt: REVERTED_AT })
  const code = seedCode(harness.tables, { used: 0, active: true, ...codeOverrides })
  const codeUsage = seedCodeUsage(harness.tables, { codeId: code.id, revertedAt: REVERTED_AT })
  return { promotionUsage, code, codeUsage }
}

function seedClaimedCode(harness: FakeEmHarness) {
  const reverted = seedRevertedUsage(harness, { used: 1, active: false })
  seedCodeUsage(harness.tables, { codeId: reverted.code.id, orderId: 'order-2', revertedAt: null })
  return reverted
}

function orderStatus(harness: FakeEmHarness): string | null {
  return harness.salesOrders.find((row) => row.id === ORDER_ID)?.status ?? null
}

beforeEach(() => {
  timelineSink.current = null
  emitPromotionsEvent.mockClear()
  reportError.mockClear()
  notify.mockReset()
  notify.mockResolvedValue(undefined)
})

describe('promotions order-confirmed-usage-reinstate subscriber', () => {
  it('declares a persistent subscription on sales.order.confirmed', () => {
    expect(metadata).toEqual({
      event: 'sales.order.confirmed',
      persistent: true,
      id: 'promotions:order-confirmed-usage-reinstate',
    })
  })

  it('reinstates the promotion usage ledger and the code usage of the revived order', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    const { promotionUsage, code, codeUsage } = seedRevertedUsage(harness)

    await handle(payload, buildCtx(harness.em))

    expect(promotionUsage.revertedAt).toBeNull()
    expect(codeUsage.revertedAt).toBeNull()
    expect(code.used).toBe(1)
    expect(code.active).toBe(false)
    expect(notify).not.toHaveBeenCalled()
  })

  it.each([
    ['an intermediate previous status', { ...payload, previousStatus: 'on_hold' }],
    ['no previous status (the undo of a delete)', { ...payload, previousStatus: null }],
  ])('acts on the order state, not the event: reinstates with %s', async (_label, event) => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    const { promotionUsage } = seedRevertedUsage(harness)

    await handle(event, buildCtx(harness.em))

    expect(promotionUsage.revertedAt).toBeNull()
  })

  it('returns before taking the advisory lock when the order has no usage row at all', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    seedPromotionUsage(harness.tables, { orderId: 'order-2', revertedAt: REVERTED_AT })

    await handle(payload, buildCtx(harness.em))

    expect(harness.executedSql).toEqual([])
    expect(harness.timeline).toEqual([])
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('still takes the lock when the usage is live: a revert in flight has not committed reverted_at yet', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    const usage = seedPromotionUsage(harness.tables, { revertedAt: null })

    await handle(payload, buildCtx(harness.em))

    expect(harness.executedSql[0]).toBe('select pg_advisory_xact_lock(hashtextextended(?, 0))')
    expect(usage.revertedAt).toBeNull()
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('takes the lifecycle advisory lock before reading the order row on the same transaction', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    seedRevertedUsage(harness)

    await handle(payload, buildCtx(harness.em))

    expect(harness.executedSql[0]).toBe('select pg_advisory_xact_lock(hashtextextended(?, 0))')
    expect(harness.executedSql[1]).toContain('from sales_orders where id = ? and tenant_id = ? and organization_id = ?')
  })

  it('runs the usage.registered emit and the code cache invalidation only after the transaction commits', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    seedRevertedUsage(harness)
    timelineSink.current = harness.timeline

    await handle(payload, buildCtx(harness.em))

    expect(harness.timeline).toEqual(['begin', 'commit', 'emit', 'invalidate'])
  })

  it('is idempotent on redelivery: a second confirmation reinstates and emits nothing further', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    const { code } = seedRevertedUsage(harness)
    const ctx = buildCtx(harness.em)

    await handle(payload, ctx)
    await handle(payload, ctx)

    expect(code.used).toBe(1)
    expect(emitPromotionsEvent).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['cancelled again', 'canceled'],
    ['cancelled again (other spelling)', ' cancelled '],
    ['deleted', null],
  ])('does not reinstate when a delayed confirmation arrives after the order was %s', async (_label, status) => {
    const harness = createFakeEm({ orderStatus: status })
    const { promotionUsage, code, codeUsage } = seedRevertedUsage(harness)

    await handle(payload, buildCtx(harness.em))

    expect(promotionUsage.revertedAt).toBe(REVERTED_AT)
    expect(codeUsage.revertedAt).toBe(REVERTED_AT)
    expect(code.used).toBe(0)
  })

  it('skips an incomplete payload without opening a transaction', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    seedRevertedUsage(harness)

    await handle({ orderId: ORDER_ID }, buildCtx(harness.em))

    expect(harness.executedSql).toEqual([])
  })

  it('prefers the trusted ctx scope over the payload scope', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    const own = seedPromotionUsage(harness.tables, { revertedAt: REVERTED_AT })
    const foreign = seedPromotionUsage(harness.tables, { tenantId: 'tenant-2', organizationId: 'org-2', revertedAt: REVERTED_AT })

    await handle(
      { orderId: ORDER_ID, tenantId: 'tenant-2', organizationId: 'org-2' },
      buildCtx(harness.em, { tenantId: TENANT, organizationId: ORG }),
    )

    expect(own.revertedAt).toBeNull()
    expect(foreign.revertedAt).toBe(REVERTED_AT)
  })

  it('never mixes a trusted ctx tenant with a payload organization', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    const usage = seedPromotionUsage(harness.tables, { revertedAt: REVERTED_AT })

    await handle(payload, buildCtx(harness.em, { tenantId: TENANT, organizationId: null }))

    expect(usage.revertedAt).toBe(REVERTED_AT)
    expect(harness.executedSql).toEqual([])
  })

  it("never reinstates another tenant's or organization's usage on the same order id", async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    harness.salesOrders.push({ id: ORDER_ID, tenantId: 'tenant-2', organizationId: 'org-2', status: 'confirmed' })
    harness.salesOrders.push({ id: ORDER_ID, tenantId: TENANT, organizationId: 'org-2', status: 'confirmed' })
    const otherTenant = seedPromotionUsage(harness.tables, { tenantId: 'tenant-2', organizationId: 'org-2', revertedAt: REVERTED_AT })
    const otherOrganization = seedPromotionUsage(harness.tables, { organizationId: 'org-2', revertedAt: REVERTED_AT })
    const own = seedPromotionUsage(harness.tables, { revertedAt: REVERTED_AT })

    await handle(payload, buildCtx(harness.em))

    expect(own.revertedAt).toBeNull()
    expect(otherTenant.revertedAt).toBe(REVERTED_AT)
    expect(otherOrganization.revertedAt).toBe(REVERTED_AT)
  })

  it('skips the order of the same id that is live only in another organization: the order read is scoped', async () => {
    const harness = createFakeEm({ orderStatus: 'canceled' })
    harness.salesOrders.push({ id: ORDER_ID, tenantId: TENANT, organizationId: 'org-2', status: 'confirmed' })
    const usage = seedPromotionUsage(harness.tables, { revertedAt: REVERTED_AT })

    await handle(payload, buildCtx(harness.em))

    expect(usage.revertedAt).toBe(REVERTED_AT)
  })

  it('reports and rethrows a reinstate failure and runs no post-commit effect', async () => {
    const harness = createFakeEm({ orderStatus: 'confirmed' })
    seedRevertedUsage(harness)
    timelineSink.current = harness.timeline
    const failure = new Error('[internal] code service unavailable')
    const ctx = buildCtx(harness.em, {}, {})
    const resolve = ctx.resolve
    ctx.resolve = <T,>(name: string): T => {
      if (name === 'promotionCodeService') throw failure
      return resolve<T>(name)
    }

    await expect(handle(payload, ctx)).rejects.toBe(failure)

    expect(harness.timeline).toEqual(['begin', 'rollback'])
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ module: 'promotions', code: 'promotions.order_usage_reinstate_failed' }),
    )
  })

    it('routes code exhaustion to the scoped usage even when the order payload names another tenant', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus } = salesOrdersUpdate(harness)

      await handle(
        { ...payload, tenantId: 'tenant-2', organizationId: 'org-2' },
        buildCtx(harness.em, { tenantId: TENANT, organizationId: ORG }, { commandBus }),
      )

      expect(emitPromotionsEvent).toHaveBeenCalledWith(
        'promotions.code.exhausted',
        expect.objectContaining({ orderId: ORDER_ID }),
        { persistent: true, tenantId: TENANT, organizationId: ORG },
      )
    })

  describe('refusal policy', () => {
    it('cancels the order again as a system actor when a code use cannot be reinstated, then notifies "cancelled"', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      const { promotionUsage, codeUsage, code } = seedClaimedCode(harness)
      const { commandBus, calls } = salesOrdersUpdate(harness)

      await handle(payload, buildCtx(harness.em, {}, { commandBus }))

      expect(calls).toHaveLength(1)
      const [{ commandId, options }] = calls
      expect(commandId).toBe('sales.orders.update')
      expect(options.input).toEqual({ id: ORDER_ID, statusEntryId: 'status-canceled' })
      expect(options.ctx).toEqual(
        expect.objectContaining({
          auth: null,
          systemActor: true,
          tenantId: TENANT,
          selectedOrganizationId: ORG,
          organizationIds: [ORG],
          beforeTransactionalWrite: expect.any(Function),
        }),
      )
      expect(options.metadata).toEqual({
        tenantId: TENANT,
        organizationId: ORG,
        actorUserId: null,
        context: { systemActor: 'system:trusted-context', reason: `promotions:order-confirmed-usage-reinstate:refuse:${ORDER_ID}` },
      })
      expect(orderStatus(harness)).toBe('canceled')
      expect(promotionUsage.revertedAt).toBeNull()
      expect(codeUsage.revertedAt).toBe(REVERTED_AT)
      expect(code.used).toBe(1)
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith(expect.anything(), {
        tenantId: TENANT,
        organizationId: ORG,
        orderId: ORDER_ID,
        outcome: 'cancelled',
      })
      expect(emitPromotionsEvent).toHaveBeenCalledWith(
        'promotions.code.exhausted',
        expect.objectContaining({ orderId: ORDER_ID, reason: 'code_cap_exceeded', codeName: 'Test code' }),
        { persistent: true, tenantId: TENANT, organizationId: ORG },
      )
    })

    it('cancels the order again when the promotion budget refuses the reinstatement', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      const promotion = seedPromotion(harness.tables, { maxBudget: '15.00', budgetCurrency: 'USD' })
      seedPromotionUsage(harness.tables, { promotionId: promotion.id, orderId: 'order-2', revertedAt: null })
      const usage = seedPromotionUsage(harness.tables, { promotionId: promotion.id, revertedAt: REVERTED_AT })
      const { commandBus, calls } = salesOrdersUpdate(harness)

      await handle(payload, buildCtx(harness.em, {}, { commandBus }))

      expect(calls).toHaveLength(1)
      expect(usage.revertedAt).toBe(REVERTED_AT)
      expect(orderStatus(harness)).toBe('canceled')
      expect(notify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: 'cancelled' }))
      expect(emitPromotionsEvent).toHaveBeenCalledWith(
        'promotions.promotion.budget_exhausted',
        expect.objectContaining({ promotionId: promotion.id, orderId: ORDER_ID, origin: 'reinstate' }),
        { persistent: true, tenantId: TENANT, organizationId: ORG },
      )
    })

    it('reads the canceled status entry of the order scope only', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus } = salesOrdersUpdate(harness)

      await handle(payload, buildCtx(harness.em, {}, { commandBus }))

      expect(harness.statusEntryLookups).toEqual([
        expect.arrayContaining([
          ['dictionaries.tenant_id', '=', TENANT],
          ['dictionaries.organization_id', '=', ORG],
          ['dictionaries.key', '=', 'sales.order_status'],
          ['dictionary_entries.tenant_id', '=', TENANT],
          ['dictionary_entries.organization_id', '=', ORG],
          ['dictionary_entries.normalized_value', 'in', ['canceled', 'cancelled']],
        ]),
      ])
    })

    it('passes the real subscriber container to sales.orders.update', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus, calls } = salesOrdersUpdate(harness)
      const ctx = buildCtx(harness.em, {}, { commandBus })
      const container = { resolve: ctx.resolve, register: jest.fn() }

      await handle(payload, { ...ctx, container })

      expect(calls[0].options.ctx.container).toBe(container)
    })

    it('builds a registrable scoped container when the context carries only resolve', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus, calls } = salesOrdersUpdate(harness)

      await handle(payload, buildCtx(harness.em, {}, { commandBus }))

      const container = calls[0].options.ctx.container as { resolve: (name: string) => unknown; register: (values: Record<string, unknown>) => void }
      expect(typeof container.register).toBe('function')
      container.register({ marker: 'scoped' })
      expect(container.resolve('marker')).toBe('scoped')
      expect(container.resolve('commandBus')).toBe(commandBus)
    })

    it('fences the cancel: the lifecycle lock is taken inside the sales transaction before any read', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus } = salesOrdersUpdate(harness, {
        beforeCommand: () => {
          harness.executedSql.length = 0
        },
      })

      await handle(payload, buildCtx(harness.em, {}, { commandBus }))

      expect(harness.executedSql[0]).toBe('select pg_advisory_xact_lock(hashtextextended(?, 0))')
      expect(harness.executedSql[1]).toContain('from sales_orders')
    })

    it.each([
      ['assertOrderCanBeCancelled', new CrudHttpError(409, { error: 'This order has payments that were not refunded.' })],
      ['the recurring-order guard', new CrudHttpError(409, { error: 'recurring_order_use_cancel', code: 'recurring_order_use_cancel' })],
    ])('treats a 409 from %s as sales refusing: reports, notifies "not cancelled", does not rethrow', async (_label, error) => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus } = salesOrdersUpdate(harness, { error })

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).resolves.toBeUndefined()

      expect(orderStatus(harness)).toBe('confirmed')
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: 'not_cancelled' }))
      expect(reportError).toHaveBeenCalledWith(
        error,
        expect.objectContaining({ module: 'promotions', code: 'promotions.order_usage_refusal_failed' }),
      )
    })

    it('rethrows the notification failure after a 409, so a redelivery can still notify', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus } = salesOrdersUpdate(harness, { error: new CrudHttpError(409, { error: 'held payments' }) })
      const notificationFailure = new Error('[internal] notifications unavailable')
      notify.mockRejectedValueOnce(notificationFailure)

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).rejects.toBe(notificationFailure)

      expect(reportError).toHaveBeenCalledWith(
        notificationFailure,
        expect.objectContaining({ code: 'promotions.order_usage_reinstate_notification_failed' }),
      )
    })

    it('reports, notifies "not cancelled" and rethrows any other cancel failure', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const failure = new Error('[internal] connection reset')
      const { commandBus } = salesOrdersUpdate(harness, { error: failure })

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).rejects.toBe(failure)

      expect(notify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: 'not_cancelled' }))
      expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({ code: 'promotions.order_usage_refusal_failed' }))
    })

    it('reports, notifies "not cancelled" and throws when the tenant has no canceled status entry', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed', cancelledStatusEntryId: null })
      seedClaimedCode(harness)
      const { commandBus, calls } = salesOrdersUpdate(harness)

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).rejects.toThrow('no canceled entry')

      expect(calls).toHaveLength(0)
      expect(orderStatus(harness)).toBe('confirmed')
      expect(notify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: 'not_cancelled' }))
      expect(reportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'promotions.order_usage_refusal_failed' }))
    })

    it('reports a notification failure after the cancel committed without rethrowing it', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus } = salesOrdersUpdate(harness)
      const notificationFailure = new Error('[internal] notifications unavailable')
      notify.mockRejectedValueOnce(notificationFailure)

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).resolves.toBeUndefined()

      expect(orderStatus(harness)).toBe('canceled')
      expect(reportError).toHaveBeenCalledWith(
        notificationFailure,
        expect.objectContaining({ code: 'promotions.order_usage_reinstate_notification_failed' }),
      )
    })

    it('acknowledges a refusal superseded by a concurrent reinstate: no cancel, no notification', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      const { codeUsage } = seedClaimedCode(harness)
      const { commandBus } = salesOrdersUpdate(harness, {
        beforeCommand: () => {
          for (const row of harness.tables.get(CodeUsage) ?? []) if (row.orderId === 'order-2') row.revertedAt = new Date()
          codeUsage.revertedAt = null
        },
      })

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).resolves.toBeUndefined()

      expect(orderStatus(harness)).toBe('confirmed')
      expect(notify).not.toHaveBeenCalled()
      expect(reportError).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'promotions.order_usage_refusal_failed' }))
    })

    it('still cancels and notifies "cancelled" when the order moved to another live status before the cancel', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      const { codeUsage } = seedClaimedCode(harness)
      const { commandBus, calls } = salesOrdersUpdate(harness, {
        beforeCommand: () => {
          harness.salesOrders[0].status = 'on_hold'
        },
      })

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).resolves.toBeUndefined()

      expect(calls).toHaveLength(1)
      expect(orderStatus(harness)).toBe('canceled')
      expect(codeUsage.revertedAt).toBe(REVERTED_AT)
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: 'cancelled' }))
      expect(reportError).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'promotions.order_usage_refusal_failed' }))
    })

    it.each(['cancelled', 'canceled'])(
      'acknowledges a refusal for an order cancelled (%s) before the cancel: no second cancel, no notification',
      async (cancelledStatus) => {
        const harness = createFakeEm({ orderStatus: 'confirmed' })
        seedClaimedCode(harness)
        const { commandBus } = salesOrdersUpdate(harness, {
          beforeCommand: () => {
            harness.salesOrders[0].status = cancelledStatus
          },
        })
        const transactions = jest.spyOn(harness.em, 'transactional')

        await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).resolves.toBeUndefined()

        expect(orderStatus(harness)).toBe(cancelledStatus)
        expect(harness.timeline.slice(-2)).toEqual(['begin', 'rollback'])
        expect(transactions).toHaveBeenCalledTimes(2)
        expect(notify).not.toHaveBeenCalled()
        expect(reportError).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'promotions.order_usage_refusal_failed' }))
      },
    )

    it('notifies "not cancelled" and acknowledges when sales refuses the cancel after a move to another live status', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const refusal = new CrudHttpError(409, { error: 'This order has payments that were not refunded.' })
      const { commandBus } = salesOrdersUpdate(harness, {
        beforeCommand: () => {
          harness.salesOrders[0].status = 'on_hold'
        },
        error: refusal,
      })

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).resolves.toBeUndefined()

      expect(orderStatus(harness)).toBe('on_hold')
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: 'not_cancelled' }))
      expect(reportError).toHaveBeenCalledWith(refusal, expect.objectContaining({ code: 'promotions.order_usage_refusal_failed' }))
    })

    it('a transient cancel failure notifies "not cancelled" and rethrows; the redelivery cancels and notifies "cancelled"', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus } = salesOrdersUpdate(harness)
      const transient = new Error('[internal] connection reset')
      commandBus.execute.mockImplementationOnce(async () => {
        throw transient
      })
      const ctx = buildCtx(harness.em, {}, { commandBus })

      await expect(handle(payload, ctx)).rejects.toBe(transient)
      expect(orderStatus(harness)).toBe('confirmed')

      await expect(handle(payload, ctx)).resolves.toBeUndefined()

      expect(orderStatus(harness)).toBe('canceled')
      expect(commandBus.execute).toHaveBeenCalledTimes(2)
      expect(notify.mock.calls.map(([, input]) => input.outcome)).toEqual(['not_cancelled', 'cancelled'])
    })

    it('acknowledges a re-cancel answered 404 (the order was deleted meanwhile) without notifying', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus } = salesOrdersUpdate(harness, { error: new CrudHttpError(404, { error: 'Sales order not found' }) })

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).resolves.toBeUndefined()

      expect(notify).not.toHaveBeenCalled()
      expect(reportError).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'promotions.order_usage_refusal_failed' }))
    })

    it('recognises a superseded refusal by its code, not by its class', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const foreign = Object.assign(new Error('superseded elsewhere'), {
        code: 'promotions.order_usage_refusal_superseded',
        reason: 'usage_backed',
      })
      const { commandBus } = salesOrdersUpdate(harness, { error: foreign })

      await expect(handle(payload, buildCtx(harness.em, {}, { commandBus }))).resolves.toBeUndefined()

      expect(notify).not.toHaveBeenCalled()
      expect(reportError).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'promotions.order_usage_refusal_failed' }))
    })

    it('does not cancel again on the second delivery of one revival', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedClaimedCode(harness)
      const { commandBus, calls } = salesOrdersUpdate(harness)
      const ctx = buildCtx(harness.em, {}, { commandBus })

      await handle(payload, ctx)
      await handleOrderUsageReinstate(payload, ctx, { eventId: 'sales.order.revived' })

      expect(calls).toHaveLength(1)
      expect(notify).toHaveBeenCalledTimes(1)
    })

    it('does not cancel when every reinstatement succeeds', async () => {
      const harness = createFakeEm({ orderStatus: 'confirmed' })
      seedRevertedUsage(harness)
      const { commandBus, calls } = salesOrdersUpdate(harness)

      await handle(payload, buildCtx(harness.em, {}, { commandBus }))

      expect(calls).toHaveLength(0)
      expect(notify).not.toHaveBeenCalled()
      expect((harness.tables.get(PromotionUsage) ?? [])[0].revertedAt).toBeNull()
    })
  })
})
