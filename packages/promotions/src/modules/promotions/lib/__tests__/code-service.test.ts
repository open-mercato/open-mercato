// Step 6.2 — unit coverage for `lib/code-service.ts` against a hand-built, in-memory
// fake `EntityManager` (same spirit as `promotions-service.test.ts`'s fake container: no
// real database). `lockMode` is accepted and ignored by the fake's `findOne` — a genuine
// `SELECT ... FOR UPDATE` race across two real concurrent transactions needs a live
// Postgres connection this suite does not have (same documented limitation as other
// Release 4 steps that could not stand up a live stack, e.g. PLAN.md Step 5.1/5.5).
// `TC-PROM-022`'s "one succeeds" guarantee is instead proven at the logic level: two
// SEQUENTIAL `useCode` calls against a single-use code, sharing the same fake tables —
// the second call observes the first's committed exhaustion and is rejected, which is
// exactly the decision the row lock exists to make correct under real concurrency.

import { randomUUID } from 'crypto'
import { LockMode } from '@mikro-orm/core'
import { createMemoryStrategy, runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { buildCollectionTags, buildRecordTag } from '@open-mercato/shared/lib/crud/cache'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Code, CodeReservation, CodeUsage, GeneratedCode, type PromotionCodeType, type PromotionCodeUsageMode } from '../../data/entities'
import {
  CODE_INVALID_REASON,
  CODE_REQUIRES_IDENTIFIED_CUSTOMER_REASON,
  PromotionCodeService,
  resolveCodeByString,
  type PromotionCodeServiceContainer,
  type PromotionsCodeScope,
} from '../code-service'
import { createPostCommitEffects } from '../post-commit-effects'

jest.mock('../../events', () => ({ emitPromotionsEvent: jest.fn(async () => {}) }))
const { emitPromotionsEvent } = require('../../events') as { emitPromotionsEvent: jest.Mock }

// `isCrudCacheEnabled()` memoizes the flag on first use, so it is set before any test
// runs. Containers without a `cache` registration resolve no cache and stay no-ops.
process.env.ENABLE_CRUD_API_CACHE = 'true'

const TENANT = 'tenant-1'
const ORG = 'org-1'
const SCOPE: PromotionsCodeScope = { tenantId: TENANT, organizationId: ORG }

// ---------------------------------------------------------------------------
// Minimal in-memory fake EntityManager — just enough of the MikroORM surface
// `code-service.ts` actually calls: findOne/count/create/persist/flush/nativeDelete,
// plus begin/commit/rollback/isInTransaction/fork for `withAtomicFlush`'s transaction
// path. Rows are plain objects keyed by entity class reference.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key]
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      const cond = condition as Row
      if ('$ne' in cond) return value !== cond.$ne
      if ('$gt' in cond) {
        if (value instanceof Date && cond.$gt instanceof Date) return value.getTime() > cond.$gt.getTime()
        return (value as number) > (cond.$gt as number)
      }
      if ('$in' in cond) return Array.isArray(cond.$in) && (cond.$in as unknown[]).includes(value)
    }
    return value === condition
  })
}

type FakeEm = {
  findOne: (entity: Function, where: Row, options?: unknown) => Promise<Row | null>
  find: (entity: Function, where: Row) => Promise<Row[]>
  count: (entity: Function, where: Row) => Promise<number>
  create: (entity: Function, data: Row) => Row
  persist: (row: Row) => void
  flush: () => Promise<void>
  nativeDelete: (entity: Function, where: Row) => Promise<number>
  begin: () => Promise<void>
  commit: () => Promise<void>
  rollback: () => Promise<void>
  isInTransaction: () => boolean
  fork: () => FakeEm
  flushCalls: number
  flushImpl: (() => Promise<void>) | null
}

function createFakeEm(): { em: FakeEm; tables: Map<Function, Row[]> } {
  const tables = new Map<Function, Row[]>()
  let inTransaction = false
  // Mirrors a real DB: `create()` stages the row, `flush()` is the actual INSERT attempt
  // — if it throws, the staged row never lands in the table (so a test can simulate a
  // concurrent writer's row winning the unique-constraint race during THIS flush call).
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
    flushCalls: 0,
    flushImpl: null,
    findOne: async (entity, where) => tableFor(entity).find((row) => matchesWhere(row, where)) ?? null,
    find: async (entity, where) => tableFor(entity).filter((row) => matchesWhere(row, where)),
    count: async (entity, where) => tableFor(entity).filter((row) => matchesWhere(row, where)).length,
    create: (entity, data) => {
      const row: Row = { id: randomUUID(), ...data }
      pendingCreates.push({ entity, row })
      return row
    },
    persist: () => {},
    flush: async () => {
      em.flushCalls += 1
      const toApply = pendingCreates
      pendingCreates = []
      if (em.flushImpl) await em.flushImpl()
      for (const { entity, row } of toApply) {
        tableFor(entity).push(row)
      }
    },
    nativeDelete: async (entity, where) => {
      const rows = tableFor(entity)
      const remaining = rows.filter((row) => !matchesWhere(row, where))
      const removed = rows.length - remaining.length
      rows.length = 0
      rows.push(...remaining)
      return removed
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

function seedCode(
  tables: Map<Function, Row[]>,
  overrides: Partial<{
    id: string
    code: string | null
    type: PromotionCodeType
    usage: PromotionCodeUsageMode
    usageAmount: number | null
    usagePerCustomer: number | null
    used: number
    active: boolean
    deletedAt: Date | null
  }> = {},
): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    name: 'Test code',
    type: 'static',
    code: 'SAVE10',
    prefix: null,
    suffix: null,
    length: null,
    amount: null,
    generated: 0,
    used: 0,
    usage: 'unlimited',
    usageAmount: null,
    usagePerCustomer: null,
    active: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  }
  let rows = tables.get(Code)
  if (!rows) {
    rows = []
    tables.set(Code, rows)
  }
  rows.push(row)
  return row
}

function seedGeneratedCode(
  tables: Map<Function, Row[]>,
  overrides: Partial<{ id: string; codeId: string; code: string; active: boolean }>,
): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    code: 'DYNAMIC1',
    active: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
  let rows = tables.get(GeneratedCode)
  if (!rows) {
    rows = []
    tables.set(GeneratedCode, rows)
  }
  rows.push(row)
  return row
}

function seedCodeUsage(
  tables: Map<Function, Row[]>,
  overrides: Partial<{
    codeId: string
    customerId: string | null
    cartId: string | null
    orderId: string | null
    generatedCodeId: string | null
    revertedAt: Date | null
    tenantId: string
    organizationId: string
  }>,
): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    customerId: null,
    cartId: null,
    orderId: null,
    generatedCodeId: null,
    revertedAt: null,
    usedAt: new Date(),
    ...overrides,
  }
  let rows = tables.get(CodeUsage)
  if (!rows) {
    rows = []
    tables.set(CodeUsage, rows)
  }
  rows.push(row)
  return row
}

function seedReservation(
  tables: Map<Function, Row[]>,
  overrides: Partial<{ codeId: string; cartId: string; customerId: string | null; expiresAt: Date }>,
): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    codeString: 'SAVE10',
    customerId: null,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  }
  let rows = tables.get(CodeReservation)
  if (!rows) {
    rows = []
    tables.set(CodeReservation, rows)
  }
  rows.push(row)
  return row
}

function fakeContainer(rateLimiter?: unknown, cache?: CacheStrategy): PromotionCodeServiceContainer {
  return {
    resolve: <T>(name: string): T => {
      if (name === 'cache' && cache) return cache as T
      if (name === 'rateLimiterService') {
        if (rateLimiter === undefined) throw new Error('[internal] not registered: rateLimiterService')
        return rateLimiter as T
      }
      throw new Error(`[internal] unexpected DI resolve in test: ${name}`)
    },
  }
}

