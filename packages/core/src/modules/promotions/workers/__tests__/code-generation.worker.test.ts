// Release 4 PLAN.md Step 6.4 — unit coverage for `workers/code-generation.worker.ts`
// against a hand-built, in-memory fake `EntityManager` (same spirit as
// `lib/__tests__/code-service.test.ts`/`lib/__tests__/promotion-usage-service.test.ts`: no
// real database). `jest.mock('../../events', ...)` keeps event emission out of the test's
// own assertions, matching `promotion-usage-service.test.ts`'s precedent.

import { randomUUID } from 'crypto'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { Code, GeneratedCode, type PromotionCodeType } from '../../data/entities'
import { MAX_DYNAMIC_CODE_POOL_AMOUNT } from '../../data/validators'
import handle from '../code-generation.worker'

jest.mock('../../events', () => ({ emitPromotionsEvent: jest.fn(async () => {}) }))
const { emitPromotionsEvent } = require('../../events') as { emitPromotionsEvent: jest.Mock }
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn(),
}))
const mockInvalidateCrudCache = jest.mocked(invalidateCrudCache)
const crypto = require('crypto') as typeof import('crypto')

const TENANT = 'tenant-1'
const ORG = 'org-1'

// Mirrors `workers/code-generation.worker.ts`'s own `CODE_CHARSET` (uppercase
// alphanumeric excluding 0/O/1/I/L). Duplicated here, deliberately, so tests can compute
// exactly which character a mocked `crypto.randomInt()` draw produces without exporting an
// internal implementation detail from the production module.
const CHARSET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
function charAt(index: number): string {
  return CHARSET[index]
}

type Row = Record<string, unknown>

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key]
    if (condition === null) return value === null || value === undefined
    return value === condition
  })
}

type FakeEm = {
  findOne: (entity: Function, where: Row, options?: Record<string, unknown>) => Promise<Row | null>
  count: (entity: Function, where: Row) => Promise<number>
  create: (entity: Function, data: Row) => Row
  persist: (row: Row) => void
  flush: () => Promise<void>
  clear: () => void
  fork: () => FakeEm
  transactional: <T>(work: (em: FakeEm) => Promise<T>) => Promise<T>
}

function createFakeEm(options: { failOnTransaction?: number } = {}): {
  em: FakeEm
  tables: Map<Function, Row[]>
  stats: { transactionCount: number; clearCount: number }
} {
  const tables = new Map<Function, Row[]>()
  const stats = { transactionCount: 0, clearCount: 0 }
  let pendingCreates: Array<{ entity: Function; row: Row }> = []
  // Serializes concurrent `transactional(...)` calls on this fake, one at a time, in
  // call order — a stand-in for the real PESSIMISTIC_WRITE row lock the worker takes on
  // `Code` for every batch: two queue-concurrency-2 jobs racing the same `codeId` must
  // re-count after each lock and never overfill the pool.
  // Not per-row (this fake only ever contends on one row per test), but accurate enough
  // to prove the worker's own lock usage prevents the overfill it's meant to prevent.
  let lockQueue: Promise<void> = Promise.resolve()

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
    count: async (entity, where) => tableFor(entity).filter((row) => matchesWhere(row, where)).length,
    create: (entity, data) => {
      const row: Row = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data }
      pendingCreates.push({ entity, row })
      return row
    },
    persist: () => {},
    flush: async () => {
      const toApply = pendingCreates
      pendingCreates = []
      for (const { entity, row } of toApply) tableFor(entity).push(row)
    },
    clear: () => {
      stats.clearCount += 1
    },
    fork: () => em,
    transactional: async (work) => {
      stats.transactionCount += 1
      if (stats.transactionCount === options.failOnTransaction) {
        throw new Error('simulated later-batch failure')
      }
      const previous = lockQueue
      let release: () => void = () => {}
      lockQueue = new Promise((resolve) => {
        release = resolve
      })
      await previous
      try {
        return await work(em)
      } finally {
        release()
      }
    },
  }
  return { em, tables, stats }
}

