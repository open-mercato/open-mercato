// Step 6.3 — unit coverage for `lib/promotion-usage-service.ts` against a hand-built,
// in-memory fake `EntityManager` (same spirit as `code-service.test.ts`'s fake: no real
// database). `lockMode` is accepted and ignored by the fake's `findOne` — a genuine
// `SELECT ... FOR UPDATE` race across two real concurrent transactions needs a live
// Postgres connection this suite does not have (same documented limitation as Step 6.2's
// own `useCode` coverage). R-H2's "N concurrent registerUsage calls never jointly exceed
// max_budget" guarantee is instead proven at the logic level: SEQUENTIAL calls sharing the
// same fake tables, where the second call's re-read observes the first's committed total —
// exactly the decision the row lock exists to make correct under real concurrency.

import { randomUUID } from 'crypto'
import { LockMode } from '@mikro-orm/core'
import { Promotion, PromotionUsage } from '../../data/entities'
import type { AppliedPromotion, RegisterUsageInput, ResolvedEffect, RevertUsageInput } from '../types'
import { PromotionUsageService, type PromotionsUsageScope } from '../promotion-usage-service'
import { createPostCommitEffects } from '../post-commit-effects'

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('../../events', () => ({ emitPromotionsEvent: jest.fn(async () => {}) }))
const { emitPromotionsEvent } = require('../../events') as { emitPromotionsEvent: jest.Mock }

const TENANT = 'tenant-1'
const ORG = 'org-1'
const SCOPE: PromotionsUsageScope = { tenantId: TENANT, organizationId: ORG }

// ---------------------------------------------------------------------------
// Minimal in-memory fake EntityManager — just enough of the MikroORM surface
// `promotion-usage-service.ts` actually calls: findOne/find/create/persist/flush, plus
// begin/commit/rollback/isInTransaction/fork for `withAtomicFlush`'s transaction path.
// Rows are plain objects keyed by entity class reference.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key]
    if (condition === null) return value === null || value === undefined
    if (condition && typeof condition === 'object' && !(condition instanceof Date) && '$in' in condition) {
      return ((condition as { $in: unknown[] }).$in).includes(value)
    }
    if (condition && typeof condition === 'object' && !(condition instanceof Date) && '$ne' in condition) {
      const excluded = (condition as { $ne: unknown }).$ne
      if (excluded === null) return value !== null && value !== undefined
      return value !== excluded
    }
    return value === condition
  })
}

type FakeEm = {
  findOne: (entity: Function, where: Row, options?: unknown) => Promise<Row | null>
  find: (entity: Function, where: Row, options?: unknown) => Promise<Row[]>
  create: (entity: Function, data: Row) => Row
  persist: (row: Row) => void
  flush: () => Promise<void>
  begin: () => Promise<void>
  commit: () => Promise<void>
  rollback: () => Promise<void>
  isInTransaction: () => boolean
  fork: () => FakeEm
  flushImpl: (() => Promise<void>) | null
}

function createFakeEm(): { em: FakeEm; tables: Map<Function, Row[]> } {
  const tables = new Map<Function, Row[]>()
  let inTransaction = false
  let pendingCreates: Array<{ entity: Function; row: Row }> = []

  function tableFor(entity: Function): Row[] {
    let rows = tables.get(entity)
    if (!rows) {
      rows = []
      tables.set(entity, rows)
    }
    return rows
  }

  const em: FakeEm = {
    flushImpl: null,
    findOne: async (entity, where) => tableFor(entity).find((row) => matchesWhere(row, where)) ?? null,
    find: async (entity, where, options) => {
      const rows = tableFor(entity).filter((row) => matchesWhere(row, where))
      if ((options as { orderBy?: { id?: string } } | undefined)?.orderBy?.id === 'ASC') {
        rows.sort((left, right) => String(left.id).localeCompare(String(right.id)))
      }
      return rows
    },
    create: (entity, data) => {
      const row: Row = { id: randomUUID(), ...data }
      pendingCreates.push({ entity, row })
      return row
    },
    persist: () => {},
    flush: async () => {
      const toApply = pendingCreates
      pendingCreates = []
      if (em.flushImpl) await em.flushImpl()
      for (const { entity, row } of toApply) {
        tableFor(entity).push(row)
      }
    },
    begin: async () => {
      inTransaction = true
    },
    commit: async () => {
      inTransaction = false
    },
    rollback: async () => {
      inTransaction = false
    },
    isInTransaction: () => inTransaction,
    fork: () => em,
  }
  return { em, tables }
}