async function expectCrudError(promise: Promise<unknown>, status: number, error: string) {
  try {
    await promise
    throw new Error('expected promise to reject')
  } catch (err) {
    expect(isCrudHttpError(err)).toBe(true)
    expect(isCrudHttpError(err) && err.status).toBe(status)
    expect(isCrudHttpError(err) && err.body.error).toBe(error)
  }
}

describe('resolveCodeByString (QA F9 live repro)', () => {
  it('resolves a stored upper-cased static code when the presented string is lowercase', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SUMMER10' })

    const resolved = await resolveCodeByString(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      'summer10',
      SCOPE,
    )

    expect(resolved).not.toBeNull()
    expect(resolved?.type).toBe('static')
    expect(resolved?.code.id).toBe(code.id)
  })

  it('resolves a stored upper-cased GeneratedCode when the presented string is lowercase', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null })
    seedGeneratedCode(tables, { codeId: code.id, code: 'DYNAMIC-ABC', active: true })

    const resolved = await resolveCodeByString(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      'dynamic-abc',
      SCOPE,
    )

    expect(resolved).not.toBeNull()
    expect(resolved?.type).toBe('dynamic')
    expect(resolved?.code.id).toBe(code.id)
  })

  it('also tolerates untrimmed whitespace around the presented string', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SUMMER10' })

    const resolved = await resolveCodeByString(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      '  summer10  ',
      SCOPE,
    )

    expect(resolved?.code.id).toBe(code.id)
  })
})

describe('PromotionCodeService.reserveCode', () => {
  it('reserves a static code for an identified customer', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SAVE10' })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'SAVE10', cartId: 'cart-1', customerId: 'cust-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, codeId: code.id, type: 'static' })
    expect(tables.get(CodeReservation)).toHaveLength(1)
    expect(tables.get(CodeReservation)![0]).toMatchObject({ codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
  })

  it('reserves a static code when the buyer presents a different casing than the stored code (QA F9 live repro)', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SUMMER10' })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'summer10', cartId: 'cart-1', customerId: 'cust-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, codeId: code.id, type: 'static' })
  })

  it('resolves a dynamic code via GeneratedCode (W5d dual-table namespace)', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null })
    seedGeneratedCode(tables, { codeId: code.id, code: 'DYNAMIC-ABC', active: true })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'DYNAMIC-ABC', cartId: 'cart-1', customerId: null },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, codeId: code.id, type: 'dynamic' })
  })

  it('is idempotent per (code, cart): a second reserve extends the TTL instead of erroring or duplicating', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SAVE10' })
    const service = new PromotionCodeService(fakeContainer())

    const first = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'SAVE10', cartId: 'cart-1', customerId: 'cust-1' },
      SCOPE,
    )
    const firstExpiry = (tables.get(CodeReservation)![0].expiresAt as Date).getTime()

    await new Promise((resolve) => setTimeout(resolve, 5))

    const second = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'SAVE10', cartId: 'cart-1', customerId: 'cust-1' },
      SCOPE,
    )
    const secondExpiry = (tables.get(CodeReservation)![0].expiresAt as Date).getTime()

    expect(first).toEqual({ ok: true, codeId: code.id, type: 'static' })
    expect(second).toEqual({ ok: true, codeId: code.id, type: 'static' })
    expect(tables.get(CodeReservation)).toHaveLength(1)
    expect(secondExpiry).toBeGreaterThan(firstExpiry)
  })

  it('recovers from a losing unique-constraint race by extending the winning row instead of erroring', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SAVE10' })
    const service = new PromotionCodeService(fakeContainer())

    // Simulate two concurrent `reserve` calls for the same (code, cart): at the time of
    // THIS call's existence check no row exists yet, but by the time its own INSERT
    // attempts to flush, a concurrent request's row has already landed — the DB raises
    // the unique-constraint violation this call's own row never gets to commit.
    let winningId: string | null = null
    em.flushImpl = async () => {
      if (winningId === null) {
        winningId = seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' }).id as string
        const err = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
        throw err
      }
    }

    const result = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'SAVE10', cartId: 'cart-1', customerId: 'cust-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, codeId: code.id, type: 'static' })
    expect(tables.get(CodeReservation)).toHaveLength(1)
    expect(tables.get(CodeReservation)![0].id).toBe(winningId)
  })

  it('rejects with the standard code_invalid 422 when a losing race hits the per-customer unique index on a per-customer-limited code, instead of surfacing the raw DB error', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SAVE10', usagePerCustomer: 1 })
    const service = new PromotionCodeService(fakeContainer())

    // Two concurrent carts for the SAME customer against a code that DOES limit reuse per
    // customer: `evaluateCodeEligibility`'s pre-check (count of other carts' active
    // reservations) passes for both before either inserts — the exact race the pre-check
    // alone cannot close (review finding). THIS call's own insert loses to the other
    // cart's reservation landing first on `promotion_code_reservations_code_customer_unique`
    // (`code_id`, `customer_id`), a DIFFERENT constraint than the `(code_id, cart_id)`
    // idempotent-extend case above — so re-querying by this call's own `cartId` finds
    // nothing to "extend", and the limit makes this a genuine eligibility failure.
    em.flushImpl = async () => {
      seedReservation(tables, { codeId: code.id, cartId: 'other-cart', customerId: 'cust-1' })
      const err = Object.assign(
        new Error('duplicate key value violates unique constraint "promotion_code_reservations_code_customer_unique"'),
        { code: '23505', constraint: 'promotion_code_reservations_code_customer_unique' },
      )
      throw err
    }

    await expectCrudError(
      service.reserveCode(
        em as unknown as import('@mikro-orm/postgresql').EntityManager,
        { codeString: 'SAVE10', cartId: 'cart-1', customerId: 'cust-1' },
        SCOPE,
      ),
      422,
      CODE_INVALID_REASON,
    )
    // The losing cart never gets a reservation row of its own; only the winner's remains.
    expect(tables.get(CodeReservation)).toHaveLength(1)
    expect(tables.get(CodeReservation)![0].cartId).toBe('other-cart')
  })

  it('moves the stale reservation onto this cart, rather than rejecting, when the per-customer unique index fires on an UNLIMITED-per-customer code', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SAVE10', usagePerCustomer: null })
    const service = new PromotionCodeService(fakeContainer())

    // Same race as above, but the code has NO per-customer limit — review finding: the
    // unique index has no `usagePerCustomer`-aware WHERE clause, so it fires regardless.
    // An unlimited code must not block an eligible customer; the stale row on the OTHER
    // cart moves onto this one instead, the same idempotent-extend treatment the
    // `(code_id, cart_id)` race gets. One-shot throw (mirrors the `(code_id, cart_id)`
    // race test above) — the recovery path's own `em.flush()` must succeed.
    let raced = false
    em.flushImpl = async () => {
      if (raced) return
      raced = true
      seedReservation(tables, { codeId: code.id, cartId: 'other-cart', customerId: 'cust-1' })
      const err = Object.assign(
        new Error('duplicate key value violates unique constraint "promotion_code_reservations_code_customer_unique"'),
        { code: '23505', constraint: 'promotion_code_reservations_code_customer_unique' },
      )
      throw err
    }

    const result = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'SAVE10', cartId: 'cart-1', customerId: 'cust-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, codeId: code.id, type: 'static' })
    expect(tables.get(CodeReservation)).toHaveLength(1)
    expect(tables.get(CodeReservation)![0].cartId).toBe('cart-1')
  })

  it('rejects a guest cart against a per-customer-limited code with the distinct named reason', async () => {
    const { em, tables } = createFakeEm()
    seedCode(tables, { code: 'LIMITED1', usagePerCustomer: 1 })
    const service = new PromotionCodeService(fakeContainer())

    await expectCrudError(
      service.reserveCode(
        em as unknown as import('@mikro-orm/postgresql').EntityManager,
        { codeString: 'LIMITED1', cartId: 'cart-1', customerId: null },
        SCOPE,
      ),
      422,
      CODE_REQUIRES_IDENTIFIED_CUSTOMER_REASON,
    )
  })

  it('counts a per-customer limit against CodeUsage rows plus every OTHER cart\'s active reservation (D-R4-8)', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'LIMITED1', usagePerCustomer: 2 })
    // One completed usage...
    seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-1' })
    // ...and one still-active reservation held by a DIFFERENT cart for the same customer.
    seedReservation(tables, { codeId: code.id, cartId: 'other-cart', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    // Total count (1 usage + 1 other-cart reservation) == limit (2) -> rejected.
    await expectCrudError(
      service.reserveCode(
        em as unknown as import('@mikro-orm/postgresql').EntityManager,
        { codeString: 'LIMITED1', cartId: 'this-cart', customerId: 'cust-1' },
        SCOPE,
      ),
      422,
      CODE_INVALID_REASON,
    )
  })

  it('does not count the reserving cart\'s own existing reservation against its per-customer limit', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'LIMITED1', usagePerCustomer: 1 })
    // This cart already holds a reservation for this code — re-reserving (idempotent
    // extend) must not be blocked by counting its own held reservation against itself.
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'LIMITED1', cartId: 'cart-1', customerId: 'cust-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, codeId: code.id, type: 'static' })
  })

  it.each([
    ['unknown code string', () => {}],
    ['an inactive static code', (tables: Map<Function, Row[]>) => seedCode(tables, { code: 'INACTIVE1', active: false })],
    [
      'an exhausted single-use static code',
      (tables: Map<Function, Row[]>) => seedCode(tables, { code: 'USEDONCE', usage: 'single', used: 1 }),
    ],
  ])('answers %s with the SAME uniform reason as every other "code does not work" case', async (_label, seed) => {
    const { em, tables } = createFakeEm()
    seed(tables)
    const service = new PromotionCodeService(fakeContainer())

    await expectCrudError(
      service.reserveCode(
        em as unknown as import('@mikro-orm/postgresql').EntityManager,
        { codeString: 'DOES-NOT-MATTER-FOR-UNKNOWN', cartId: 'cart-1', customerId: 'cust-1' },
        SCOPE,
      ),
      422,
      CODE_INVALID_REASON,
    )
  })
})

