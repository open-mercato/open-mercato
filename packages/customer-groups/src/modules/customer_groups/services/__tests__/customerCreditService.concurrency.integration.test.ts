/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { updateCreditAccountCommand } from '../../commands/creditAccounts'
import { creditAccountScopeFromContext, findCreditAccountInScope } from '../../lib/creditAccountScope'
import { FlushMode } from '@mikro-orm/core'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { MoneyColumns, moneyFromColumns, moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { moneyEquals, restoreMoney, snapshotMoney, type Money } from '@open-mercato/shared/lib/money'
import {
  CustomerCreditAccount,
  CustomerCreditLedgerEntry,
  CustomerGroup,
  CustomerGroupMembership,
  CustomerGroupTerms,
} from '../../data/entities'
import onOrderCancelled from '../../subscribers/order-cancelled-credit'
import onOrderConfirmed from '../../subscribers/order-confirmed-credit'
import onOrderDeleted from '../../subscribers/order-deleted-credit'
import onOrderRevived from '../../subscribers/order-revived-credit'

const mockEmitCustomerGroupsEvent = jest.fn(async (..._args: unknown[]) => {})
const mockNotifyRefusal = jest.fn(async (..._args: unknown[]) => {})

jest.mock('../../events', () => ({
  emitCustomerGroupsEvent: (...args: unknown[]) => mockEmitCustomerGroupsEvent(...args),
}))

jest.mock('../../lib/creditReinstatementNotification', () => ({
  notifyCreditReinstatementRefused: (...args: unknown[]) => mockNotifyRefusal(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

import {
  createCustomerCreditService,
  emitPendingCreditEvents,
  isCustomerCreditServiceError,
  type CommerceScope,
  type CustomerCreditServiceFactory,
  type PendingCreditEvent,
  type ReserveCreditResult,
} from '../customerCreditService'
import { createCustomerGroupsService, type CustomerGroupsService, type ResolvedTerms } from '../customerGroupsService'

// Real-Postgres proof of the credit row lock (spec §6.3, §12 R1, §13): N parallel
// reservations against a limit that admits 3, standalone with the pool size equal to the
// concurrency (#8414) and each inside an outer transaction through the factory, plus the
// #8820 idempotency cases, organization isolation, the Money columns and the identity read.
// The factory path stubs `resolveTerms`: its DI `customerGroupsService` is bound to another
// `em`, so on that path the terms read takes a second pooled connection (logged in the spec).
// Tenant data encryption is switched off: these ORMs register no encryption subscriber and
// the service never reads an encrypted value.

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE = 'customer_groups_credit_service_test'
const PARALLEL = 20
const CASE_TIMEOUT_MS = 90_000
const TENANT_ID = randomUUID()
const ORG_ID = randomUUID()
const ORG_B_ID = randomUUID()
const SCOPE: CommerceScope = { tenantId: TENANT_ID, organizationId: ORG_ID }
const SCOPE_B: CommerceScope = { tenantId: TENANT_ID, organizationId: ORG_B_ID }

const ALWAYS_ALLOWED: CustomerGroupsService = {
  resolveGroups: async () => ({ groupIds: [], groups: [] }),
  resolveTerms: async () => ({ allowPurchaseOnAccount: true }) as unknown as ResolvedTerms,
  resolveAssortmentScope: async () => ({ scope: null, sourceGroupIds: [], sourceCustomerOverrideId: null }),
}

const factoryWithStubbedTerms: CustomerCreditServiceFactory = (em) => createCustomerCreditService(em, ALWAYS_ALLOWED)

function usd(amount: string, decimalPlaces = 2): Money {
  return restoreMoney({ amount, currencyCode: 'USD', currencyDecimalPlaces: decimalPlaces })
}

function emittedIds(): string[] {
  return mockEmitCustomerGroupsEvent.mock.calls.map((call) => String(call[0]))
}

function countOf(ids: string[], eventId: string): number {
  return ids.filter((id) => id === eventId).length
}

describeWithPostgres('customerCreditService on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined
  let racePool: MikroORM | undefined
  let singleConnection: MikroORM | undefined
  const previousEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION

  function database(): MikroORM {
    if (!orm) throw new Error('[internal] credit service test ORM is not initialized')
    return orm
  }

  function raceDatabase(): MikroORM {
    if (!racePool) throw new Error('[internal] race pool ORM is not initialized')
    return racePool
  }

  function singleConnectionDatabase(): MikroORM {
    if (!singleConnection) throw new Error('[internal] single-connection ORM is not initialized')
    return singleConnection
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE, POSTGRES_USER: DATABASE, POSTGRES_PASSWORD: DATABASE })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(60_000)
      .start()
    const connection = {
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE,
      user: DATABASE,
      password: DATABASE,
      entities: [CustomerCreditAccount, CustomerCreditLedgerEntry, CustomerGroup, CustomerGroupMembership, CustomerGroupTerms, MoneyColumns],
      allowGlobalContext: true,
      driverOptions: { connectionTimeoutMillis: 5_000 },
    }
    orm = await MikroORM.init({ ...connection, contextName: 'credit-service', pool: { min: 0, max: 10 } })
    await orm.schema.create()
    await orm.em.fork().execute(
      'create table customer_entities (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, kind text not null, deleted_at timestamptz)',
    )
    await orm.em.fork().execute(
      'create table sales_orders (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, status text, deleted_at timestamptz)',
    )
    const em = orm.em.fork()
    const group = em.create(CustomerGroup, {
      tenantId: TENANT_ID,
      code: 'default',
      name: 'Default',
      kind: 'b2b',
      priority: 0,
      isDefault: true,
    })
    await em.flush()
    em.create(CustomerGroupTerms, { tenantId: TENANT_ID, groupId: group.id, allowPurchaseOnAccount: true })
    await em.flush()
    racePool = await MikroORM.init({ ...connection, contextName: 'credit-service-race', pool: { min: 0, max: PARALLEL } })
    singleConnection = await MikroORM.init({ ...connection, contextName: 'credit-service-single', pool: { min: 0, max: 1 } })
  }, 120_000)

  afterAll(async () => {
    try {
      await singleConnection?.close(true)
      await racePool?.close(true)
      await orm?.close(true)
    } finally {
      await postgres?.stop()
      if (previousEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEncryptionToggle
    }
  })

  beforeEach(() => {
    mockEmitCustomerGroupsEvent.mockClear()
    mockNotifyRefusal.mockClear()
  })

  async function seedAccount(options: { scope?: CommerceScope; customerId?: string; creditLimit?: Money } = {}) {
    const scope = options.scope ?? SCOPE
    const creditLimit = options.creditLimit ?? usd('1000.00')
    const em = database().em.fork()
    const account = em.create(CustomerCreditAccount, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      customerId: options.customerId ?? randomUUID(),
      currencyCode: creditLimit.currency.code,
      creditLimit: moneyToColumns(creditLimit),
      isOnHold: false,
    })
    await em.flush()
    return account
  }

  async function entriesFor(where: { creditAccountId?: string; idempotencyKey?: string }) {
    return database().em.fork().find(CustomerCreditLedgerEntry, { tenantId: TENANT_ID, ...where })
  }

  async function rawEntry(id: string) {
    const rows = await database().em.fork().execute<Array<{ amount: string; places: number; balance: string }>>(
      `select amount_amount::text as amount, amount_currency_decimal_places as places, balance_after_amount::text as balance
         from customer_credit_ledger_entries where id = ?`,
      [id],
    )
    return rows[0]
  }

  async function sqlExposure(creditAccountId: string): Promise<Money> {
    const rows = await database().em.fork().execute<Array<{ total: string }>>(
      'select coalesce(sum(amount_amount), 0)::text as total from customer_credit_ledger_entries where credit_account_id = ?',
      [creditAccountId],
    )
    return usd(rows[0].total)
  }

  async function expectMismatch(attempt: Promise<unknown>) {
    const outcome = await attempt.then(
      () => null,
      (error: unknown) => error,
    )
    expect(isCustomerCreditServiceError(outcome)).toBe(true)
    expect(outcome).toMatchObject({ code: 'idempotency_key_mismatch' })
  }

  describe('order credit lifecycle', () => {
    async function prepareOrder() {
      const em = database().em.fork()
      const account = await seedAccount()
      const credit = factoryWithStubbedTerms(em)
      const orderId = randomUUID()
      const key = `checkout:${orderId}`
      const payload = { orderId, ...SCOPE }
      const ctx = {
        ...SCOPE,
        resolve<T>(name: string): T {
          if (name === 'em') return em as T
          if (name === 'customerCreditServiceFactory') return factoryWithStubbedTerms as T
          throw new Error(`[internal] Unexpected service ${name}`)
        },
      }
      const insert = (status: string) => em.execute(
        'insert into sales_orders (id, tenant_id, organization_id, status) values (?, ?, ?, ?)',
        [orderId, TENANT_ID, ORG_ID, status],
      )
      const remove = () => em.execute('delete from sales_orders where id = ?', [orderId])
      await insert('confirmed')
      await credit.reserveCredit({
        scope: SCOPE, buyer: { customerId: account.customerId }, amount: usd('100'),
        sourceType: 'checkout', sourceId: randomUUID(), idempotencyKey: key,
      })
      await credit.linkCreditReservationToOrder({ scope: SCOPE, orderId, idempotencyKey: key })
      return { em, account, credit, key, payload, ctx, insert, remove }
    }

    it('releases and restores only unsettled credit despite duplicate and delayed lifecycle events', async () => {
      const { account, credit, payload, ctx, key, insert, remove } = await prepareOrder()
      await credit.settleCredit({
        scope: SCOPE, buyer: { customerId: account.customerId }, amount: usd('30'),
        sourceType: 'payment', sourceId: randomUUID(), idempotencyKey: `payment:${key}`,
        reserveIdempotencyKey: key,
      })
      await onOrderConfirmed(payload, ctx)
      expect(await entriesFor({ creditAccountId: account.id })).toHaveLength(2)

      await remove()
      await onOrderDeleted(payload, { ...ctx, ...SCOPE_B })
      expect(await entriesFor({ idempotencyKey: `release:${key}` })).toHaveLength(0)
      await Promise.all([onOrderDeleted(payload, ctx), onOrderDeleted(payload, ctx)])
      const [release] = await entriesFor({ idempotencyKey: `release:${key}` })
      expect(moneyEquals(moneyFromColumns(release.amount), usd('-70'))).toBe(true)
      expect(moneyEquals(await sqlExposure(account.id), usd('0'))).toBe(true)

      await insert('on_hold')
      await Promise.all([onOrderRevived(payload, ctx), onOrderDeleted(payload, ctx), onOrderRevived(payload, ctx)])
      const reinstated = await entriesFor({ idempotencyKey: `reinstate:${key}` })
      expect(reinstated).toHaveLength(1)
      expect(reinstated[0].linkedOrderId).toBe(payload.orderId)
      expect(moneyEquals(await sqlExposure(account.id), usd('70'))).toBe(true)

      await remove()
      await onOrderDeleted(payload, ctx)
      expect(moneyEquals(await sqlExposure(account.id), usd('0'))).toBe(true)
      await insert('confirmed')
      await onOrderConfirmed(payload, ctx)
      expect(moneyEquals(await sqlExposure(account.id), usd('70'))).toBe(true)
    }, CASE_TIMEOUT_MS)

    it('notifies when the released credit cannot be reinstated and keeps the order live', async () => {
      const { em, account, payload, ctx, key } = await prepareOrder()
      await em.execute("update sales_orders set status = 'cancelled' where id = ?", [payload.orderId])
      await onOrderCancelled(payload, ctx)
      await em.execute('update customer_credit_accounts set is_on_hold = true where id = ?', [account.id])
      await em.execute("update sales_orders set status = 'draft' where id = ?", [payload.orderId])
      await onOrderRevived(payload, ctx)

      expect(await entriesFor({ idempotencyKey: `reinstate:${key}` })).toHaveLength(0)
      expect(await em.execute('select status from sales_orders where id = ?', [payload.orderId])).toEqual([{ status: 'draft' }])
      expect(mockNotifyRefusal).toHaveBeenCalledTimes(1)
      expect(mockNotifyRefusal).toHaveBeenCalledWith(ctx, expect.anything(), SCOPE, payload.orderId, account.customerId)
    }, CASE_TIMEOUT_MS)

    async function setStatus(em: EntityManager, orderId: string, status: string) {
      await em.execute('update sales_orders set status = ? where id = ?', [status, orderId])
    }

    async function latestBalanceMatchesSum(creditAccountId: string): Promise<boolean> {
      const rows = await database().em.fork().execute<Array<{ matches: boolean }>>(
        `select bool_or(balance_after_amount = (select coalesce(sum(amount_amount), 0) from customer_credit_ledger_entries where credit_account_id = ?)) as matches
           from customer_credit_ledger_entries
          where credit_account_id = ?
            and created_at = (select max(created_at) from customer_credit_ledger_entries where credit_account_id = ?)`,
        [creditAccountId, creditAccountId, creditAccountId],
      )
      return rows[0].matches === true
    }

    async function amountOf(idempotencyKey: string): Promise<Money> {
      const [entry] = await entriesFor({ idempotencyKey })
      return moneyFromColumns(entry.amount)
    }

    it('cancel after reserve 100 and settle 40 releases 60 once and the revival reinstates 60', async () => {
      const { em, account, credit, payload, ctx, key } = await prepareOrder()
      await credit.settleCredit({
        scope: SCOPE, buyer: { customerId: account.customerId }, amount: usd('40'),
        sourceType: 'payment', sourceId: randomUUID(), idempotencyKey: `payment:${key}`,
        reserveIdempotencyKey: key,
      })
      await setStatus(em, payload.orderId, 'cancelled')
      await Promise.all([onOrderCancelled(payload, ctx), onOrderCancelled(payload, ctx)])

      const releases = await entriesFor({ idempotencyKey: `release:${key}` })
      expect(releases).toHaveLength(1)
      expect(releases[0].note).toBe('order_cancelled')
      expect(moneyEquals(moneyFromColumns(releases[0].amount), usd('-60'))).toBe(true)
      expect(moneyEquals(await sqlExposure(account.id), usd('0'))).toBe(true)

      await setStatus(em, payload.orderId, 'confirmed')
      await onOrderRevived(payload, ctx)
      const reinstated = await entriesFor({ idempotencyKey: `reinstate:${key}` })
      expect(reinstated).toHaveLength(1)
      expect(reinstated[0].linkedOrderId).toBe(payload.orderId)
      expect(reinstated[0].sourceType).toBe('order')
      expect(reinstated[0].sourceId).toBe(payload.orderId)
      expect(moneyEquals(moneyFromColumns(reinstated[0].amount), usd('60'))).toBe(true)
      expect(moneyEquals(await sqlExposure(account.id), usd('60'))).toBe(true)
      expect(await latestBalanceMatchesSum(account.id)).toBe(true)
    }, CASE_TIMEOUT_MS)

    it('Canceled, then On hold, then Confirmed reinstates exactly once (#9073)', async () => {
      const { em, account, payload, ctx, key } = await prepareOrder()
      await setStatus(em, payload.orderId, 'canceled')
      await onOrderCancelled(payload, ctx)
      expect(moneyEquals(await sqlExposure(account.id), usd('0'))).toBe(true)

      await setStatus(em, payload.orderId, 'on_hold')
      await onOrderRevived(payload, ctx)
      await setStatus(em, payload.orderId, 'confirmed')
      await onOrderConfirmed(payload, ctx)

      expect(await entriesFor({ idempotencyKey: `reinstate:${key}` })).toHaveLength(1)
      expect(await entriesFor({ idempotencyKey: `reinstate:reinstate:${key}` })).toHaveLength(0)
      expect(moneyEquals(await sqlExposure(account.id), usd('100'))).toBe(true)
    }, CASE_TIMEOUT_MS)

    it('a revival from cancelled to draft delivered only as sales.order.revived reinstates', async () => {
      const { em, account, payload, ctx, key } = await prepareOrder()
      await setStatus(em, payload.orderId, 'cancelled')
      await onOrderCancelled(payload, ctx)
      await setStatus(em, payload.orderId, 'draft')
      await onOrderRevived(payload, ctx)

      expect(moneyEquals(await amountOf(`reinstate:${key}`), usd('100'))).toBe(true)
      expect(moneyEquals(await sqlExposure(account.id), usd('100'))).toBe(true)
    }, CASE_TIMEOUT_MS)

    it('a stale confirmation after a second cancellation and a stale cancellation after a revival write nothing', async () => {
      const { em, account, payload, ctx, key } = await prepareOrder()
      await setStatus(em, payload.orderId, 'cancelled')
      await onOrderCancelled(payload, ctx)
      await setStatus(em, payload.orderId, 'confirmed')
      await onOrderRevived(payload, ctx)
      await setStatus(em, payload.orderId, 'cancelled')
      await onOrderCancelled(payload, ctx)
      expect(moneyEquals(await sqlExposure(account.id), usd('0'))).toBe(true)

      await onOrderConfirmed(payload, ctx)
      expect(await entriesFor({ idempotencyKey: `reinstate:reinstate:${key}` })).toHaveLength(0)
      expect(moneyEquals(await sqlExposure(account.id), usd('0'))).toBe(true)

      await setStatus(em, payload.orderId, 'on_hold')
      await onOrderRevived(payload, ctx)
      expect(moneyEquals(await sqlExposure(account.id), usd('100'))).toBe(true)
      const entryCount = (await entriesFor({ creditAccountId: account.id })).length
      await onOrderCancelled(payload, ctx)
      expect(await entriesFor({ creditAccountId: account.id })).toHaveLength(entryCount)
      expect(moneyEquals(await sqlExposure(account.id), usd('100'))).toBe(true)
    }, CASE_TIMEOUT_MS)

    it('racing cancel, revive and confirm deliveries over 10 status flips leave exposure equal to the final status', async () => {
      const { em, account, credit, payload, ctx, key } = await prepareOrder()
      await credit.settleCredit({
        scope: SCOPE, buyer: { customerId: account.customerId }, amount: usd('30'),
        sourceType: 'payment', sourceId: randomUUID(), idempotencyKey: `payment:${key}`,
        reserveIdempotencyKey: key,
      })
      for (let round = 0; round < 10; round += 1) {
        const status = round % 2 === 0 ? 'cancelled' : 'confirmed'
        await setStatus(em, payload.orderId, status)
        await Promise.all([onOrderCancelled(payload, ctx), onOrderRevived(payload, ctx), onOrderConfirmed(payload, ctx)])
        const expected = status === 'cancelled' ? usd('0') : usd('70')
        expect({ round, matches: moneyEquals(await sqlExposure(account.id), expected) }).toEqual({ round, matches: true })
        expect({ round, balance: await latestBalanceMatchesSum(account.id) }).toEqual({ round, balance: true })
      }
    }, CASE_TIMEOUT_MS)

    it('two full cancel and revive cycles nest the reinstatement key and restore the open amount', async () => {
      const { em, account, payload, ctx, key } = await prepareOrder()
      for (const expectedKey of [`reinstate:${key}`, `reinstate:reinstate:${key}`]) {
        await setStatus(em, payload.orderId, 'cancelled')
        await onOrderCancelled(payload, ctx)
        expect(moneyEquals(await sqlExposure(account.id), usd('0'))).toBe(true)
        await setStatus(em, payload.orderId, 'confirmed')
        await onOrderRevived(payload, ctx)
        const [entry] = await entriesFor({ idempotencyKey: expectedKey })
        expect(entry?.linkedOrderId).toBe(payload.orderId)
        expect(moneyEquals(await sqlExposure(account.id), usd('100'))).toBe(true)
      }
      expect(await entriesFor({ idempotencyKey: `release:reinstate:${key}` })).toHaveLength(1)
    }, CASE_TIMEOUT_MS)

    it('deliveries in another organization of the tenant write nothing', async () => {
      const { em, account, payload, ctx, key } = await prepareOrder()
      await setStatus(em, payload.orderId, 'cancelled')
      await onOrderCancelled(payload, { ...ctx, ...SCOPE_B })
      expect(await entriesFor({ idempotencyKey: `release:${key}` })).toHaveLength(0)
      expect(moneyEquals(await sqlExposure(account.id), usd('100'))).toBe(true)

      await onOrderCancelled(payload, ctx)
      await setStatus(em, payload.orderId, 'confirmed')
      await onOrderRevived(payload, { ...ctx, ...SCOPE_B })
      await onOrderConfirmed(payload, { ...ctx, ...SCOPE_B })
      expect(await entriesFor({ idempotencyKey: `reinstate:${key}` })).toHaveLength(0)
      expect(moneyEquals(await sqlExposure(account.id), usd('0'))).toBe(true)
    }, CASE_TIMEOUT_MS)
  })

  it(`(a) ${PARALLEL} standalone reserves with pool = ${PARALLEL} and the real terms read reserve exactly 3`, async () => {
    const account = await seedAccount({ creditLimit: usd('300.00') })

    const results = await Promise.all(
      Array.from({ length: PARALLEL }, (_unused, index) => {
        const em = raceDatabase().em.fork()
        const service = createCustomerCreditService(em, createCustomerGroupsService(em))
        return service.reserveCredit({
          scope: SCOPE,
          buyer: { customerId: account.customerId },
          amount: usd('100.00'),
          sourceType: 'checkout',
          sourceId: randomUUID(),
          idempotencyKey: `race-standalone-${index}`,
        })
      }),
    )

    expect(results.filter((result) => result.reserved)).toHaveLength(3)
    expect(results.filter((result) => !result.reserved).map((result) => result.check.reason)).toEqual(
      Array(PARALLEL - 3).fill('limit_exceeded'),
    )
    expect(await entriesFor({ creditAccountId: account.id })).toHaveLength(3)
    expect(moneyEquals(await sqlExposure(account.id), usd('300'))).toBe(true)
    const ids = emittedIds()
    expect(countOf(ids, 'customer_groups.credit.reserved')).toBe(3)
    expect(countOf(ids, 'customer_groups.credit.limit_exceeded')).toBe(PARALLEL - 3)
  }, CASE_TIMEOUT_MS)

  it(`(b) ${PARALLEL} reserves, each inside its own outer transaction through the factory, reserve exactly 3`, async () => {
    const account = await seedAccount({ creditLimit: usd('300.00') })

    const outcomes = await Promise.all(
      Array.from({ length: PARALLEL }, (_unused, index) =>
        raceDatabase().em.fork().transactional(async (transaction) => {
          const service = factoryWithStubbedTerms(transaction)
          const result = await service.reserveCredit({
            scope: SCOPE,
            buyer: { customerId: account.customerId },
            amount: usd('100.00'),
            sourceType: 'checkout',
            sourceId: randomUUID(),
            idempotencyKey: `race-joined-${index}`,
          })
          return { result, queued: service.drainPendingEvents() }
        }),
      ),
    )

    expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    expect(outcomes.filter(({ result }) => result.reserved)).toHaveLength(3)
    expect(await entriesFor({ creditAccountId: account.id })).toHaveLength(3)
    const queued: PendingCreditEvent[] = outcomes.flatMap(({ queued: events }) => events)
    await emitPendingCreditEvents(queued)
    const ids = emittedIds()
    expect(countOf(ids, 'customer_groups.credit.reserved')).toBe(3)
    expect(countOf(ids, 'customer_groups.credit.limit_exceeded')).toBe(PARALLEL - 3)
    for (const call of mockEmitCustomerGroupsEvent.mock.calls) {
      expect(call[2]).toEqual({ persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID })
    }
  }, CASE_TIMEOUT_MS)

  it('(c) an outer transaction that rolls back after a factory reserve leaves no entry and publishes nothing', async () => {
    const account = await seedAccount()
    const key = `rolled-back-${randomUUID()}`
    let queued: PendingCreditEvent[] = []
    let reserved: ReserveCreditResult | null = null

    await expect(
      database().em.fork().transactional(async (transaction) => {
        const service = factoryWithStubbedTerms(transaction)
        reserved = await service.reserveCredit({
          scope: SCOPE,
          buyer: { customerId: account.customerId },
          amount: usd('50.00'),
          sourceType: 'checkout',
          sourceId: randomUUID(),
          idempotencyKey: key,
        })
        queued = service.drainPendingEvents()
        throw new Error('caller failed after the reserve')
      }),
    ).rejects.toThrow('caller failed after the reserve')

    expect(reserved).toMatchObject({ reserved: true })
    expect(queued.map((event) => event.eventId)).toEqual(['customer_groups.credit.reserved'])
    expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    expect(await entriesFor({ idempotencyKey: key })).toHaveLength(0)
  }, CASE_TIMEOUT_MS)

  describe('(d) reused idempotency keys against the real unique constraint (#8820)', () => {
    function adjust(em: EntityManager, customerId: string, amount: string, idempotencyKey: string) {
      return factoryWithStubbedTerms(em).adjustCredit({
        scope: SCOPE,
        buyer: { customerId },
        amount: usd(amount),
        note: 'correction',
        idempotencyKey,
      })
    }

    it('the same key on the same account with another amount answers idempotency_key_mismatch', async () => {
      const account = await seedAccount()
      const key = `adjust:client:${randomUUID()}`
      await adjust(database().em.fork(), account.customerId, '10.00', key)

      await expectMismatch(adjust(database().em.fork(), account.customerId, '11.00', key))
    }, CASE_TIMEOUT_MS)

    it('the same key on another account answers idempotency_key_mismatch standalone, never a raw error', async () => {
      const first = await seedAccount()
      const second = await seedAccount()
      const key = `adjust:client:${randomUUID()}`
      await adjust(database().em.fork(), first.customerId, '10.00', key)

      await expectMismatch(adjust(database().em.fork(), second.customerId, '10.00', key))
      expect(await entriesFor({ idempotencyKey: key })).toHaveLength(1)
    }, CASE_TIMEOUT_MS)

    it('the same key on another account inside an outer transaction rolls back only the savepoint', async () => {
      const first = await seedAccount()
      const second = await seedAccount()
      const key = `adjust:client:${randomUUID()}`
      await adjust(database().em.fork(), first.customerId, '10.00', key)
      const followUpKey = `adjust:client:${randomUUID()}`

      await database().em.fork().transactional(async (transaction) => {
        await expectMismatch(adjust(transaction, second.customerId, '10.00', key))
        await adjust(transaction, second.customerId, '5.00', followUpKey)
      })

      expect(await entriesFor({ idempotencyKey: key })).toHaveLength(1)
      const followUp = await entriesFor({ idempotencyKey: followUpKey })
      expect(followUp).toHaveLength(1)
      expect(followUp[0].creditAccountId).toBe(second.id)
    }, CASE_TIMEOUT_MS)

    it('a lost key race inside an outer transaction keeps the caller\'s unflushed work', async () => {
      const first = await seedAccount()
      const second = await seedAccount()
      const key = `adjust:client:${randomUUID()}`
      await adjust(database().em.fork(), first.customerId, '10.00', key)
      const callerCustomerId = randomUUID()

      await database().em.fork().transactional(async (transaction) => {
        transaction.setFlushMode(FlushMode.COMMIT)
        transaction.create(CustomerCreditAccount, {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          customerId: callerCustomerId,
          currencyCode: 'USD',
          creditLimit: moneyToColumns(usd('1.00')),
          isOnHold: false,
        })
        await expectMismatch(adjust(transaction, second.customerId, '10.00', key))
      })

      expect(await database().em.fork().count(CustomerCreditAccount, { customerId: callerCustomerId })).toBe(1)
      expect(await entriesFor({ idempotencyKey: key })).toHaveLength(1)
    }, CASE_TIMEOUT_MS)

    it('an exact replay returns the original entry', async () => {
      const account = await seedAccount()
      const key = `adjust:client:${randomUUID()}`
      const original = await adjust(database().em.fork(), account.customerId, '25.00', key)

      const replay = await adjust(database().em.fork(), account.customerId, '25.00', key)

      expect(replay.entry.entryId).toBe(original.entry.entryId)
      expect(await entriesFor({ idempotencyKey: key })).toHaveLength(1)
    }, CASE_TIMEOUT_MS)

    it('a settle key reused on another account inside an outer transaction answers idempotency_key_mismatch', async () => {
      const first = await seedAccount()
      const second = await seedAccount()
      const key = `payment:${randomUUID()}`
      const settle = (em: EntityManager, customerId: string) =>
        factoryWithStubbedTerms(em).settleCredit({
          scope: SCOPE,
          buyer: { customerId },
          amount: usd('5.00'),
          sourceType: 'payment',
          sourceId: '11111111-1111-4111-8111-111111111111',
          idempotencyKey: key,
        })
      await settle(database().em.fork(), first.customerId)

      await database().em.fork().transactional(async (transaction) => {
        await expectMismatch(settle(transaction, second.customerId))
      })
      expect(await entriesFor({ idempotencyKey: key })).toHaveLength(1)
    }, CASE_TIMEOUT_MS)
  })

  describe('(e) organization isolation of keys', () => {
    function reserveFor(scope: CommerceScope, customerId: string, key: string, sourceId: string) {
      return factoryWithStubbedTerms(database().em.fork()).reserveCredit({
        scope,
        buyer: { customerId },
        amount: usd('50.00'),
        sourceType: 'checkout',
        sourceId,
        idempotencyKey: key,
      })
    }

    it('a sequential organization-B replay of an organization-A key never returns the A reservation', async () => {
      const accountA = await seedAccount()
      const accountB = await seedAccount({ scope: SCOPE_B })
      const key = `cross-org-${randomUUID()}`
      const sourceId = randomUUID()
      await expect(reserveFor(SCOPE, accountA.customerId, key, sourceId)).resolves.toMatchObject({ reserved: true })

      await expectMismatch(reserveFor(SCOPE_B, accountB.customerId, key, sourceId))

      const entries = await entriesFor({ idempotencyKey: key })
      expect(entries).toHaveLength(1)
      expect(entries[0].creditAccountId).toBe(accountA.id)
    }, CASE_TIMEOUT_MS)

    it('a concurrent reuse across organizations has one winner and never returns the other reservation', async () => {
      const accountA = await seedAccount()
      const accountB = await seedAccount({ scope: SCOPE_B })
      const key = `cross-org-race-${randomUUID()}`
      const sourceId = randomUUID()

      const outcomes = await Promise.allSettled([
        reserveFor(SCOPE, accountA.customerId, key, sourceId),
        reserveFor(SCOPE_B, accountB.customerId, key, sourceId),
      ])

      const winners = outcomes.filter((outcome) => outcome.status === 'fulfilled')
      const losers = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)
      expect(isCustomerCreditServiceError(losers[0].reason)).toBe(true)
      expect(losers[0].reason).toMatchObject({ code: 'idempotency_key_mismatch' })
      const entries = await entriesFor({ idempotencyKey: key })
      expect(entries).toHaveLength(1)
      const winnerScope = outcomes[0].status === 'fulfilled' ? SCOPE : SCOPE_B
      expect(entries[0].organizationId).toBe(winnerScope.organizationId)
      expect(countOf(emittedIds(), 'customer_groups.credit.reserved')).toBe(1)
    }, CASE_TIMEOUT_MS)

    it('organization B linking an organization-A key is a no-op; A can still link it', async () => {
      const accountA = await seedAccount()
      const key = `cross-org-link-${randomUUID()}`
      const orderA = randomUUID()
      await reserveFor(SCOPE, accountA.customerId, key, randomUUID())

      const foreign = await factoryWithStubbedTerms(database().em.fork()).linkCreditReservationToOrder({
        scope: SCOPE_B,
        idempotencyKey: key,
        orderId: randomUUID(),
      })
      const own = await factoryWithStubbedTerms(database().em.fork()).linkCreditReservationToOrder({
        scope: SCOPE,
        idempotencyKey: key,
        orderId: orderA,
      })

      expect(foreign).toEqual({ linked: false, entryId: null })
      expect(own.linked).toBe(true)
      expect((await entriesFor({ idempotencyKey: key }))[0].linkedOrderId).toBe(orderA)
    }, CASE_TIMEOUT_MS)
  })

  it('(f) the grouped getAccountExposures equals getAccountExposure per account', async () => {
    const first = await seedAccount({ creditLimit: usd('500.00') })
    const second = await seedAccount({ creditLimit: usd('300.00') })
    const empty = await seedAccount({ creditLimit: usd('100.00') })
    const service = factoryWithStubbedTerms(database().em.fork())
    for (const [account, amount] of [[first, '100.00'], [first, '-20.50'], [first, '0.01'], [second, '50.00']] as const) {
      await service.adjustCredit({
        scope: SCOPE,
        buyer: { customerId: account.customerId },
        amount: usd(amount),
        note: 'seed',
        idempotencyKey: `adjust:auto:${randomUUID()}`,
      })
    }

    const batched = await service.getAccountExposures({ scope: SCOPE, creditAccountIds: [first.id, second.id, empty.id] })

    expect(batched.size).toBe(3)
    for (const account of [first, second, empty]) {
      const single = await service.getAccountExposure({ scope: SCOPE, creditAccountId: account.id })
      const grouped = batched.get(account.id)!
      expect(moneyEquals(single.exposure, grouped.exposure)).toBe(true)
      expect(moneyEquals(single.available!, grouped.available!)).toBe(true)
    }
    expect(snapshotMoney(batched.get(first.id)!.exposure)).toEqual({ amount: '79.51', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    expect(snapshotMoney(batched.get(empty.id)!.exposure)).toEqual({ amount: '0', currencyCode: 'USD', currencyDecimalPlaces: 2 })
  }, CASE_TIMEOUT_MS)

  describe('(g) Money columns', () => {
    it('stores a 4-dp input at the account precision, rounded half-up', async () => {
      const account = await seedAccount()
      const service = factoryWithStubbedTerms(database().em.fork())

      const reserve = await service.reserveCredit({
        scope: SCOPE,
        buyer: { customerId: account.customerId },
        amount: usd('12.3450', 4),
        sourceType: 'checkout',
        sourceId: randomUUID(),
        idempotencyKey: `rescale-${randomUUID()}`,
      })
      const adjust = await service.adjustCredit({
        scope: SCOPE,
        buyer: { customerId: account.customerId },
        amount: usd('-0.005', 3),
        note: 'rounding',
        idempotencyKey: `adjust:auto:${randomUUID()}`,
      })

      expect(await rawEntry(reserve.entry!.entryId)).toMatchObject({ amount: '12.35', places: 2 })
      expect(await rawEntry(adjust.entry.entryId)).toMatchObject({ amount: '-0.01', places: 2 })
    }, CASE_TIMEOUT_MS)

    it('stores an amount with more significant digits than a float holds exactly', async () => {
      const account = await seedAccount({ creditLimit: usd('99999999999999999999.99') })
      const service = factoryWithStubbedTerms(database().em.fork())

      const result = await service.reserveCredit({
        scope: SCOPE,
        buyer: { customerId: account.customerId },
        amount: usd('12345678901234567.89'),
        sourceType: 'checkout',
        sourceId: randomUUID(),
        idempotencyKey: `exact-${randomUUID()}`,
      })

      expect(Number('12345678901234567.89').toFixed(2)).not.toBe('12345678901234567.89')
      expect(await rawEntry(result.entry!.entryId)).toMatchObject({ amount: '12345678901234567.89', balance: '12345678901234567.89' })
      expect(snapshotMoney((await service.getAccountExposure({ scope: SCOPE, creditAccountId: account.id })).exposure).amount).toBe(
        '12345678901234567.89',
      )
    }, CASE_TIMEOUT_MS)

    it('an account and an entry round-trip through moneyToColumns and moneyFromColumns', async () => {
      const limit = usd('750.25')
      const account = await seedAccount({ creditLimit: limit })
      const service = factoryWithStubbedTerms(database().em.fork())
      const adjust = await service.adjustCredit({
        scope: SCOPE,
        buyer: { customerId: account.customerId },
        amount: usd('20.10'),
        note: 'round trip',
        idempotencyKey: `adjust:auto:${randomUUID()}`,
      })

      const em = database().em.fork()
      const storedAccount = await em.findOneOrFail(CustomerCreditAccount, { id: account.id })
      const storedEntry = await em.findOneOrFail(CustomerCreditLedgerEntry, { id: adjust.entry.entryId })

      expect(moneyEquals(moneyFromColumns(storedAccount.creditLimit), limit)).toBe(true)
      expect(moneyFromColumns(storedAccount.creditLimit).currency).toMatchObject({ code: 'USD', decimalPlaces: 2 })
      expect(moneyEquals(moneyFromColumns(storedEntry.amount), adjust.entry.amount)).toBe(true)
      expect(moneyEquals(moneyFromColumns(storedEntry.balanceAfter), adjust.entry.balanceAfter)).toBe(true)
      expect(snapshotMoney(moneyFromColumns(storedEntry.amount))).toEqual({ amount: '20.1', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    }, CASE_TIMEOUT_MS)

    it('the latest balance_after equals COALESCE(SUM(amount_amount), 0) after every kind of entry', async () => {
      const account = await seedAccount({ creditLimit: usd('500.00') })
      const service = factoryWithStubbedTerms(database().em.fork())
      const buyer = { customerId: account.customerId }
      const reserveKey = `checkout:${randomUUID()}`
      await service.reserveCredit({
        scope: SCOPE,
        buyer,
        amount: usd('200.00'),
        sourceType: 'checkout',
        sourceId: randomUUID(),
        idempotencyKey: reserveKey,
      })
      await service.settleCredit({
        scope: SCOPE,
        buyer,
        amount: usd('80.00'),
        sourceType: 'payment',
        sourceId: randomUUID(),
        idempotencyKey: `payment:${randomUUID()}`,
        reserveIdempotencyKey: reserveKey,
      })
      const release = await service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: reserveKey, reason: 'cancelled' })
      const adjust = await service.adjustCredit({
        scope: SCOPE,
        buyer,
        amount: usd('-15.00'),
        note: 'credit note',
        idempotencyKey: `adjust:auto:${randomUUID()}`,
      })

      expect(release.released).toBe(true)
      expect(await rawEntry(release.entryId!)).toMatchObject({ amount: '-120' })
      const latest = await rawEntry(adjust.entry.entryId)
      expect(moneyEquals(usd(latest.balance), await sqlExposure(account.id))).toBe(true)
      expect(moneyEquals(usd(latest.balance), usd('-15'))).toBe(true)
    }, CASE_TIMEOUT_MS)
  })

  it('(h) person and company ids resolve to the company account through em.execute inside an outer transaction', async () => {
    const personId = randomUUID()
    const companyId = randomUUID()
    const otherOrganizationCompanyId = randomUUID()
    await database().em.fork().execute(
      'insert into customer_entities (id, tenant_id, organization_id, kind) values (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)',
      [
        personId, TENANT_ID, ORG_ID, 'person',
        companyId, TENANT_ID, ORG_ID, 'company',
        otherOrganizationCompanyId, TENANT_ID, ORG_B_ID, 'company',
      ],
    )
    await seedAccount({ customerId: personId })
    const companyAccount = await seedAccount({ customerId: companyId })

    const result = await singleConnectionDatabase().em.fork().transactional(async (transaction) => {
      const service = factoryWithStubbedTerms(transaction)
      const reserved = await service.reserveCredit({
        scope: SCOPE,
        buyer: { customerIds: [personId, companyId] },
        amount: usd('10.00'),
        sourceType: 'checkout',
        sourceId: randomUUID(),
        idempotencyKey: `identity-${randomUUID()}`,
      })
      const foreignCompany = await service.checkCredit({
        scope: SCOPE,
        buyer: { customerIds: [personId, otherOrganizationCompanyId] },
        amount: usd('1.00'),
      })
      return { reserved, foreignCompany }
    })

    expect(result.reserved).toMatchObject({ reserved: true, check: { customerId: companyId, creditAccountId: companyAccount.id } })
    expect(result.foreignCompany.customerId).toBe(personId)
  }, CASE_TIMEOUT_MS)

  it('(i) a reserve locks the account row but leaves its updated_at unchanged, so an admin edit gets no false 409', async () => {
    const account = await seedAccount({ creditLimit: usd('500.00') })
    const readVersion = async () => {
      const rows = await database().em.fork().execute<Array<{ version: string }>>(
        'select updated_at::text as version from customer_credit_accounts where id = ?',
        [account.id],
      )
      return rows[0].version
    }
    const versionBefore = await readVersion()

    const reserved = await factoryWithStubbedTerms(database().em.fork()).reserveCredit({
      scope: SCOPE,
      buyer: { customerId: account.customerId },
      amount: usd('120.00'),
      sourceType: 'checkout',
      sourceId: randomUUID(),
      idempotencyKey: `version-${randomUUID()}`,
    })

    expect(reserved.reserved).toBe(true)
    expect(await entriesFor({ creditAccountId: account.id })).toHaveLength(1)
    expect(await readVersion()).toBe(versionBefore)
  }, CASE_TIMEOUT_MS)
  it('rejects denied credit scopes even when a real home-organization account exists', async () => {
    const account = await seedAccount()
    const scope = creditAccountScopeFromContext({
      auth: { tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: null,
      organizationScope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID },
    })
    expect(await findCreditAccountInScope(database().em.fork(), account.id, scope)).toBeNull()
  })

  it('allows only one simultaneous admin update with the same account version', async () => {
    const account = await seedAccount()
    const expectedVersion = account.updatedAt.toISOString()
    const actorId = randomUUID()
    let releaseFirstCheck!: () => void
    const firstCheckGate = new Promise<void>((resolve) => { releaseFirstCheck = resolve })
    let announceFirstCheck!: () => void
    const firstCheckReached = new Promise<void>((resolve) => { announceFirstCheck = resolve })
    let guardChecks = 0
    const update = (amount: string) => database().em.fork().transactional(async (transactionalEm) => {
      const container = {
        resolve: (name: string) => {
          if (name === 'em') return transactionalEm
          if (name === 'dataEngine') return { markOrmEntityChange: jest.fn() }
          if (name === 'commandOptimisticLockGuardService') return {
            enforce: async () => {
              guardChecks += 1
              if (guardChecks === 1) announceFirstCheck()
              await firstCheckGate
            },
          }
          throw new Error(`[internal] unexpected resolve ${name}`)
        },
      }
      const ctx = {
        container,
        transactionalEm,
        auth: { sub: actorId, tenantId: TENANT_ID, orgId: ORG_ID },
        organizationScope: { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID },
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
        request: new Request('http://localhost/credit-accounts', {
          headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: expectedVersion },
        }),
      } as unknown as CommandRuntimeContext
      return updateCreditAccountCommand.execute({
        id: account.id,
        creditLimit: { amount, currencyCode: 'USD' },
      }, ctx)
    })
    const first = update('1500')
    await firstCheckReached
    const second = update('2000')
    let secondWaitedForLock = false
    try {
      for (let attempt = 0; attempt < 100 && guardChecks === 1; attempt += 1) {
        const waiting = await database().em.fork().execute<Array<{ count: string }>>(
          "select count(*)::text as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%customer_credit_accounts%'",
        )
        if (Number(waiting[0].count) > 0) {
          secondWaitedForLock = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    } finally {
      releaseFirstCheck()
    }
    const outcomes = await Promise.allSettled([first, second])
    expect(secondWaitedForLock).toBe(true)
    expect(guardChecks).toBe(1)
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected')
    expect(rejected?.status).toBe('rejected')
    if (rejected?.status !== 'rejected') throw new Error('[internal] expected a conflicting admin update')
    expect(isCrudHttpError(rejected.reason)).toBe(true)
    expect(rejected.reason).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    const persisted = await database().em.fork().findOneOrFail(CustomerCreditAccount, { id: account.id })
    expect(['1500', '2000']).toContain(persisted.creditLimit.amount)
  }, CASE_TIMEOUT_MS)

})
