/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { Currency, ExchangeRate } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { warn: jest.fn(), child: () => logger }
  return { createLogger: () => logger }
})

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
    emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
  }
})

const TENANT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const ORG = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const FROM_ID = '11111111-1111-4111-8111-111111111111'
const TARGET_ID = '22222222-2222-4222-8222-222222222222'

type Row = Record<string, unknown>
type Deferred = { promise: Promise<void>; resolve: () => void }

function deferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function settle(): Promise<void> {
  return new Promise((done) => setImmediate(done))
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === '$or') return (cond as Row[]).some((branch) => matches(row, branch))
    if (key === '$and') return (cond as Row[]).every((branch) => matches(row, branch))
    const actual = row[key]
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const ops = cond as Record<string, unknown>
      if ('$ne' in ops) return (actual ?? null) !== ((ops as { $ne: unknown }).$ne ?? null)
      if ('$in' in ops) return (ops.$in as unknown[]).includes(actual)
    }
    return (actual ?? null) === (cond ?? null)
  })
}

function makeCurrency(id: string, code: string): Row {
  const now = new Date('2026-01-01T00:00:00Z')
  return {
    id, code, name: code, organizationId: ORG, tenantId: TENANT, symbol: null, decimalPlaces: 2,
    thousandsSeparator: null, decimalSeparator: null, isBase: false, isActive: true, deletedAt: null,
    createdAt: now, updatedAt: now,
  }
}

function buildDatabase() {
  const currencies = new Map<string, Row>([
    [FROM_ID, makeCurrency(FROM_ID, 'USD')],
    [TARGET_ID, makeCurrency(TARGET_ID, 'EUR')],
  ])
  const rates = new Map<string, Row>()
  const lockTails = new Map<string, Promise<void>>()
  let nextRateId = 0

  async function acquire(key: string): Promise<() => void> {
    const previous = lockTails.get(key) ?? Promise.resolve()
    const release = deferred()
    lockTails.set(key, previous.then(() => release.promise))
    await previous
    return release.resolve
  }

  function table(entity: unknown): Map<string, Row> {
    return entity === ExchangeRate ? rates : currencies
  }

  function contender() {
    const held: Array<() => void> = []
    const locked = deferred()
    let inTransaction = false
    let beforeCommit: Promise<void> = Promise.resolve()

    function releaseAll() {
      inTransaction = false
      while (held.length) held.pop()!()
    }

    const em: Record<string, unknown> = {
      fork: () => em,
      isInTransaction: () => inTransaction,
      begin: jest.fn(async () => { inTransaction = true }),
      commit: jest.fn(async () => { await beforeCommit; releaseAll() }),
      rollback: jest.fn(async () => { releaseAll() }),
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        await (em.begin as () => Promise<void>)()
        try {
          const result = await cb(em)
          await (em.commit as () => Promise<void>)()
          return result
        } catch (err) {
          await (em.rollback as () => Promise<void>)()
          throw err
        }
      }),
      execute: jest.fn(async (sql: string, params: unknown[]) => {
        // Only the advisory-lock statement models lock contention. Other raw
        // SQL (the base-currency-fence's live-base-ids read) is a plain
        // SELECT in real Postgres — it never takes or waits on the lock, and
        // running it twice per transaction (before/after) must not be treated
        // as a second acquire of the same key by this contender.
        if (!sql.includes('pg_advisory_xact_lock')) return []
        held.push(await acquire(String(params[0])))
        locked.resolve()
        return []
      }),
      findOne: jest.fn(async (entity: unknown, where: Row) =>
        [...table(entity).values()].find((row) => matches(row, where)) ?? null),
      count: jest.fn(async (entity: unknown, where: Row) =>
        [...table(entity).values()].filter((row) => matches(row, where)).length),
      find: jest.fn(async () => []),
      nativeUpdate: jest.fn(async () => 0),
      create: jest.fn((_entity: unknown, data: Row) => ({ id: `rate-${nextRateId++}`, deletedAt: null, ...data })),
      persist: jest.fn((row: Row) => { rates.set(row.id as string, row) }),
      flush: jest.fn(async () => undefined),
    }
    const ctx = {
      container: { resolve: jest.fn((name: string) => (name === 'em' ? em : {})) },
      auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
      organizationScope: null,
      selectedOrganizationId: ORG,
      organizationIds: null,
    } as unknown as CommandRuntimeContext
    return {
      em,
      ctx,
      locked: locked.promise,
      holdCommitUntil(gate: Promise<void>) { beforeCommit = gate },
    }
  }

  return { currencies, rates, contender }
}