describe('PromotionCodeService.reserveCode — rate limiting', () => {
  it('fails closed (429) when the limiter is reachable and the budget is exhausted', async () => {
    const { em, tables } = createFakeEm()
    seedCode(tables, { code: 'SAVE10' })
    const limiter = { consume: async () => ({ allowed: false, remainingPoints: 0, msBeforeNext: 1000, consumedPoints: 21 }) }
    const service = new PromotionCodeService(fakeContainer(limiter))

    expect.assertions(2)
    try {
      await service.reserveCode(
        em as unknown as import('@mikro-orm/postgresql').EntityManager,
        { codeString: 'SAVE10', cartId: 'cart-1', customerId: null },
        SCOPE,
      )
    } catch (err) {
      expect(isCrudHttpError(err)).toBe(true)
      expect(isCrudHttpError(err) && err.status).toBe(429)
    }
  })

  it('fails open when no rate limiter is registered', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SAVE10' })
    const service = new PromotionCodeService(fakeContainer(undefined))

    const result = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'SAVE10', cartId: 'cart-1', customerId: null },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, codeId: code.id, type: 'static' })
  })

  it('fails open when the limiter throws', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SAVE10' })
    const limiter = { consume: async () => { throw new Error('backing store unreachable') } }
    const service = new PromotionCodeService(fakeContainer(limiter))

    const result = await service.reserveCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'SAVE10', cartId: 'cart-1', customerId: null },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, codeId: code.id, type: 'static' })
  })
})

describe('PromotionCodeService.validateCode', () => {
  it('returns { valid: false, reason } without creating a reservation', async () => {
    const { em, tables } = createFakeEm()
    seedCode(tables, { code: 'INACTIVE1', active: false })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.validateCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'INACTIVE1', cartId: 'cart-1', customerId: null },
      SCOPE,
    )

    expect(result).toEqual({ valid: false, reason: CODE_INVALID_REASON })
    expect(tables.get(CodeReservation) ?? []).toHaveLength(0)
  })

  it('returns { valid: true } for an eligible code', async () => {
    const { em, tables } = createFakeEm()
    seedCode(tables, { code: 'SAVE10' })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.validateCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeString: 'SAVE10', cartId: 'cart-1', customerId: null },
      SCOPE,
    )

    expect(result).toEqual({ valid: true })
  })
})

describe('PromotionCodeService.extendReservation', () => {
  it('bumps expiresAt by the TTL from now', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SAVE10' })
    const reservation = seedReservation(tables, {
      codeId: code.id,
      cartId: 'cart-1',
      expiresAt: new Date(Date.now() - 1000),
    })
    const service = new PromotionCodeService(fakeContainer())

    await service.extendReservation(em as unknown as import('@mikro-orm/postgresql').EntityManager, code.id, 'cart-1', SCOPE)

    expect((reservation.expiresAt as Date).getTime()).toBeGreaterThan(Date.now())
  })

  it('is a documented no-op when no matching reservation exists', async () => {
    const { em } = createFakeEm()
    const service = new PromotionCodeService(fakeContainer())

    await expect(
      service.extendReservation(em as unknown as import('@mikro-orm/postgresql').EntityManager, 'no-such-code', 'cart-1', SCOPE),
    ).resolves.toBeUndefined()
  })
})

