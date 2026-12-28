import { randomUUID } from 'crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Code, CodeUsage, Promotion, PromotionUsage } from '../../data/entities'
import { PromotionCodeService } from '../../lib/code-service'
import { PromotionUsageService } from '../../lib/promotion-usage-service'

export const TENANT = 'tenant-1'
export const ORG = 'org-1'
export const ORDER_ID = 'order-1'

export type Row = Record<string, unknown>

export type SalesOrderStandIn = { id: string; tenantId: string; organizationId: string; status: string | null }

export type FakeEm = {
  findOne: (entity: Function, where: Row, options?: unknown) => Promise<Row | null>
  find: (entity: Function, where: Row) => Promise<Row[]>
  create: (entity: Function, data: Row) => Row
  persist: (row: Row) => void
  flush: () => Promise<void>
  begin: () => Promise<void>
  commit: () => Promise<void>
  rollback: () => Promise<void>
  isInTransaction: () => boolean
  fork: () => FakeEm
  execute: (sql: string, params?: unknown[]) => Promise<unknown>
  getConnection: () => never
  getKysely: () => KyselyStub
  transactional: <T>(callback: (tx: FakeEm) => Promise<T>) => Promise<T>
}

export type KyselyStub = {
  selectFrom: (table: string) => KyselyBuilder
}

type KyselyBuilder = {
  innerJoin: (...args: unknown[]) => KyselyBuilder
  select: (...args: unknown[]) => KyselyBuilder
  where: (column: string, operator: string, value: unknown) => KyselyBuilder
  orderBy: (...args: unknown[]) => KyselyBuilder
  executeTakeFirst: () => Promise<{ id: string } | undefined>
}

export type FakeEmHarness = {
  em: FakeEm
  tables: Map<Function, Row[]>
  salesOrders: SalesOrderStandIn[]
  executedSql: string[]
  timeline: string[]
  statusEntryLookups: Array<Array<[string, string, unknown]>>
}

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

/**
 * In-memory stand-in for the subscriber's `EntityManager`: the real services run against
 * it, `sales_orders` is a plain array read through `tx.execute(...)`, and
 * `getConnection()` throws, so a read on a second pooled connection fails the test.
 */
export function createFakeEm(
  options: { orderStatus?: string | null; cancelledStatusEntryId?: string | null } = {},
): FakeEmHarness {
  const orderStatus = options.orderStatus === undefined ? 'canceled' : options.orderStatus
  const cancelledStatusEntryId =
    options.cancelledStatusEntryId === undefined ? 'status-canceled' : options.cancelledStatusEntryId
  const statusEntryLookups: Array<Array<[string, string, unknown]>> = []
  const tables = new Map<Function, Row[]>()
  const salesOrders: SalesOrderStandIn[] =
    orderStatus === null ? [] : [{ id: ORDER_ID, tenantId: TENANT, organizationId: ORG, status: orderStatus }]
  const executedSql: string[] = []
  const timeline: string[] = []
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
    findOne: async (entity, where) => tableFor(entity).find((row) => matchesWhere(row, where)) ?? null,
    find: async (entity, where) => tableFor(entity).filter((row) => matchesWhere(row, where)),
    create: (entity, data) => {
      const row: Row = { id: randomUUID(), ...data }
      pendingCreates.push({ entity, row })
      return row
    },
    persist: () => {},
    flush: async () => {
      const toApply = pendingCreates
      pendingCreates = []
      for (const { entity, row } of toApply) tableFor(entity).push(row)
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
    execute: async (sql, params = []) => {
      executedSql.push(sql)
      if (!sql.includes('from sales_orders')) return []
      const [id, tenantId, organizationId] = params
      return salesOrders
        .filter((order) => order.id === id && order.tenantId === tenantId && order.organizationId === organizationId)
        .map((order) => ({ status: order.status }))
    },
    getConnection: () => {
      throw new Error('[internal] the order row must be read on the lock transaction (tx.execute), not a second connection')
    },
    getKysely: () => ({
      selectFrom: () => {
        const conditions: Array<[string, string, unknown]> = []
        const builder: KyselyBuilder = {
          innerJoin: () => builder,
          select: () => builder,
          where: (column, operator, value) => {
            conditions.push([column, operator, value])
            return builder
          },
          orderBy: () => builder,
          executeTakeFirst: async () => {
            statusEntryLookups.push(conditions)
            return cancelledStatusEntryId ? { id: cancelledStatusEntryId } : undefined
          },
        }
        return builder
      },
    }),
    transactional: async (callback) => {
      await em.begin()
      timeline.push('begin')
      try {
        const result = await callback(em)
        await em.commit()
        timeline.push('commit')
        return result
      } catch (error) {
        await em.rollback()
        timeline.push('rollback')
        throw error
      }
    },
  }
  return { em, tables, salesOrders, executedSql, timeline, statusEntryLookups }
}

function pushRow(tables: Map<Function, Row[]>, entity: Function, row: Row): Row {
  const rows = tables.get(entity) ?? []
  rows.push(row)
  tables.set(entity, rows)
  return row
}

export function seedPromotionUsage(tables: Map<Function, Row[]>, overrides: Partial<Row> = {}): Row {
  return pushRow(tables, PromotionUsage, {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    promotionId: randomUUID(),
    orderId: ORDER_ID,
    orderType: 'order',
    customerId: null,
    currency: 'USD',
    totalDiscountAmount: '10.00',
    effectsSnapshot: [],
    registeredAt: new Date(),
    revertedAt: null,
    ...overrides,
  })
}

export function seedPromotion(tables: Map<Function, Row[]>, overrides: Partial<Row> = {}): Row {
  return pushRow(tables, Promotion, {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    name: 'Ten off',
    order: 0,
    active: true,
    maxBudget: null,
    budgetCurrency: null,
    deletedAt: null,
    ...overrides,
  })
}

export function seedCode(tables: Map<Function, Row[]>, overrides: Partial<Row> = {}): Row {
  return pushRow(tables, Code, {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    name: 'Test code',
    type: 'static',
    code: 'SAVE10',
    usage: 'single',
    usageAmount: null,
    usagePerCustomer: null,
    used: 1,
    active: false,
    deletedAt: null,
    ...overrides,
  })
}

export function seedCodeUsage(tables: Map<Function, Row[]>, overrides: Partial<Row> = {}): Row {
  return pushRow(tables, CodeUsage, {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    customerId: null,
    cartId: 'cart-1',
    orderId: ORDER_ID,
    generatedCodeId: null,
    usedAt: new Date(),
    revertedAt: null,
    ...overrides,
  })
}

export function buildCtx(
  em: FakeEm,
  scope: { tenantId?: string | null; organizationId?: string | null } = {},
  services: Record<string, unknown> = {},
) {
  const codeService = new PromotionCodeService({
    resolve: <T>(name: string): T => {
      throw new Error(`[internal] unexpected DI resolve in test: ${name}`)
    },
  })
  const usageService = new PromotionUsageService()
  return {
    ...scope,
    resolve: <T = unknown>(name: string): T => {
      if (name in services) return services[name] as T
      if (name === 'em') return em as unknown as EntityManager as unknown as T
      if (name === 'promotionCodeService') return codeService as unknown as T
      if (name === 'promotionUsageService') return usageService as unknown as T
      throw new Error(`[internal] unexpected DI resolve in test: ${name}`)
    },
  }
}