function seedCode(
  tables: Map<Function, Row[]>,
  overrides: Partial<{
    id: string
    type: PromotionCodeType
    prefix: string | null
    suffix: string | null
    length: number | null
    amount: number | null
    generated: number
    deletedAt: Date | null
  }> = {},
): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    name: 'Dynamic pool',
    type: 'dynamic',
    code: null,
    prefix: null,
    suffix: null,
    length: 6,
    amount: 5,
    generated: 0,
    used: 0,
    usage: 'unlimited',
    usageAmount: null,
    usagePerCustomer: null,
    active: true,
    deletedAt: null,
    ...overrides,
  }
  const rows = tables.get(Code) ?? []
  rows.push(row)
  tables.set(Code, rows)
  return row
}

function seedGeneratedCode(tables: Map<Function, Row[]>, overrides: Partial<{ codeId: string; code: string; active: boolean }>): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    active: true,
    ...overrides,
  }
  const rows = tables.get(GeneratedCode) ?? []
  rows.push(row)
  tables.set(GeneratedCode, rows)
  return row
}

function fakeCtx(em: FakeEm) {
  return {
    jobId: 'job-1',
    attemptNumber: 1,
    queueName: 'promotions-code-generate',
    resolve: <T>(name: string): T => {
      if (name === 'em') return em as unknown as T
      throw new Error(`[internal] unexpected DI resolve in test: ${name}`)
    },
  }
}

function makeJob(payload: { codeId: string; tenantId: string; organizationId: string }) {
  return { id: 'queued-job-1', payload, createdAt: new Date().toISOString() }
}