describe('PromotionCodeService.useCode', () => {
  it.each(['unknown', 'missing-parent', 'different-parent', 'static-collision'])('rejects invalid dynamic resolver identity (%s) before replay or mutation', async (scenario) => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null })
    const voucher = seedGeneratedCode(tables, { codeId: code.id, code: 'VOUCHER1', active: true })
    const inputCodeId = scenario === 'different-parent' ? 'other-parent' : String(code.id)
    if (scenario === 'different-parent') seedCode(tables, { id: inputCodeId, type: 'dynamic', code: null })
    if (scenario === 'missing-parent') tables.set(Code, [])
    if (scenario === 'static-collision') seedCode(tables, { code: 'VOUCHER1' })
    seedCodeUsage(tables, { codeId: inputCodeId, generatedCodeId: String(voucher.id), cartId: 'cart-1', orderId: 'order-1' })
    const reads = jest.spyOn(em, 'findOne')
    const service = new PromotionCodeService(fakeContainer())

    await expectCrudError(service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: inputCodeId, codeString: scenario === 'unknown' ? 'UNKNOWN' : ' voucher1 ', cartId: 'cart-1', orderId: 'order-1', customerId: null, type: 'dynamic' },
      SCOPE,
    ), 422, CODE_INVALID_REASON)

    expect(reads.mock.calls.some(([entity]) => entity === CodeUsage)).toBe(false)
    expect(em.flushCalls).toBe(0)
    expect(voucher.active).toBe(true)
    expect(tables.get(CodeUsage)).toHaveLength(1)
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('replays a consumed generated voucher after its batch is soft-deleted without admitting a new use', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null })
    const voucher = seedGeneratedCode(tables, { codeId: code.id, code: 'VOUCHER1', active: true })
    const unused = seedGeneratedCode(tables, { codeId: code.id, code: 'UNUSED1', active: true })
    const service = new PromotionCodeService(fakeContainer())
    const typedEm = em as unknown as import('@mikro-orm/postgresql').EntityManager
    const input = { codeId: String(code.id), codeString: ' voucher1 ', cartId: 'cart-1', orderId: 'order-1', customerId: null, type: 'dynamic' as const }
    await service.useCode(typedEm, input, SCOPE)
    code.deletedAt = new Date()
    const flushes = em.flushCalls
    await expect(service.useCode(typedEm, input, SCOPE)).resolves.toEqual({ ok: true })
    expect(em.flushCalls).toBe(flushes)
    expect(tables.get(CodeUsage)).toHaveLength(1)
    expect(voucher.active).toBe(false)
    await expectCrudError(service.useCode(typedEm, { ...input, cartId: 'new-cart' }, SCOPE), 422, CODE_INVALID_REASON)
    await expectCrudError(service.useCode(typedEm, { ...input, codeString: 'UNUSED1', cartId: 'new-cart' }, SCOPE), 422, CODE_INVALID_REASON)
    expect(unused.active).toBe(true)
    expect(tables.get(CodeUsage)).toHaveLength(1)
  })

  it.each([undefined, 'order-1'])('consumes both vouchers from one batch on the same cart (order %s), and replays each once', async (orderId) => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null })
    const first = seedGeneratedCode(tables, { codeId: code.id, code: 'VOUCHER1', active: true })
    const second = seedGeneratedCode(tables, { codeId: code.id, code: 'VOUCHER2', active: true })
    const service = new PromotionCodeService(fakeContainer())
    const typedEm = em as unknown as import('@mikro-orm/postgresql').EntityManager
    const input = { codeId: String(code.id), cartId: 'cart-1', orderId, customerId: 'cust-1', type: 'dynamic' as const }

    await expect(service.useCode(typedEm, { ...input, codeString: 'VOUCHER1' }, SCOPE)).resolves.toEqual({ ok: true })
    expect(first.active).toBe(false)
    expect(second.active).toBe(true)
    await expect(service.useCode(typedEm, { ...input, codeString: 'VOUCHER2' }, SCOPE)).resolves.toEqual({ ok: true })
    expect(second.active).toBe(false)
    expect(tables.get(CodeUsage)?.map((usage) => usage.generatedCodeId)).toEqual([first.id, second.id])

    for (const codeString of [' voucher1 ', ' voucher2 ']) {
      await expect(service.useCode(typedEm, { ...input, codeString }, SCOPE)).resolves.toEqual({ ok: true })
    }
    expect(tables.get(CodeUsage)).toHaveLength(2)
    expect(code.used).toBe(0)
  })

  it.each([false, true])('distinguishes vouchers in the under-lock replay check (same voucher: %s)', async (sameVoucher) => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null })
    const first = seedGeneratedCode(tables, { codeId: code.id, code: 'VOUCHER1', active: true })
    const second = seedGeneratedCode(tables, { codeId: code.id, code: 'VOUCHER2', active: true })
    const service = new PromotionCodeService(fakeContainer())
    const originalFindOne = em.findOne.bind(em)
    let committed = false
    em.findOne = async (entity, where, options) => {
      if (entity === Code && options && !committed) {
        committed = true
        first.active = false
        seedCodeUsage(tables, { codeId: String(code.id), generatedCodeId: String(first.id), cartId: 'cart-1', orderId: 'order-1' })
      }
      return originalFindOne(entity, where, options)
    }

    await expect(service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: String(code.id), codeString: sameVoucher ? 'VOUCHER1' : 'VOUCHER2', cartId: 'cart-1', orderId: 'order-1', customerId: null, type: 'dynamic' },
      SCOPE,
    )).resolves.toEqual({ ok: true })
    expect(second.active).toBe(sameVoucher)
    expect(tables.get(CodeUsage)).toHaveLength(sameVoucher ? 1 : 2)
  })

  it('enforces the batch per-customer limit for a different voucher on the same cart', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, usagePerCustomer: 1 })
    seedGeneratedCode(tables, { codeId: code.id, code: 'VOUCHER1', active: true })
    const second = seedGeneratedCode(tables, { codeId: code.id, code: 'VOUCHER2', active: true })
    const service = new PromotionCodeService(fakeContainer())
    const typedEm = em as unknown as import('@mikro-orm/postgresql').EntityManager
    const input = { codeId: String(code.id), cartId: 'cart-1', customerId: 'cust-1', type: 'dynamic' as const }
    await service.useCode(typedEm, { ...input, codeString: 'VOUCHER1' }, SCOPE)

    await expectCrudError(service.useCode(typedEm, { ...input, codeString: 'VOUCHER2' }, SCOPE), 422, CODE_INVALID_REASON)
    expect(second.active).toBe(true)
    expect(tables.get(CodeUsage)).toHaveLength(1)
    await expect(service.useCode(typedEm, { ...input, codeString: 'VOUCHER1' }, SCOPE)).resolves.toEqual({ ok: true })
  })

  it('increments Code.used and deactivates a static code once exhausted, writes CodeUsage, deletes the reservation', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'USEDONCE', usage: 'single', used: 0 })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: code.id, codeString: 'USEDONCE', cartId: 'cart-1', customerId: 'cust-1', type: 'static' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true })
    expect(code.used).toBe(1)
    expect(code.active).toBe(false)
    expect(tables.get(CodeUsage)).toHaveLength(1)
    expect(tables.get(CodeUsage)![0]).toMatchObject({ codeId: code.id, customerId: 'cust-1', cartId: 'cart-1', orderId: null })
    expect(tables.get(CodeReservation)).toHaveLength(0)
  })

  it('records the caller-supplied orderId on the CodeUsage row when given (Release 5 C5 — checkout calls useCode after document creation)', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'USEDONCE', usage: 'single', used: 0 })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    await service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: code.id, codeString: 'USEDONCE', cartId: 'cart-1', orderId: 'order-1', customerId: 'cust-1', type: 'static' },
      SCOPE,
    )

    expect(tables.get(CodeUsage)![0]).toMatchObject({ cartId: 'cart-1', orderId: 'order-1', generatedCodeId: null })
  })

  it('records the specific GeneratedCode id on the CodeUsage row for a dynamic use', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, used: 0 })
    const generatedCode = seedGeneratedCode(tables, { codeId: code.id, code: 'DYNAMIC-ABC', active: true })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    await service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: code.id, codeString: 'DYNAMIC-ABC', cartId: 'cart-1', customerId: 'cust-1', type: 'dynamic' },
      SCOPE,
    )

    expect(tables.get(CodeUsage)![0]).toMatchObject({ generatedCodeId: generatedCode.id })
  })

  it('increments Code.used but keeps a multi-use code active while headroom remains', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 2 })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    await service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: code.id, codeString: 'MULTI5', cartId: 'cart-1', customerId: 'cust-1', type: 'static' },
      SCOPE,
    )

    expect(code.used).toBe(3)
    expect(code.active).toBe(true)
  })

  it('deactivates the specific GeneratedCode for a dynamic code without touching Code.used', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, used: 0 })
    const generatedCode = seedGeneratedCode(tables, { codeId: code.id, code: 'DYNAMIC-ABC', active: true })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    await service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: code.id, codeString: 'DYNAMIC-ABC', cartId: 'cart-1', customerId: 'cust-1', type: 'dynamic' },
      SCOPE,
    )

    expect(generatedCode.active).toBe(false)
    expect(code.used).toBe(0)
  })

  it('deactivates the specific GeneratedCode when the presented codeString is a different casing (QA F9 — direct lookup bypassing resolveCodeByString)', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, used: 0 })
    const generatedCode = seedGeneratedCode(tables, { codeId: code.id, code: 'DYNAMIC-ABC', active: true })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    await service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: code.id, codeString: 'dynamic-abc', cartId: 'cart-1', customerId: 'cust-1', type: 'dynamic' },
      SCOPE,
    )

    expect(generatedCode.active).toBe(false)
  })

  it('rejects a second use of an already-exhausted single-use code (row-lock re-check proxy for TC-PROM-022)', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'USEDONCE', usage: 'single', used: 0 })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-2', customerId: 'cust-2' })
    const service = new PromotionCodeService(fakeContainer())

    // First "transaction" wins.
    const first = await service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: code.id, codeString: 'USEDONCE', cartId: 'cart-1', customerId: 'cust-1', type: 'static' },
      SCOPE,
    )
    expect(first).toEqual({ ok: true })

    // Second "transaction" re-reads under (the fake's no-op) lock and observes the first
    // committed exhaustion — the exact decision a real row lock makes safe under genuine
    // concurrency.
    await expectCrudError(
      service.useCode(
        em as unknown as import('@mikro-orm/postgresql').EntityManager,
        { codeId: code.id, codeString: 'USEDONCE', cartId: 'cart-2', customerId: 'cust-2', type: 'static' },
        SCOPE,
      ),
      422,
      CODE_INVALID_REASON,
    )
    // The loser's own reservation is untouched — it never got to the delete phase.
    expect(tables.get(CodeReservation)).toHaveLength(1)
    expect(tables.get(CodeReservation)![0].cartId).toBe('cart-2')
  })

  it('rejects an unknown codeId with the uniform reason', async () => {
    const { em } = createFakeEm()
    const service = new PromotionCodeService(fakeContainer())

    await expectCrudError(
      service.useCode(
        em as unknown as import('@mikro-orm/postgresql').EntityManager,
        { codeId: 'no-such-code', codeString: 'X', cartId: 'cart-1', customerId: null, type: 'static' },
        SCOPE,
      ),
      422,
      CODE_INVALID_REASON,
    )
  })

  it('is idempotent on retry for the same (codeId, cartId, orderId) — checkout\'s recover-stuck-submits resumes continueOrderOutcome from scratch after a crash and must not double-consume a single-use code or wrongly fail/cancel an order whose code use already committed (C14 hardening)', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'USEDONCE', usage: 'single', used: 0 })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())
    const input = {
      codeId: code.id,
      codeString: 'USEDONCE',
      cartId: 'cart-1',
      orderId: 'order-1',
      customerId: 'cust-1',
      type: 'static' as const,
    }

    const first = await service.useCode(em as unknown as import('@mikro-orm/postgresql').EntityManager, input, SCOPE)
    expect(first).toEqual({ ok: true })
    expect(code.used).toBe(1)
    expect(code.active).toBe(false)
    expect(tables.get(CodeUsage)).toHaveLength(1)

    // A simulated process-kill-and-resume retry with the IDENTICAL input: must short-
    // circuit on the already-recorded CodeUsage rather than re-evaluate eligibility
    // (which would now see an exhausted, inactive code and wrongly fail) or
    // double-increment `used`.
    const retry = await service.useCode(em as unknown as import('@mikro-orm/postgresql').EntityManager, input, SCOPE)
    expect(retry).toEqual({ ok: true })
    expect(code.used).toBe(1)
    expect(tables.get(CodeUsage)).toHaveLength(1)
  })

  // Review finding (MAJOR): the fast-path idempotency check at the top of `useCode` runs
  // UNLOCKED, before the `Code` row's `PESSIMISTIC_WRITE` lock is acquired. Two
  // concurrent retries of the exact same `(codeId, cartId, orderId)` (the C14
  // crashed-submit-resume scenario covered above) could both pass that check before
  // either commits, then serialize on the lock and BOTH create a `CodeUsage` row /
  // increment `used` for what is really one use — unless the lock-acquisition phase
  // re-checks idempotency under the lock. This simulates that exact race: a concurrent
  // caller's commit (the usage row AND its `used` increment) lands in between this call's
  // own fast-path check (which ran first and saw nothing) and this call's `Code` row
  // lock being granted.
  it('does not double-consume when a concurrent caller commits the SAME use between the fast-path check and the Code lock', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 0 })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    const originalFindOne = em.findOne.bind(em)
    let codeLockAttempts = 0
    em.findOne = (async (entity: Function, where: Row, options?: unknown) => {
      if (entity === Code) {
        codeLockAttempts += 1
        if (codeLockAttempts === 1) {
          // The concurrent caller's own transaction, already committed: it incremented
          // `used` and recorded the usage row for the SAME (codeId, cartId, orderId).
          code.used = 1
          seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1' })
        }
      }
      return originalFindOne(entity, where, options)
    }) as FakeEm['findOne']

    const result = await service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: code.id, codeString: 'MULTI5', cartId: 'cart-1', orderId: 'order-1', customerId: 'cust-1', type: 'static' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true })
    // Must observe the concurrent commit and short-circuit — not create a second
    // CodeUsage row or double-increment `used`.
    expect(code.used).toBe(1)
    expect(tables.get(CodeUsage)).toHaveLength(1)
  })

  it('does not treat a reverted use as a prior use — a cart/order whose use was reverted can use the code again', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 1 })
    seedCodeUsage(tables, { codeId: code.id, cartId: 'cart-1', orderId: 'order-1', customerId: 'cust-1', revertedAt: new Date() })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.useCode(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { codeId: code.id, codeString: 'MULTI5', cartId: 'cart-1', orderId: 'order-1', customerId: 'cust-1', type: 'static' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true })
    expect(code.used).toBe(2)
    expect(tables.get(CodeUsage)).toHaveLength(2)
  })
})