function asEm(fake: FakeEm): import('@mikro-orm/postgresql').EntityManager {
  return fake as unknown as import('@mikro-orm/postgresql').EntityManager
}

function seedPromotion(
  tables: Map<Function, Row[]>,
  overrides: Partial<{ id: string; maxBudget: string | null; budgetCurrency: string | null; deletedAt: Date | null }> = {},
): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    name: 'Promo',
    order: 0,
    active: true,
    maxBudget: null,
    budgetCurrency: null,
    deletedAt: null,
    ...overrides,
  }
  let rows = tables.get(Promotion)
  if (!rows) {
    rows = []
    tables.set(Promotion, rows)
  }
  rows.push(row)
  return row
}

function lineDiscountEffect(amountNet: string): ResolvedEffect {
  return {
    type: 'LINE_DISCOUNT',
    appliesTo: 'line',
    currency: 'USD',
    label: {},
    targetLineId: 'line-1',
    targetProductId: 'product-1',
    targetVariantId: null,
    lineQuantity: 1,
    appliedQuantity: 1,
    amountNet,
    amountGross: amountNet,
    basis: 'net',
  }
}

function deliveryDiscountEffect(amountGross: string): ResolvedEffect {
  return {
    type: 'DELIVERY_DISCOUNT',
    appliesTo: 'order',
    currency: 'USD',
    label: {},
    deliveryMethodCode: 'standard',
    amountNet: amountGross,
    amountGross,
    basis: 'gross',
  }
}

function freeItemEffect(promotionId: string): ResolvedEffect {
  return {
    type: 'ADD_FREE_ITEM',
    appliesTo: 'order',
    currency: 'USD',
    label: {},
    productId: 'product-free',
    variantId: null,
    quantity: 1,
    reason: 'BUY_X_GET_Y',
    promotionId,
  }
}

function appliedPromotion(promotionId: string, effects: ResolvedEffect[]): AppliedPromotion {
  return { promotionId, promotionName: 'Promo', effects }
}

beforeEach(() => {
  emitPromotionsEvent.mockClear()
  mockReportError.mockClear()
})