type Contender = ReturnType<ReturnType<typeof buildDatabase>['contender']>

function renameTarget(contender: Contender, code: string) {
  return commandRegistry.get('currencies.currencies.update')!.execute({ id: TARGET_ID, code }, contender.ctx)
}

function createUsdEurRate(contender: Contender) {
  return commandRegistry.get('currencies.exchange_rates.create')!.execute({
    organizationId: ORG,
    tenantId: TENANT,
    fromCurrencyCode: 'USD',
    toCurrencyCode: 'EUR',
    rate: '1.25',
    date: new Date('2026-01-01T00:00:00Z').toISOString(),
    source: 'race-test',
  }, contender.ctx)
}

function reactivateRate(contender: Contender, id: string) {
  return commandRegistry.get('currencies.exchange_rates.update')!.execute({
    id,
    isActive: true,
  }, contender.ctx)
}

function seedInactiveUsdEurRate(db: ReturnType<typeof buildDatabase>): string {
  const id = '33333333-3333-4333-8333-333333333333'
  const now = new Date('2026-01-01T00:00:00Z')
  db.rates.set(id, {
    id,
    organizationId: ORG,
    tenantId: TENANT,
    fromCurrencyCode: 'USD',
    toCurrencyCode: 'EUR',
    rate: '1.25',
    date: now,
    source: 'race-test',
    type: null,
    externalReference: null,
    metadata: null,
    isActive: false,
    undoLineage: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  })
  return id
}