// Review 6019683556 finding 3: the cache invalidation runs AFTER the redemption commits,
// so a crash or a transient cache error between the two leaves a stale record/list in
// the CRUD cache. The retry that follows must repair it, while leaving the ledger alone.
describe('PromotionCodeService — post-commit cache repair on replay', () => {
  const EM = (em: FakeEm) => em as unknown as import('@mikro-orm/postgresql').EntityManager

  function flakyCache(): { cache: CacheStrategy; failNext: () => void } {
    const inner = createMemoryStrategy()
    let failures = 0
    const cache: CacheStrategy = {
      ...inner,
      get: inner.get.bind(inner),
      set: inner.set.bind(inner),
      deleteByTags: async (tags: string[]) => {
        if (failures > 0) {
          failures -= 1
          throw new Error('[internal] cache unavailable')
        }
        return inner.deleteByTags(tags)
      },
    }
    return { cache, failNext: () => { failures += 1 } }
  }

  async function primeCodeCache(cache: CacheStrategy, codeId: string, snapshot: Row): Promise<void> {
    await runWithCacheTenant(TENANT, async () => {
      await cache.set('promotions-code-list', { items: [snapshot] }, { tags: buildCollectionTags('promotions.code', TENANT, [ORG]) })
      await cache.set(`promotions-code-${codeId}`, snapshot, { tags: [buildRecordTag('promotions.code', TENANT, codeId)] })
    })
  }

  async function readCodeCache(cache: CacheStrategy, codeId: string) {
    return runWithCacheTenant(TENANT, async () => ({
      list: await cache.get('promotions-code-list'),
      record: await cache.get(`promotions-code-${codeId}`),
    }))
  }

  it('useCode: a retry after the first invalidation failed clears the stale list/record without consuming the code again', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'ONCE', usage: 'single', used: 0 })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const { cache, failNext } = flakyCache()
    await primeCodeCache(cache, String(code.id), { id: code.id, used: 0, active: true })
    const service = new PromotionCodeService(fakeContainer(undefined, cache))
    const input = { codeId: String(code.id), codeString: 'ONCE', cartId: 'cart-1', orderId: 'order-1', customerId: 'cust-1', type: 'static' as const }

    failNext()
    await expect(service.useCode(EM(em), input, SCOPE)).rejects.toThrow('cache unavailable')
    expect(code.used).toBe(1)
    expect(code.active).toBe(false)
    expect(await readCodeCache(cache, String(code.id))).toEqual({
      list: { items: [{ id: code.id, used: 0, active: true }] },
      record: { id: code.id, used: 0, active: true },
    })

    await expect(service.useCode(EM(em), input, SCOPE)).resolves.toEqual({ ok: true })

    expect(await readCodeCache(cache, String(code.id))).toEqual({ list: null, record: null })
    expect(code.used).toBe(1)
    expect(tables.get(CodeUsage)).toHaveLength(1)
  })

  it('useCode: the under-lock replay also invalidates the cache', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 0 })
    const { cache } = flakyCache()
    await primeCodeCache(cache, String(code.id), { id: code.id, used: 0, active: true })
    const service = new PromotionCodeService(fakeContainer(undefined, cache))

    const originalFindOne = em.findOne.bind(em)
    let codeLookups = 0
    em.findOne = (async (entity: Function, where: Row, options?: unknown) => {
      if (entity === Code) {
        codeLookups += 1
        if (codeLookups === 1) {
          code.used = 1
          seedCodeUsage(tables, { codeId: String(code.id), customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1' })
        }
      }
      return originalFindOne(entity, where, options)
    }) as FakeEm['findOne']

    const result = await service.useCode(
      EM(em),
      { codeId: String(code.id), codeString: 'MULTI5', cartId: 'cart-1', orderId: 'order-1', customerId: 'cust-1', type: 'static' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true })
    expect(code.used).toBe(1)
    expect(await readCodeCache(cache, String(code.id))).toEqual({ list: null, record: null })
  })

  it('revertCodeUse: a redelivery after the first invalidation failed clears the stale list/record without reverting again', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'ONCE', usage: 'single', used: 1, active: false })
    seedCodeUsage(tables, { codeId: String(code.id), customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1' })
    const { cache, failNext } = flakyCache()
    await primeCodeCache(cache, String(code.id), { id: code.id, used: 1, active: false })
    const service = new PromotionCodeService(fakeContainer(undefined, cache))

    failNext()
    await expect(service.revertCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)).rejects.toThrow('cache unavailable')
    expect(code.used).toBe(0)
    expect(code.active).toBe(true)

    await expect(service.revertCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)).resolves.toEqual({ ok: true, revertedCount: 0 })

    expect(await readCodeCache(cache, String(code.id))).toEqual({ list: null, record: null })
    expect(code.used).toBe(0)
  })
  it('revertCodeUse: with a postCommit collector the invalidation waits for flush', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'ONCE', usage: 'single', used: 1, active: false })
    seedCodeUsage(tables, { codeId: String(code.id), customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1' })
    const { cache } = flakyCache()
    await primeCodeCache(cache, String(code.id), { id: code.id, used: 1, active: false })
    const service = new PromotionCodeService(fakeContainer(undefined, cache))
    const postCommit = createPostCommitEffects()

    await expect(
      service.revertCodeUse(EM(em), { orderId: 'order-1' }, SCOPE, { postCommit: postCommit.effects }),
    ).resolves.toEqual({ ok: true, revertedCount: 1 })
    expect(code.used).toBe(0)
    expect(await readCodeCache(cache, String(code.id))).toEqual({
      list: { items: [{ id: code.id, used: 1, active: false }] },
      record: { id: code.id, used: 1, active: false },
    })

    await postCommit.flush()

    expect(await readCodeCache(cache, String(code.id))).toEqual({ list: null, record: null })
  })
})