describe('PromotionUsageService.registerUsage', () => {
  it('writes a PromotionUsage row with total_discount_amount excluding ADD_FREE_ITEM and emits usage.registered', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()

    const input: RegisterUsageInput = {
      orderId: 'order-1',
      orderType: 'order',
      customerId: 'cust-1',
      currency: 'USD',
      appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-10.00'), freeItemEffect(promotion.id as string)])],
    }

    const result = await service.registerUsage(asEm(em), input, SCOPE)

    expect(result).toEqual({ ok: true, budgetExceeded: [] })
    const rows = tables.get(PromotionUsage) ?? []
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      promotionId: promotion.id,
      orderId: 'order-1',
      orderType: 'order',
      customerId: 'cust-1',
      currency: 'USD',
      totalDiscountAmount: '10.00',
    })
    expect(emitPromotionsEvent).toHaveBeenCalledWith(
      'promotions.usage.registered',
      expect.objectContaining({ promotionId: promotion.id, orderId: 'order-1', tenantId: TENANT, organizationId: ORG }),
      expect.anything(),
    )
  })

  it('is idempotent: a second register for the same (promotion, order) pair is a no-op success, not a double-write', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()

    const input: RegisterUsageInput = {
      orderId: 'order-1',
      orderType: 'order',
      customerId: null,
      currency: 'USD',
      appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-10.00')])],
    }

    const first = await service.registerUsage(asEm(em), input, SCOPE)
    emitPromotionsEvent.mockClear()
    const second = await service.registerUsage(asEm(em), input, SCOPE)

    expect(first).toEqual({ ok: true, budgetExceeded: [] })
    expect(second).toEqual({ ok: true, budgetExceeded: [] })
    expect(tables.get(PromotionUsage)).toHaveLength(1)
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('recovers from a losing unique-constraint race by treating it as the same idempotent no-op', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()

    const input: RegisterUsageInput = {
      orderId: 'order-1',
      orderType: 'order',
      customerId: null,
      currency: 'USD',
      appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-5.00')])],
    }

    let winningRowId: string | null = null
    em.flushImpl = async () => {
      if (winningRowId === null) {
        winningRowId = randomUUID()
        const rows = tables.get(PromotionUsage) ?? []
        tables.set(PromotionUsage, rows)
        rows.push({
          id: winningRowId,
          organizationId: ORG,
          tenantId: TENANT,
          promotionId: promotion.id,
          orderId: 'order-1',
          orderType: 'order',
          customerId: null,
          currency: 'USD',
          totalDiscountAmount: '5.00',
          effectsSnapshot: [],
          registeredAt: new Date(),
          revertedAt: null,
        })
        const err = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
        throw err
      }
    }

    const result = await service.registerUsage(asEm(em), input, SCOPE)

    expect(result).toEqual({ ok: true, budgetExceeded: [] })
    expect(tables.get(PromotionUsage)).toHaveLength(1)
  })

  it('blocks once the cumulative total would exceed max_budget, reports the promotionId, and emits budget_exhausted', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables, { maxBudget: '15.00', budgetCurrency: 'USD' })
    const service = new PromotionUsageService()

    const first = await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-10.00')])],
      },
      SCOPE,
    )
    expect(first).toEqual({ ok: true, budgetExceeded: [] })

    emitPromotionsEvent.mockClear()
    const second = await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-2',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-10.00')])],
      },
      SCOPE,
    )

    expect(second).toEqual({ ok: true, budgetExceeded: [promotion.id] })
    // The blocked registration never wrote a PromotionUsage row for order-2.
    const rows = (tables.get(PromotionUsage) ?? []).filter((row) => row.orderId === 'order-2')
    expect(rows).toHaveLength(0)
    expect(emitPromotionsEvent).toHaveBeenCalledWith(
      'promotions.promotion.budget_exhausted',
      expect.objectContaining({ promotionId: promotion.id, orderId: 'order-2', origin: 'register' }),
      expect.anything(),
    )
  })

  it('allows a registration that brings the cumulative total exactly to max_budget', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables, { maxBudget: '10.00', budgetCurrency: 'USD' })
    const service = new PromotionUsageService()

    const result = await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-10.00')])],
      },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, budgetExceeded: [] })
    expect(tables.get(PromotionUsage)).toHaveLength(1)
  })

  it('accepts the last wei of an exact budget and blocks the next one', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables, { maxBudget: '1.000000000000000001', budgetCurrency: 'ETH' })
    const service = new PromotionUsageService()
    const register = (orderId: string, amount: string) =>
      service.registerUsage(
        asEm(em),
        {
          orderId,
          orderType: 'order',
          customerId: null,
          currency: 'ETH',
          appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect(amount)])],
        },
        SCOPE,
      )

    await expect(register('order-1', '-1.00')).resolves.toEqual({ ok: true, budgetExceeded: [] })
    await expect(register('order-2', '-0.000000000000000001')).resolves.toEqual({ ok: true, budgetExceeded: [] })
    await expect(register('order-3', '-0.000000000000000001')).resolves.toEqual({
      ok: true,
      budgetExceeded: [promotion.id],
    })
    expect(tables.get(PromotionUsage)).toHaveLength(2)
  })

  it('skips budget enforcement when the order currency differs from the promotion budget_currency', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables, { maxBudget: '5.00', budgetCurrency: 'EUR' })
    const service = new PromotionUsageService()

    const result = await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-100.00')])],
      },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, budgetExceeded: [] })
    expect(tables.get(PromotionUsage)).toHaveLength(1)
  })

  it('processes every promotion in appliedPromotions independently — one blocked does not stop another from writing', async () => {
    const { em, tables } = createFakeEm()
    const cappedPromotion = seedPromotion(tables, { maxBudget: '1.00', budgetCurrency: 'USD' })
    const uncappedPromotion = seedPromotion(tables)
    const service = new PromotionUsageService()

    const result = await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [
          appliedPromotion(cappedPromotion.id as string, [lineDiscountEffect('-10.00')]),
          appliedPromotion(uncappedPromotion.id as string, [lineDiscountEffect('-10.00')]),
        ],
      },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, budgetExceeded: [cappedPromotion.id] })
    const rows = tables.get(PromotionUsage) ?? []
    expect(rows.map((row) => row.promotionId)).toEqual([uncappedPromotion.id])
  })

  it('counts |amountNet| of a DELIVERY_DISCOUNT (its gross amount) into total_discount_amount', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()

    const result = await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [deliveryDiscountEffect('-5.00')])],
      },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, budgetExceeded: [] })
    const rows = tables.get(PromotionUsage) ?? []
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ totalDiscountAmount: '5.00' })
  })

  it('blocks a DELIVERY_DISCOUNT-producing promotion once it would exceed max_budget', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables, { maxBudget: '5.00', budgetCurrency: 'USD' })
    const service = new PromotionUsageService()
    const register = (orderId: string, amountGross: string) =>
      service.registerUsage(
        asEm(em),
        {
          orderId,
          orderType: 'order',
          customerId: null,
          currency: 'USD',
          appliedPromotions: [appliedPromotion(promotion.id as string, [deliveryDiscountEffect(amountGross)])],
        },
        SCOPE,
      )

    expect(await register('order-1', '-5.00')).toEqual({ ok: true, budgetExceeded: [] })
    expect(await register('order-2', '-1.00')).toEqual({ ok: true, budgetExceeded: [promotion.id] })
  })
})