async function expectRefused(promise: Promise<unknown>, status: number, messageContains: string): Promise<void> {
  let caught: unknown = null
  try {
    await promise
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(CrudHttpError)
  const err = caught as CrudHttpError
  expect(err.status).toBe(status)
  expect(err.message).toContain(messageContains)
}

describe('currency write lock — exchange-rate creation vs. currency rename, two contenders', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../currencies')
    await import('../exchange-rates')
  })

  it('a rate creation that commits first makes the rename see the active rate and refuses it', async () => {
    const db = buildDatabase()
    const creator = db.contender()
    const renamer = db.contender()
    const releaseCreate = deferred()
    creator.holdCommitUntil(releaseCreate.promise)

    const creating = createUsdEurRate(creator)
    await creator.locked
    const renaming = renameTarget(renamer, 'GBP')
    await settle()

    expect(renamer.em.execute).toHaveBeenCalledTimes(1)
    // The scope pre-check (outside the transaction) runs before the lock;
    // the in-transaction active-rate count only runs once the lock is held.
    expect(renamer.em.findOne).toHaveBeenCalledTimes(1)
    expect(renamer.em.count).not.toHaveBeenCalled()

    releaseCreate.resolve()
    await expect(creating).resolves.toMatchObject({ exchangeRateId: expect.any(String) })
    await expectRefused(renaming, 400, "can't be changed while active exchange rates use it")

    expect(db.currencies.get(TARGET_ID)?.code).toBe('EUR')
    expect([...db.rates.values()][0]).toMatchObject({ fromCurrencyCode: 'USD', toCurrencyCode: 'EUR', isActive: true })
  })

  it('a rename that commits first makes the rate creation see the retired code and refuses it', async () => {
    const db = buildDatabase()
    const renamer = db.contender()
    const creator = db.contender()
    const releaseRename = deferred()
    renamer.holdCommitUntil(releaseRename.promise)

    const renaming = renameTarget(renamer, 'GBP')
    await renamer.locked
    const creating = createUsdEurRate(creator)
    await settle()

    expect(creator.em.execute).toHaveBeenCalledTimes(1)
    expect(creator.em.findOne).not.toHaveBeenCalled()

    releaseRename.resolve()
    await expect(renaming).resolves.toMatchObject({ currencyId: TARGET_ID })
    await expectRefused(creating, 400, 'does not exist or is inactive')

    expect(db.currencies.get(TARGET_ID)?.code).toBe('GBP')
    expect(db.rates.size).toBe(0)
  })

  it('a rate reactivation that commits first makes the rename see the active rate and refuses it', async () => {
    const db = buildDatabase()
    const rateId = seedInactiveUsdEurRate(db)
    const reactivator = db.contender()
    const renamer = db.contender()
    const releaseReactivate = deferred()
    reactivator.holdCommitUntil(releaseReactivate.promise)

    const reactivating = reactivateRate(reactivator, rateId)
    await reactivator.locked
    const renaming = renameTarget(renamer, 'GBP')
    await settle()

    expect(renamer.em.execute).toHaveBeenCalledTimes(1)
    expect(renamer.em.count).not.toHaveBeenCalled()

    releaseReactivate.resolve()
    await expect(reactivating).resolves.toEqual({ exchangeRateId: rateId })
    await expectRefused(renaming, 400, "can't be changed while active exchange rates use it")

    expect(db.currencies.get(TARGET_ID)?.code).toBe('EUR')
    expect(db.rates.get(rateId)).toMatchObject({ isActive: true })
  })

  it('a rename that commits first makes a concurrent rate reactivation see the retired code and refuses it', async () => {
    const db = buildDatabase()
    const rateId = seedInactiveUsdEurRate(db)
    const renamer = db.contender()
    const reactivator = db.contender()
    const releaseRename = deferred()
    renamer.holdCommitUntil(releaseRename.promise)

    const renaming = renameTarget(renamer, 'GBP')
    await renamer.locked
    const reactivating = reactivateRate(reactivator, rateId)
    await settle()

    expect(reactivator.em.execute).toHaveBeenCalledTimes(1)

    releaseRename.resolve()
    await expect(renaming).resolves.toMatchObject({ currencyId: TARGET_ID })
    await expectRefused(reactivating, 400, 'does not exist or is inactive')

    expect(db.currencies.get(TARGET_ID)?.code).toBe('GBP')
    expect(db.rates.get(rateId)).toMatchObject({ isActive: false })
  })

  it('refuses redoing an undone active rate creation after its currency code was renamed', async () => {
    const db = buildDatabase()
    const rateId = seedInactiveUsdEurRate(db)
    const now = new Date('2026-01-01T00:00:00Z')
    db.rates.get(rateId)!.deletedAt = now
    const renamer = db.contender()
    await expect(renameTarget(renamer, 'GBP')).resolves.toMatchObject({ currencyId: TARGET_ID })

    const redoer = db.contender()
    const createCmd = commandRegistry.get('currencies.exchange_rates.create')!
    const redoPromise = createCmd.redo!({
      input: {},
      ctx: redoer.ctx,
      logEntry: {
        id: '44444444-4444-4444-8444-444444444444',
        resourceId: rateId,
        snapshotAfter: {
          id: rateId,
          organizationId: ORG,
          tenantId: TENANT,
          fromCurrencyCode: 'USD',
          toCurrencyCode: 'EUR',
          rate: '1.25',
          date: now.toISOString(),
          source: 'race-test',
          type: null,
          externalReference: null,
          metadata: null,
          isActive: true,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        },
      } as never,
    })

    await expectRefused(redoPromise, 400, 'does not exist or is inactive')
    expect(redoer.em.rollback).toHaveBeenCalledTimes(1)
    expect(redoer.em.commit).not.toHaveBeenCalled()
  })

  it('acquires the advisory lock before row-locking the exchange rate on update, undo, and delete-undo', async () => {
    const db = buildDatabase()
    const rateId = seedInactiveUsdEurRate(db)
    const now = new Date('2026-01-01T00:00:00Z')
    const renamer = db.contender()
    const undoer = db.contender()
    const releaseRename = deferred()
    renamer.holdCommitUntil(releaseRename.promise)

    const renaming = renameTarget(renamer, 'GBP')
    await renamer.locked

    const deleteUndo = commandRegistry.get('currencies.exchange_rates.delete')!.undo!({
      input: {},
      ctx: undoer.ctx,
      logEntry: {
        id: '55555555-5555-4555-8555-555555555555',
        resourceId: rateId,
        commandPayload: {
          undo: {
            before: {
              id: rateId,
              organizationId: ORG,
              tenantId: TENANT,
              fromCurrencyCode: 'USD',
              toCurrencyCode: 'EUR',
              rate: '1.25',
              date: now.toISOString(),
              source: 'race-test',
              type: null,
              externalReference: null,
              metadata: null,
              isActive: true,
              createdAt: now.toISOString(),
              updatedAt: now.toISOString(),
            },
          },
        },
      } as never,
    })
    await settle()

    // Advisory lock runs BEFORE lockExchangeRate (`findOne`), so no row lock is
    // held while waiting on the rename transaction (prevents 40P01 deadlocks).
    expect(undoer.em.execute).toHaveBeenCalledTimes(1)
    expect(undoer.em.findOne).not.toHaveBeenCalled()

    releaseRename.resolve()
    await expect(renaming).resolves.toMatchObject({ currencyId: TARGET_ID })
    await expectRefused(deleteUndo, 400, 'does not exist or is inactive')
    expect(db.rates.get(rateId)).toMatchObject({ isActive: false })
  })

  it('honors multi-org organizationIds precedence (All Organizations) on undo and redo', async () => {
    const HOME_ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const db = buildDatabase()
    const rateId = seedInactiveUsdEurRate(db)
    const now = new Date('2026-01-01T00:00:00Z')
    db.rates.get(rateId)!.deletedAt = now

    // Multi-org actor whose home org is HOME_ORG, viewing "All Organizations" (selectedOrganizationId = null)
    // with ORG in organizationIds and organizationScope.
    const multiOrgContender = db.contender()
    multiOrgContender.ctx.auth = { sub: 'user-1', tenantId: TENANT, orgId: HOME_ORG }
    multiOrgContender.ctx.selectedOrganizationId = null
    multiOrgContender.ctx.organizationIds = [HOME_ORG, ORG]
    multiOrgContender.ctx.organizationScope = {
      tenantId: TENANT,
      selectedId: null,
      filterIds: [HOME_ORG, ORG],
      allowedIds: [HOME_ORG, ORG],
    }

    // Rename ORG's EUR -> GBP first, then verify multi-org redo still locks and refuses the retired code.
    const renamer = db.contender()
    await expect(renameTarget(renamer, 'GBP')).resolves.toMatchObject({ currencyId: TARGET_ID })

    const snapshot = {
      id: rateId,
      organizationId: ORG,
      tenantId: TENANT,
      fromCurrencyCode: 'USD',
      toCurrencyCode: 'EUR',
      rate: '1.25',
      date: now.toISOString(),
      source: 'race-test',
      type: null,
      externalReference: null,
      metadata: null,
      isActive: true,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }

    const redoCmd = commandRegistry.get('currencies.exchange_rates.create')!
    await expectRefused(
      redoCmd.redo!({
        input: {},
        ctx: multiOrgContender.ctx,
        logEntry: { id: '66666666-6666-4666-8666-666666666666', resourceId: rateId, snapshotAfter: snapshot } as never,
      }),
      400,
      'does not exist or is inactive',
    )
    expect(multiOrgContender.em.execute).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_xact_lock'),
      [expect.stringContaining(`currencies:base:${TENANT}:${ORG}`)],
    )

    // Delete undo on the same multi-org actor must NOT silently no-op; it must lock and refuse the retired code.
    const deleteUndoCmd = commandRegistry.get('currencies.exchange_rates.delete')!
    await expectRefused(
      deleteUndoCmd.undo!({
        input: {},
        ctx: multiOrgContender.ctx,
        logEntry: {
          id: '77777777-7777-4777-8777-777777777777',
          resourceId: rateId,
          commandPayload: { undo: { before: snapshot } },
        } as never,
      }),
      400,
      'does not exist or is inactive',
    )

    // Empty organizationIds denies all orgs and must not acquire any advisory lock.
    const emptyScopeContender = db.contender()
    emptyScopeContender.ctx.organizationIds = []
    await deleteUndoCmd.undo!({
      input: {},
      ctx: emptyScopeContender.ctx,
      logEntry: {
        id: '88888888-8888-4888-8888-888888888888',
        resourceId: rateId,
        commandPayload: { undo: { before: snapshot } },
      } as never,
    })
    expect(emptyScopeContender.em.execute).not.toHaveBeenCalled()

    // Foreign-tenant create.redo rejects with 404 before locking or inserting.
    const foreignContender = db.contender()
    foreignContender.ctx.auth = { sub: 'user-2', tenantId: '99999999-9999-4999-8999-999999999999', orgId: HOME_ORG }
    foreignContender.ctx.selectedOrganizationId = HOME_ORG
    await expectRefused(
      redoCmd.redo!({
        input: {},
        ctx: foreignContender.ctx,
        logEntry: { id: '99999999-9999-4999-8999-999999999998', resourceId: rateId, snapshotAfter: snapshot } as never,
      }),
      404,
      'Not found',
    )
    expect(foreignContender.em.execute).not.toHaveBeenCalled()
  })
})