describe('PromotionCodeService.releaseCode', () => {
  it('deletes the reservation for its own (code, cart) pair only — never another cart\'s', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'SAVE10' })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const otherCartReservation = seedReservation(tables, { codeId: code.id, cartId: 'cart-2', customerId: 'cust-2' })
    const service = new PromotionCodeService(fakeContainer())

    await service.releaseCode(em as unknown as import('@mikro-orm/postgresql').EntityManager, code.id, 'cart-1', SCOPE)

    const remaining = tables.get(CodeReservation) ?? []
    expect(remaining).toHaveLength(1)
    expect(remaining[0].id).toBe(otherCartReservation.id)
  })

  it('is a no-op when no matching reservation exists', async () => {
    const { em } = createFakeEm()
    const service = new PromotionCodeService(fakeContainer())

    await expect(
      service.releaseCode(em as unknown as import('@mikro-orm/postgresql').EntityManager, 'no-such-code', 'cart-1', SCOPE),
    ).resolves.toBeUndefined()
  })
})

describe('PromotionCodeService.revertCodeUse', () => {
  it('frees the per-customer quota: after a revert the same customer can reserve and use a usagePerCustomer: 1 code again', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'ONEPERCUST', usage: 'multiple', usageAmount: 5, used: 0, usagePerCustomer: 1 })
    seedReservation(tables, { codeId: code.id, cartId: 'cart-1', customerId: 'cust-1' })
    const service = new PromotionCodeService(fakeContainer())
    const typedEm = em as unknown as import('@mikro-orm/postgresql').EntityManager

    await service.useCode(
      typedEm,
      { codeId: code.id, codeString: 'ONEPERCUST', cartId: 'cart-1', orderId: 'order-1', customerId: 'cust-1', type: 'static' },
      SCOPE,
    )
    await expectCrudError(
      service.reserveCode(typedEm, { codeString: 'ONEPERCUST', cartId: 'cart-2', customerId: 'cust-1' }, SCOPE),
      422,
      CODE_INVALID_REASON,
    )

    await service.revertCodeUse(typedEm, { orderId: 'order-1' }, SCOPE)

    await service.reserveCode(typedEm, { codeString: 'ONEPERCUST', cartId: 'cart-2', customerId: 'cust-1' }, SCOPE)
    const result = await service.useCode(
      typedEm,
      { codeId: code.id, codeString: 'ONEPERCUST', cartId: 'cart-2', orderId: 'order-2', customerId: 'cust-1', type: 'static' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true })
    expect(code.used).toBe(1)
    expect(tables.get(CodeUsage)).toHaveLength(2)
  })

  it('rejects when neither cartId nor orderId is given', async () => {
    const { em } = createFakeEm()
    const service = new PromotionCodeService(fakeContainer())

    await expectCrudError(
      service.revertCodeUse(em as unknown as import('@mikro-orm/postgresql').EntityManager, {}, SCOPE),
      400,
      '[internal] revertCodeUse requires a cartId or an orderId',
    )
  })

  it('decrements Code.used, reactivates it, and marks the CodeUsage row reverted — found by orderId', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'USEDONCE', usage: 'single', used: 1, active: false })
    const usage = seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1' })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { orderId: 'order-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, revertedCount: 1 })
    expect(code.used).toBe(0)
    expect(code.active).toBe(true)
    expect(usage.revertedAt).not.toBeNull()
  })

  it('finds the row by cartId when no orderId is known yet', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 3, active: true })
    const usage = seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-1', cartId: 'cart-1', orderId: null })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { cartId: 'cart-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, revertedCount: 1 })
    expect(code.used).toBe(2)
    expect(code.active).toBe(true)
    expect(usage.revertedAt).not.toBeNull()
  })

  it('reactivates a multi-use code once the decrement gives it headroom again, even while another order still holds a use', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI2', usage: 'multiple', usageAmount: 2, used: 2, active: false })
    seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1' })
    seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-2', cartId: 'cart-2', orderId: 'order-2' })
    const service = new PromotionCodeService(fakeContainer())

    await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { orderId: 'order-1' },
      SCOPE,
    )

    // One of two uses reverted: used drops to 1, but the code has `usageAmount: 2` so
    // `hasRemainingGlobalUses` is true again and the code reactivates — this is the
    // correct inverse of `useCode`'s own flip, not a bug: a 2-use code with 1 used has
    // headroom. The deliberately-inactive-on-full-exhaustion case is covered by the
    // single-use test above.
    expect(code.used).toBe(1)
    expect(code.active).toBe(true)
  })

  // Review finding (MEDIUM): a code an admin deliberately deactivated while it still had
  // headroom left (not exhausted) must stay deactivated through a revert of some OTHER
  // usage on it — the old logic reactivated purely on `hasRemainingGlobalUses` being true
  // after the decrement, with no regard for WHY the code was inactive.
  it('does not reactivate a code an admin deactivated while it still had headroom (never exhausted)', async () => {
    const { em, tables } = createFakeEm()
    // usageAmount: 5, used: 2 — nowhere near exhausted (`hasRemainingGlobalUses` is
    // already true), yet `active: false`: this can only be an admin's deliberate choice.
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 2, active: false })
    seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1' })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { orderId: 'order-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, revertedCount: 1 })
    expect(code.used).toBe(1)
    expect(code.active).toBe(false)
  })

  // Review finding (MAJOR): the lookup feeding this loop (`em.find(CodeUsage, { revertedAt:
  // null, ... })`) is unlocked — if the order-cancelled subscriber and checkout's own
  // compensation path both call `revertCodeUse` for the same order concurrently, both
  // could read the SAME still-unreverted row before either commits its own revert,
  // decrementing `used` twice for one redemption. The fix re-fetches each row under
  // `PESSIMISTIC_WRITE`, re-checking `revertedAt: null` — a concurrent caller's commit
  // landing in that window must be observed and skipped, not double-applied.
  it('does not double-decrement when a concurrent caller already reverted the SAME usage row between the lookup and the row lock', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 2 })
    const usage = seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1' })
    const service = new PromotionCodeService(fakeContainer())

    const originalFindOne = em.findOne.bind(em)
    let usageLockAttempts = 0
    em.findOne = (async (entity: Function, where: Row, options?: unknown) => {
      if (entity === CodeUsage && (options as { lockMode?: unknown } | undefined)?.lockMode) {
        usageLockAttempts += 1
        if (usageLockAttempts === 1) {
          // A concurrent caller's revert, already committed: it decremented `used` and
          // marked the usage row reverted for this EXACT row, between the unlocked
          // lookup above and this lock being granted.
          code.used = 1
          usage.revertedAt = new Date()
        }
      }
      return originalFindOne(entity, where, options)
    }) as FakeEm['findOne']

    const result = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { orderId: 'order-1' },
      SCOPE,
    )

    // The row this call matched is already reverted by the time its lock is granted —
    // skipped, never double-decremented and never double-counted.
    expect(result).toEqual({ ok: true, revertedCount: 0 })
    expect(code.used).toBe(1)
  })

  it('locks every parent Code in ascending id order before any usage row, so overlapping cart/order reversals cannot deadlock', async () => {
    const { em, tables } = createFakeEm()
    const first = seedCode(tables, { id: 'code-b', code: 'MULTIB', usage: 'multiple', usageAmount: 5, used: 2 })
    const second = seedCode(tables, { id: 'code-a', code: 'MULTIA', usage: 'multiple', usageAmount: 5, used: 1 })
    seedCodeUsage(tables, { codeId: String(first.id), cartId: 'cart-1', orderId: 'order-1' })
    seedCodeUsage(tables, { codeId: String(second.id), cartId: 'cart-1', orderId: 'order-2' })
    seedCodeUsage(tables, { codeId: String(first.id), cartId: 'cart-1', orderId: 'order-2' })
    const service = new PromotionCodeService(fakeContainer())

    const lockSequence: string[] = []
    const originalFindOne = em.findOne.bind(em)
    em.findOne = (async (entity: Function, where: Row, options?: unknown) => {
      if ((options as { lockMode?: unknown } | undefined)?.lockMode) {
        lockSequence.push(entity === Code ? `code:${String(where.id)}` : entity === CodeUsage ? 'usage' : 'other')
      }
      return originalFindOne(entity, where, options)
    }) as FakeEm['findOne']

    const result = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { cartId: 'cart-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, revertedCount: 3 })
    expect(lockSequence).toEqual(['code:code-a', 'code:code-b', 'usage', 'usage', 'usage'])
    expect(first.used).toBe(0)
    expect(second.used).toBe(0)
  })

  it('reactivates the specific GeneratedCode for a dynamic use, without touching the parent Code.used', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, used: 0 })
    const generatedCode = seedGeneratedCode(tables, { codeId: code.id, code: 'DYNAMIC-ABC', active: false })
    const usage = seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1', generatedCodeId: generatedCode.id })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { orderId: 'order-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, revertedCount: 1 })
    expect(generatedCode.active).toBe(true)
    expect(code.used).toBe(0)
    expect(usage.revertedAt).not.toBeNull()
  })

  it('is idempotent on redelivery — a second call for the same order reverts nothing further', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'USEDONCE', usage: 'single', used: 1, active: false })
    seedCodeUsage(tables, { codeId: code.id, customerId: 'cust-1', cartId: 'cart-1', orderId: 'order-1' })
    const service = new PromotionCodeService(fakeContainer())

    const first = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { orderId: 'order-1' },
      SCOPE,
    )
    const second = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { orderId: 'order-1' },
      SCOPE,
    )

    expect(first).toEqual({ ok: true, revertedCount: 1 })
    expect(second).toEqual({ ok: true, revertedCount: 0 })
    expect(code.used).toBe(0)
  })

  it('is a no-op when no matching unreverted CodeUsage row exists', async () => {
    const { em } = createFakeEm()
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { orderId: 'no-such-order' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, revertedCount: 0 })
  })

  it('never reverts another tenant\'s usage row, even on an id collision', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'USEDONCE', usage: 'single', used: 1, active: false })
    // Same orderId, a DIFFERENT tenant/organization — the exact id-collision scenario
    // tenant isolation must defend against.
    const otherTenantUsage = seedCodeUsage(tables, {
      codeId: code.id,
      customerId: 'cust-x',
      cartId: 'cart-1',
      orderId: 'order-1',
      tenantId: 'tenant-2',
      organizationId: 'org-2',
    })
    const service = new PromotionCodeService(fakeContainer())

    const result = await service.revertCodeUse(
      em as unknown as import('@mikro-orm/postgresql').EntityManager,
      { orderId: 'order-1' },
      SCOPE,
    )

    expect(result).toEqual({ ok: true, revertedCount: 0 })
    expect(otherTenantUsage.revertedAt).toBeNull()
    expect(code.used).toBe(1)
    expect(code.active).toBe(false)
  })
})