describe('PromotionUsageService.revertUsage', () => {
  it('sets reverted_at on every matching row for the order and never deletes rows', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()

    await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-10.00')])],
      },
      SCOPE,
    )
    emitPromotionsEvent.mockClear()

    const result = await service.revertUsage(asEm(em), { orderId: 'order-1' } as RevertUsageInput, SCOPE)

    expect(result).toEqual({ ok: true, revertedCount: 1 })
    const rows = tables.get(PromotionUsage) ?? []
    expect(rows).toHaveLength(1)
    expect(rows[0].revertedAt).toBeInstanceOf(Date)
    expect(emitPromotionsEvent).toHaveBeenCalledWith(
      'promotions.usage.reverted',
      expect.objectContaining({ promotionId: promotion.id, orderId: 'order-1' }),
      expect.anything(),
    )
  })

  it('emits one promotions.usage.reverted per distinct promotion affected', async () => {
    const { em, tables } = createFakeEm()
    const promotionA = seedPromotion(tables)
    const promotionB = seedPromotion(tables)
    const service = new PromotionUsageService()

    await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [
          appliedPromotion(promotionA.id as string, [lineDiscountEffect('-5.00')]),
          appliedPromotion(promotionB.id as string, [lineDiscountEffect('-5.00')]),
        ],
      },
      SCOPE,
    )
    emitPromotionsEvent.mockClear()

    const result = await service.revertUsage(asEm(em), { orderId: 'order-1' } as RevertUsageInput, SCOPE)

    expect(result).toEqual({ ok: true, revertedCount: 2 })
    expect(emitPromotionsEvent).toHaveBeenCalledTimes(2)
  })

  it('is a no-op success when no matching non-reverted row exists', async () => {
    const { em } = createFakeEm()
    const service = new PromotionUsageService()

    const result = await service.revertUsage(asEm(em), { orderId: 'no-such-order' } as RevertUsageInput, SCOPE)

    expect(result).toEqual({ ok: true, revertedCount: 0 })
  })

  it('skips a row a concurrent caller reverted between the lookup and the row lock', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()
    await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-10.00')])],
      },
      SCOPE,
    )
    const row = (tables.get(PromotionUsage) ?? [])[0]
    const concurrentRevertedAt = new Date('2026-01-01T00:00:00.000Z')
    const lockModes: unknown[] = []
    const originalFind = em.find.bind(em)
    em.find = (async (entity: Function, where: Row, options?: unknown) => {
      if (entity === PromotionUsage) {
        lockModes.push((options as { lockMode?: unknown } | undefined)?.lockMode)
        row.revertedAt = concurrentRevertedAt
      }
      return originalFind(entity, where, options)
    }) as FakeEm['find']
    emitPromotionsEvent.mockClear()

    const result = await service.revertUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, revertedCount: 0 })
    expect(row.revertedAt).toBe(concurrentRevertedAt)
    expect(lockModes).toEqual([LockMode.PESSIMISTIC_WRITE])
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('locks the scoped eligible order rows in one ordered query', async () => {
    const { em, tables } = createFakeEm()
    const service = new PromotionUsageService()
    const ids = ['c-row', 'a-row', 'b-row']
    tables.set(
      PromotionUsage,
      ids.map((id) => ({
        id,
        organizationId: ORG,
        tenantId: TENANT,
        promotionId: `promotion-${id}`,
        orderId: 'order-1',
        currency: 'USD',
        totalDiscountAmount: '1.00',
        revertedAt: null,
      })),
    )
    const originalFind = em.find.bind(em)
    const lockQueries: Array<{ where: Row; options: unknown }> = []
    const individualReads = jest.spyOn(em, 'findOne')
    em.find = (async (entity: Function, where: Row, options?: unknown) => {
      if (entity === PromotionUsage) lockQueries.push({ where, options })
      return originalFind(entity, where, options)
    }) as FakeEm['find']

    const result = await service.revertUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, revertedCount: 3 })
    expect(lockQueries).toEqual([{
      where: { orderId: 'order-1', organizationId: ORG, tenantId: TENANT, revertedAt: null },
      options: { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true },
    }])
    expect(individualReads).not.toHaveBeenCalled()
  })

  it('with a postCommit collector the promotions.usage.reverted emit waits for flush', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()
    await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-10.00')])],
      },
      SCOPE,
    )
    emitPromotionsEvent.mockClear()
    const postCommit = createPostCommitEffects()

    const result = await service.revertUsage(asEm(em), { orderId: 'order-1' }, SCOPE, { postCommit: postCommit.effects })

    expect(result).toEqual({ ok: true, revertedCount: 1 })
    expect((tables.get(PromotionUsage) ?? [])[0].revertedAt).toBeInstanceOf(Date)
    expect(emitPromotionsEvent).not.toHaveBeenCalled()

    await postCommit.flush()

    expect(emitPromotionsEvent).toHaveBeenCalledTimes(1)
    expect(emitPromotionsEvent).toHaveBeenCalledWith(
      'promotions.usage.reverted',
      expect.objectContaining({ promotionId: promotion.id, orderId: 'order-1' }),
      expect.anything(),
    )
  })
})