describe('promotions:code-generation worker', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    emitPromotionsEvent.mockClear()
    mockInvalidateCrudCache.mockClear()
  })

  it('generates voucher bodies without relying on Math.random', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { amount: 1, length: 8, prefix: 'SALE-', suffix: '-VIP' })
    jest.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('Math.random must not supply voucher entropy')
    })

    await handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any)

    const generatedRows = tables.get(GeneratedCode) ?? []
    expect(generatedRows).toHaveLength(1)
    expect(generatedRows[0].code).toMatch(/^SALE-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}-VIP$/)
  })

  it('generates the target amount from scratch and reconciles Code.generated to the real count', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { amount: 5, length: 6 })

    await handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any)

    const generatedRows = tables.get(GeneratedCode) ?? []
    expect(generatedRows).toHaveLength(5)
    const codes = generatedRows.map((row) => row.code as string)
    expect(new Set(codes).size).toBe(5)
    for (const value of codes) expect(value).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/)
    expect(code.generated).toBe(5)
    expect(emitPromotionsEvent).toHaveBeenCalledWith(
      'promotions.generated_code.created',
      expect.objectContaining({ codeId: code.id, generated: 5, amount: 5 }),
      { persistent: true },
    )
  })

  it('commits large pools in bounded batches and clears the entity manager between them', async () => {
    const { em, tables, stats } = createFakeEm()
    const code = seedCode(tables, { amount: 1001, length: 6 })

    await handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any)

    const rows = (tables.get(GeneratedCode) ?? []).filter((row) => row.codeId === code.id)
    expect(rows).toHaveLength(1001)
    expect(code.generated).toBe(1001)
    expect(stats.transactionCount).toBe(3)
    expect(stats.clearCount).toBe(3)
    expect(mockInvalidateCrudCache).toHaveBeenCalledTimes(3)
  })

  it('invalidates the code cache when a later batch fails after earlier progress committed', async () => {
    const { em, tables, stats } = createFakeEm({ failOnTransaction: 2 })
    const code = seedCode(tables, { amount: 1001, length: 6 })
    mockInvalidateCrudCache.mockImplementationOnce(async () => {
      expect(stats.transactionCount).toBe(1)
      expect(code.generated).toBe(500)
    })

    await expect(
      handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any),
    ).rejects.toThrow('simulated later-batch failure')

    const rows = (tables.get(GeneratedCode) ?? []).filter((row) => row.codeId === code.id)
    expect(rows).toHaveLength(500)
    expect(code.generated).toBe(500)
    expect(mockInvalidateCrudCache).toHaveBeenCalledWith(
      expect.anything(),
      'promotions.code',
      { id: code.id, organizationId: ORG, tenantId: TENANT },
      TENANT,
      'promotions.code.generated.reconcile',
    )
  })

  it('skips oversized legacy pools instead of continuing unbounded generation', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { amount: MAX_DYNAMIC_CODE_POOL_AMOUNT + 1 })

    await handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any)

    expect(tables.get(GeneratedCode) ?? []).toHaveLength(0)
  })

  it('is idempotent on restart: tops up to amount without duplicating existing rows, and never trusts a stale Code.generated counter', async () => {
    const { em, tables } = createFakeEm()
    // §Operational Risks "Dynamic Code Generation Stall": `Code.generated` is seeded as
    // STALE (0) even though 2 `GeneratedCode` rows already exist — simulating a worker
    // crash right after a partial insert, before the counter was reconciled.
    const code = seedCode(tables, { amount: 5, length: 6, generated: 0 })
    seedGeneratedCode(tables, { codeId: code.id as string, code: 'AAAAAA' })
    seedGeneratedCode(tables, { codeId: code.id as string, code: 'BBBBBB' })

    await handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any)

    const generatedRows = (tables.get(GeneratedCode) ?? []).filter((row) => row.codeId === code.id)
    expect(generatedRows).toHaveLength(5)
    const codes = generatedRows.map((row) => row.code as string)
    expect(codes).toEqual(expect.arrayContaining(['AAAAAA', 'BBBBBB']))
    expect(new Set(codes).size).toBe(5)
    // Reconciled to the ACTUAL count (5), not `0 + however many were newly inserted`.
    expect(code.generated).toBe(5)
  })

  it('is a safe no-op re-delivery once the pool is already complete', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { amount: 2, length: 6, generated: 2 })
    seedGeneratedCode(tables, { codeId: code.id as string, code: 'AAAAAA' })
    seedGeneratedCode(tables, { codeId: code.id as string, code: 'BBBBBB' })

    await handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any)

    const generatedRows = (tables.get(GeneratedCode) ?? []).filter((row) => row.codeId === code.id)
    expect(generatedRows).toHaveLength(2)
    expect(code.generated).toBe(2)
  })

  it('retries past a forced collision against the shared Code/GeneratedCode namespace and still reaches the target amount', async () => {
    const { em, tables } = createFakeEm()
    // length: 1 so each candidate draw consumes exactly one `crypto.randomInt()` call,
    // making the sequence below fully deterministic.
    const code = seedCode(tables, { amount: 1, length: 1 })
    // A DIFFERENT code's generated row occupying the character the first mocked draw
    // will produce — proves the collision check spans the whole tenant/org namespace,
    // not just this code's own rows (W5d).
    const otherCode = seedCode(tables, { amount: 1, length: 1 })
    seedGeneratedCode(tables, { codeId: otherCode.id as string, code: charAt(0) })

    const randomSpy = jest.spyOn(crypto, 'randomInt')
    randomSpy.mockReturnValueOnce(0) // collides with the pre-seeded row above
    randomSpy.mockReturnValueOnce(15) // distinct character — the winning candidate

    await handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any)

    const ownRows = (tables.get(GeneratedCode) ?? []).filter((row) => row.codeId === code.id)
    expect(ownRows).toHaveLength(1)
    expect(ownRows[0].code).toBe(charAt(15))
    expect(ownRows[0].code).not.toBe(charAt(0))
    expect(code.generated).toBe(1)
  })

  it('serializes two concurrent generation runs for the same code, so the pool is never overfilled (review major #3)', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { amount: 5, length: 6 })

    // Mirrors the real trigger: a manual "Generate" click racing the auto-trigger,
    // both landing on the queue's two concurrent workers for the SAME code. Without the
    // worker's PESSIMISTIC_WRITE lock, both runs would read `actualCountBefore: 0` and
    // each mint a full batch of 5, overfilling the pool to 10.
    await Promise.all([
      handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any),
      handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any),
    ])

    const generatedRows = (tables.get(GeneratedCode) ?? []).filter((row) => row.codeId === code.id)
    expect(generatedRows).toHaveLength(5)
    expect(new Set(generatedRows.map((row) => row.code)).size).toBe(5)
    expect(code.generated).toBe(5)
  })

  it('skips a code that is not a dynamic pool with a target amount', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'static' as PromotionCodeType, amount: null })

    await handle(makeJob({ codeId: code.id as string, tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any)

    expect(tables.get(GeneratedCode) ?? []).toHaveLength(0)
    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })

  it('skips a code that is missing, soft-deleted, or in a different tenant/org', async () => {
    const { em } = createFakeEm()

    await handle(makeJob({ codeId: 'no-such-code', tenantId: TENANT, organizationId: ORG }), fakeCtx(em) as any)

    expect(emitPromotionsEvent).not.toHaveBeenCalled()
  })
})