describe('PromotionCodeService.reinstateCodeUse', () => {
  const EM = (em: FakeEm) => em as unknown as import('@mikro-orm/postgresql').EntityManager
  const REVERTED_AT = new Date('2026-12-01T00:00:00.000Z')

  beforeEach(() => {
    emitPromotionsEvent.mockClear()
  })

  function exhaustedEmits(): unknown[] {
    return emitPromotionsEvent.mock.calls.filter(([id]) => id === 'promotions.code.exhausted').map(([, payload]) => payload)
  }

  it('re-applies the static flip: increments Code.used, deactivates it at the cap, clears revertedAt', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'ONCE', usage: 'single', used: 0, active: true })
    const usage = seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1', revertedAt: REVERTED_AT })

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 0 })
    expect(code.used).toBe(1)
    expect(code.active).toBe(false)
    expect(usage.revertedAt).toBeNull()
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('keeps a multi-use code active while headroom remains', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 1 })
    seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1', revertedAt: REVERTED_AT })

    await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(code.used).toBe(2)
    expect(code.active).toBe(true)
  })

  it('deactivates the specific GeneratedCode again for a dynamic use, without touching Code.used', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, used: 0 })
    const generatedCode = seedGeneratedCode(tables, { codeId: code.id as string, code: 'DYNAMIC-ABC', active: true })
    const usage = seedCodeUsage(tables, {
      codeId: code.id as string,
      orderId: 'order-1',
      generatedCodeId: generatedCode.id as string,
      revertedAt: REVERTED_AT,
    })

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 0 })
    expect(generatedCode.active).toBe(false)
    expect(code.used).toBe(0)
    expect(usage.revertedAt).toBeNull()
  })

  it('refuses a generated code another order claimed meanwhile and emits code.exhausted with the parent code name', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null })
    const generatedCode = seedGeneratedCode(tables, { codeId: code.id as string, code: 'DYNAMIC-ABC', active: false })
    seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-2', generatedCodeId: generatedCode.id as string })
    const usage = seedCodeUsage(tables, {
      codeId: code.id as string,
      orderId: 'order-1',
      generatedCodeId: generatedCode.id as string,
      revertedAt: REVERTED_AT,
    })

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 1 })
    expect(usage.revertedAt).toBe(REVERTED_AT)
    expect(generatedCode.active).toBe(false)
    expect(exhaustedEmits()).toEqual([
      {
        organizationId: ORG,
        tenantId: TENANT,
        codeId: code.id,
        codeName: 'Test code',
        orderId: 'order-1',
        generatedCodeId: generatedCode.id,
        reason: 'generated_code_claimed',
      },
    ])
  })

  it('reinstates a voucher left inactive by deleting its parent code, since no other use holds it (D-R5-PR9)', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, deletedAt: new Date() })
    const generatedCode = seedGeneratedCode(tables, { codeId: code.id as string, code: 'DYNAMIC-DEL', active: false })
    const usage = seedCodeUsage(tables, {
      codeId: code.id as string,
      orderId: 'order-1',
      generatedCodeId: generatedCode.id as string,
      revertedAt: REVERTED_AT,
    })

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 0 })
    expect(usage.revertedAt).toBeNull()
    expect(generatedCode.active).toBe(false)
    expect(exhaustedEmits()).toEqual([])
  })

  it('refuses a static code with no global use left and leaves its counter alone', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'ONCE', usage: 'single', used: 1, active: false })
    seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-2' })
    const usage = seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1', revertedAt: REVERTED_AT })

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 1 })
    expect(usage.revertedAt).toBe(REVERTED_AT)
    expect(code.used).toBe(1)
    expect(exhaustedEmits()).toEqual([
      expect.objectContaining({ codeId: code.id, codeName: 'Test code', orderId: 'order-1', generatedCodeId: null, reason: 'code_cap_exceeded' }),
    ])
  })

  it('counts the uses it already reinstated in this call against the cap', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'TWICE', usage: 'multiple', usageAmount: 2, used: 1 })
    const first = seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1', cartId: 'cart-a', revertedAt: REVERTED_AT })
    const second = seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1', cartId: 'cart-b', revertedAt: REVERTED_AT })
    const [lower, higher] = String(first.id) < String(second.id) ? [first, second] : [second, first]

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 1 })
    expect(code.used).toBe(2)
    expect(code.active).toBe(false)
    expect(lower.revertedAt).toBeNull()
    expect(higher.revertedAt).toBe(REVERTED_AT)
  })

  it('does not re-check the per-customer limit or an admin deactivation since the original use', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'PERCUST', usage: 'multiple', usageAmount: 10, used: 1, usagePerCustomer: 1, active: false })
    seedCodeUsage(tables, { codeId: code.id as string, customerId: 'cust-1', orderId: 'order-2' })
    const usage = seedCodeUsage(tables, { codeId: code.id as string, customerId: 'cust-1', orderId: 'order-1', revertedAt: REVERTED_AT })

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 0 })
    expect(usage.revertedAt).toBeNull()
    expect(code.used).toBe(2)
    expect(code.active).toBe(false)
  })

  it('skips a row another caller reinstated between the lookup and the row lock, without counting a refusal', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'ONCE', usage: 'single', used: 0 })
    const usage = seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1', revertedAt: REVERTED_AT })
    const originalFind = em.find.bind(em)
    em.find = (async (entity: Function, where: Row, options?: unknown) => {
      if (entity === CodeUsage && (options as { lockMode?: unknown } | undefined)?.lockMode) {
        usage.revertedAt = null
        code.used = 1
      }
      return originalFind(entity, where, options)
    }) as FakeEm['find']

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 0 })
    expect(code.used).toBe(1)
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('locks the parent Codes, then the usage rows, then the GeneratedCodes, each in one ordered query', async () => {
    const { em, tables } = createFakeEm()
    const staticCode = seedCode(tables, { id: 'code-b', code: 'MULTIB', usage: 'multiple', usageAmount: 5 })
    const dynamicCode = seedCode(tables, { id: 'code-a', type: 'dynamic', code: null })
    const generatedCode = seedGeneratedCode(tables, { id: 'generated-1', codeId: 'code-a', active: true })
    seedCodeUsage(tables, { codeId: String(staticCode.id), orderId: 'order-1', revertedAt: REVERTED_AT })
    seedCodeUsage(tables, { codeId: String(dynamicCode.id), orderId: 'order-1', generatedCodeId: String(generatedCode.id), revertedAt: REVERTED_AT })
    const lockedReads: Array<{ entity: string; options: unknown }> = []
    const originalFind = em.find.bind(em)
    const individualReads = jest.spyOn(em, 'findOne')
    em.find = (async (entity: Function, where: Row, options?: unknown) => {
      if ((options as { lockMode?: unknown } | undefined)?.lockMode) lockedReads.push({ entity: entity.name, options })
      return originalFind(entity, where, options)
    }) as FakeEm['find']

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 2, blockedCount: 0 })
    expect(lockedReads).toEqual([
      { entity: 'Code', options: { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' } } },
      { entity: 'CodeUsage', options: { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true } },
      { entity: 'GeneratedCode', options: { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' } } },
    ])
    expect(individualReads).not.toHaveBeenCalled()
    expect(generatedCode.active).toBe(false)
    expect(staticCode.used).toBe(1)
  })

  it('invalidates the code cache again on a redelivery that finds nothing reverted', async () => {
    const { em, tables } = createFakeEm()
    const cache = createMemoryStrategy()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 1 })
    seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1' })
    await runWithCacheTenant(TENANT, () =>
      cache.set(`promotions-code-${String(code.id)}`, { used: 0 }, { tags: [buildRecordTag('promotions.code', TENANT, String(code.id))] }),
    )

    const result = await new PromotionCodeService(fakeContainer(undefined, cache)).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 0 })
    expect(code.used).toBe(1)
    expect(await runWithCacheTenant(TENANT, () => cache.get(`promotions-code-${String(code.id)}`))).toBeNull()
  })

  it("never reinstates another tenant's or organization's reverted row on the same order id", async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 0 })
    const otherTenant = seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1', tenantId: 'tenant-2', organizationId: 'org-2', revertedAt: REVERTED_AT })
    const otherOrganization = seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1', organizationId: 'org-2', revertedAt: REVERTED_AT })

    const result = await new PromotionCodeService(fakeContainer()).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(result).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 0 })
    expect(otherTenant.revertedAt).toBe(REVERTED_AT)
    expect(otherOrganization.revertedAt).toBe(REVERTED_AT)
    expect(code.used).toBe(0)
  })

  it('is a no-op on redelivery once the use is live again', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 0 })
    seedCodeUsage(tables, { codeId: code.id as string, orderId: 'order-1', revertedAt: REVERTED_AT })
    const service = new PromotionCodeService(fakeContainer())

    await service.reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)
    const second = await service.reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE)

    expect(second).toEqual({ ok: true, reinstatedCount: 0, blockedCount: 0 })
    expect(code.used).toBe(1)
  })

  it('with a postCommit collector the cache invalidation and the code.exhausted emit wait for flush', async () => {
    const { em, tables } = createFakeEm()
    const cache = createMemoryStrategy()
    const open = seedCode(tables, { code: 'MULTI5', usage: 'multiple', usageAmount: 5, used: 0 })
    const capped = seedCode(tables, { code: 'ONCE', usage: 'single', used: 1, active: false })
    seedCodeUsage(tables, { codeId: open.id as string, orderId: 'order-1', revertedAt: REVERTED_AT })
    seedCodeUsage(tables, { codeId: capped.id as string, orderId: 'order-1', revertedAt: REVERTED_AT })
    await runWithCacheTenant(TENANT, () =>
      cache.set(`promotions-code-${String(open.id)}`, { used: 0 }, { tags: [buildRecordTag('promotions.code', TENANT, String(open.id))] }),
    )
    const postCommit = createPostCommitEffects()

    const result = await new PromotionCodeService(fakeContainer(undefined, cache)).reinstateCodeUse(EM(em), { orderId: 'order-1' }, SCOPE, {
      postCommit: postCommit.effects,
    })

    expect(result).toEqual({ ok: true, reinstatedCount: 1, blockedCount: 1 })
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
    expect(await runWithCacheTenant(TENANT, () => cache.get(`promotions-code-${String(open.id)}`))).toEqual({ used: 0 })

    await postCommit.flush()

    expect(exhaustedEmits()).toEqual([expect.objectContaining({ codeId: capped.id, reason: 'code_cap_exceeded' })])
    expect(await runWithCacheTenant(TENANT, () => cache.get(`promotions-code-${String(open.id)}`))).toBeNull()
  })
})