describe('PromotionUsageService.getBudgetConsumed', () => {
  it('sums total_discount_amount for non-reverted rows only, in the requested currency', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()

    await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-7.50')])],
      },
      SCOPE,
    )
    await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-2',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-2.50')])],
      },
      SCOPE,
    )

    const consumed = await service.getBudgetConsumed(asEm(em), promotion.id as string, ORG, TENANT, 'USD')
    expect(consumed).toBe('10.00')
  })

  it('excludes reverted rows from the sum', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()

    await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-1',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-7.50')])],
      },
      SCOPE,
    )
    await service.registerUsage(
      asEm(em),
      {
        orderId: 'order-2',
        orderType: 'order',
        customerId: null,
        currency: 'USD',
        appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect('-2.50')])],
      },
      SCOPE,
    )

    await service.revertUsage(asEm(em), { orderId: 'order-2' } as RevertUsageInput, SCOPE)

    const consumed = await service.getBudgetConsumed(asEm(em), promotion.id as string, ORG, TENANT, 'USD')
    expect(consumed).toBe('7.50')
  })

  it('keeps every digit of discounts finer than a cent', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const service = new PromotionUsageService()

    for (const [orderId, amount] of [['order-1', '-0.000000000000000001'], ['order-2', '-0.000000000000000002']]) {
      await service.registerUsage(
        asEm(em),
        {
          orderId,
          orderType: 'order',
          customerId: null,
          currency: 'USD',
          appliedPromotions: [appliedPromotion(promotion.id as string, [lineDiscountEffect(amount)])],
        },
        SCOPE,
      )
    }

    const consumed = await service.getBudgetConsumed(asEm(em), promotion.id as string, ORG, TENANT, 'USD')
    expect(consumed).toBe('0.000000000000000003')
  })
})

describe('PromotionUsageService.reinstateUsage', () => {
  const REVERTED_AT = new Date('2026-12-01T00:00:00.000Z')

  function seedUsage(tables: Map<Function, Row[]>, overrides: Partial<Row> = {}): Row {
    const row: Row = {
      id: randomUUID(),
      organizationId: ORG,
      tenantId: TENANT,
      promotionId: randomUUID(),
      orderId: 'order-1',
      orderType: 'order',
      customerId: null,
      currency: 'USD',
      totalDiscountAmount: '10.00',
      effectsSnapshot: [],
      revertedAt: REVERTED_AT,
      ...overrides,
    }
    const rows = tables.get(PromotionUsage) ?? []
    rows.push(row)
    tables.set(PromotionUsage, rows)
    return row
  }

  function emitted(eventId: string): unknown[] {
    return emitPromotionsEvent.mock.calls.filter(([id]) => id === eventId).map(([, payload]) => payload)
  }

  it.each([
    { maxBudget: '5.00', code: 'promotions.budget_exhausted_emit_failed', blockedCount: 1 },
    { maxBudget: null, code: 'promotions.usage_registered_emit_failed', blockedCount: 0 },
  ])('reports a failed post-commit event without changing the ledger outcome ($code)', async ({ maxBudget, code, blockedCount }) => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables, { maxBudget, budgetCurrency: 'USD' })
    const row = seedUsage(tables, { promotionId: promotion.id })
    const failure = new Error('[internal] event transport unavailable')
    emitPromotionsEvent.mockRejectedValueOnce(failure)

    const result = await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result.blockedCount).toBe(blockedCount)
    expect(row.revertedAt !== null).toBe(blockedCount === 1)
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      module: 'promotions',
      code,
      attributes: { promotionId: promotion.id, orderId: 'order-1', tenantId: TENANT, organizationId: ORG },
    })
  })

  it('clears revertedAt on the reverted rows of the order and emits usage.registered per promotion', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const row = seedUsage(tables, { promotionId: promotion.id })

    const result = await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 0 })
    expect(row.revertedAt).toBeNull()
    expect(emitted('promotions.usage.registered')).toEqual([
      { promotionId: promotion.id, orderId: 'order-1', tenantId: TENANT, organizationId: ORG },
    ])
  })

  it('refuses a row that would push the consumed budget past max_budget and emits budget_exhausted with origin reinstate', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables, { maxBudget: '15.00', budgetCurrency: 'USD' })
    seedUsage(tables, { promotionId: promotion.id, orderId: 'order-2', revertedAt: null })
    const row = seedUsage(tables, { promotionId: promotion.id })

    const result = await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 1 })
    expect(row.revertedAt).toBe(REVERTED_AT)
    expect(emitted('promotions.usage.registered')).toEqual([])
    expect(emitted('promotions.promotion.budget_exhausted')).toEqual([
      { promotionId: promotion.id, orderId: 'order-1', tenantId: TENANT, organizationId: ORG, origin: 'reinstate' },
    ])
  })

  it('reinstates a row that brings the consumed budget exactly to max_budget', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables, { maxBudget: '20.00', budgetCurrency: 'USD' })
    seedUsage(tables, { promotionId: promotion.id, orderId: 'order-2', revertedAt: null })
    const row = seedUsage(tables, { promotionId: promotion.id })

    const result = await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 0 })
    expect(row.revertedAt).toBeNull()
  })

  it('counts a refused and a reinstated promotion of one order separately', async () => {
    const { em, tables } = createFakeEm()
    const capped = seedPromotion(tables, { maxBudget: '5.00', budgetCurrency: 'USD' })
    const open = seedPromotion(tables)
    const cappedRow = seedUsage(tables, { promotionId: capped.id })
    const openRow = seedUsage(tables, { promotionId: open.id })

    const result = await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 1 })
    expect(cappedRow.revertedAt).toBe(REVERTED_AT)
    expect(openRow.revertedAt).toBeNull()
  })

  it.each([
    ['no parent promotion', (tables: Map<Function, Row[]>) => seedPromotion(tables, { maxBudget: '1.00', budgetCurrency: 'USD', deletedAt: new Date() })],
    ['no budget', (tables: Map<Function, Row[]>) => seedPromotion(tables)],
    ['a row currency other than budget_currency', (tables: Map<Function, Row[]>) => seedPromotion(tables, { maxBudget: '1.00', budgetCurrency: 'EUR' })],
  ])('reinstates without a budget check when there is %s', async (_label, seed) => {
    const { em, tables } = createFakeEm()
    const promotion = seed(tables)
    const row = seedUsage(tables, { promotionId: promotion.id })

    const result = await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 0 })
    expect(row.revertedAt).toBeNull()
  })

  it('skips a row another caller reinstated between the lookup and the row lock, without counting a refusal', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    const row = seedUsage(tables, { promotionId: promotion.id })
    const originalFind = em.find.bind(em)
    em.find = (async (entity: Function, where: Row, options?: unknown) => {
      if (entity === Promotion) row.revertedAt = null
      return originalFind(entity, where, options)
    }) as FakeEm['find']

    const result = await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 0 })
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('locks the Promotions, then re-reads the usage rows, each in one ordered PESSIMISTIC_WRITE query', async () => {
    const { em, tables } = createFakeEm()
    seedUsage(tables, { promotionId: 'promotion-b', id: 'usage-b' })
    seedUsage(tables, { promotionId: 'promotion-a', id: 'usage-a' })
    const lockedReads: Array<{ entity: string; where: Row; options: unknown }> = []
    const originalFind = em.find.bind(em)
    const individualReads = jest.spyOn(em, 'findOne')
    em.find = (async (entity: Function, where: Row, options?: unknown) => {
      if ((options as { lockMode?: unknown } | undefined)?.lockMode) lockedReads.push({ entity: entity.name, where, options })
      return originalFind(entity, where, options)
    }) as FakeEm['find']

    await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(lockedReads).toEqual([
      {
        entity: 'Promotion',
        where: { id: { $in: ['promotion-b', 'promotion-a'] }, tenantId: TENANT, organizationId: ORG, deletedAt: null },
        options: { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' } },
      },
      {
        entity: 'PromotionUsage',
        where: { id: { $in: ['usage-b', 'usage-a'] }, organizationId: ORG, tenantId: TENANT, revertedAt: { $ne: null } },
        options: { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true },
      },
    ])
    expect(individualReads).not.toHaveBeenCalled()
  })

  it("never reinstates another tenant's or organization's reverted row on the same order id", async () => {
    const { em, tables } = createFakeEm()
    const otherTenant = seedUsage(tables, { tenantId: 'tenant-2', organizationId: 'org-2' })
    const otherOrganization = seedUsage(tables, { organizationId: 'org-2' })

    const result = await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 0 })
    expect(otherTenant.revertedAt).toBe(REVERTED_AT)
    expect(otherOrganization.revertedAt).toBe(REVERTED_AT)
  })

  it('is a no-op on redelivery once the row is live again', async () => {
    const { em, tables } = createFakeEm()
    const promotion = seedPromotion(tables)
    seedUsage(tables, { promotionId: promotion.id })
    const service = new PromotionUsageService()

    await service.reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)
    emitPromotionsEvent.mockClear()
    const second = await service.reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE)

    expect(second).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 0 })
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('with a postCommit collector both the registered and the budget_exhausted emits wait for flush', async () => {
    const { em, tables } = createFakeEm()
    const capped = seedPromotion(tables, { maxBudget: '5.00', budgetCurrency: 'USD' })
    const open = seedPromotion(tables)
    seedUsage(tables, { promotionId: capped.id })
    const openRow = seedUsage(tables, { promotionId: open.id })
    const postCommit = createPostCommitEffects()

    const result = await new PromotionUsageService().reinstateUsage(asEm(em), { orderId: 'order-1' }, SCOPE, {
      postCommit: postCommit.effects,
    })

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 1 })
    expect(openRow.revertedAt).toBeNull()
    expect(emitPromotionsEvent).not.toHaveBeenCalled()

    await postCommit.flush()

    expect(emitted('promotions.promotion.budget_exhausted')).toEqual([expect.objectContaining({ promotionId: capped.id, origin: 'reinstate' })])
    expect(emitted('promotions.usage.registered')).toEqual([expect.objectContaining({ promotionId: open.id })])
  })
})
