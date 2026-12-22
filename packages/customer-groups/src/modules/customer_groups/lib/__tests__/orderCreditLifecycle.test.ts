import { randomUUID } from 'node:crypto'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { moneyToColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { restoreMoney, snapshotMoney, type Money } from '@open-mercato/shared/lib/money'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CREDIT_ACCOUNT_RESOURCE_KIND } from '../../commands/creditAccounts'
import { CustomerCreditAccount } from '../../data/entities'
import { emitPendingCreditEvents, type PendingCreditEvent } from '../../services/customerCreditService'
import { notifyCreditReinstatementRefused } from '../creditReinstatementNotification'
import { handleOrderCreditLifecycle } from '../orderCreditLifecycle'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('../../services/customerCreditService', () => ({ emitPendingCreditEvents: jest.fn() }))
jest.mock('../creditReinstatementNotification', () => ({ notifyCreditReinstatementRefused: jest.fn() }))

beforeEach(() => jest.resetAllMocks())

it.each([1, 50])('replays %i restored reservations with a constant number of scoped reads and no monetary writes', async (count) => {
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const orderId = randomUUID()
  const reservations = Array.from({ length: count }, () => ({
    id: randomUUID(),
    idempotencyKey: `checkout:${randomUUID()}`,
    creditAccountId: randomUUID(),
  }))
  const releases = reservations.map((reservation) => ({ relatedEntryId: reservation.id }))
  const existing = reservations.map((reservation) => ({
    idempotencyKey: `reinstate:${reservation.idempotencyKey}`,
    linkedOrderId: orderId,
  }))
  jest.mocked(findWithDecryption)
    .mockResolvedValueOnce(reservations)
    .mockResolvedValueOnce(releases)
    .mockResolvedValueOnce(existing)
  jest.mocked(findOneWithDecryption).mockRejectedValue(new Error('[internal] Unbatched credit replay read'))
  const credit = {
    reserveCredit: jest.fn(),
    releaseCredit: jest.fn(),
    linkCreditReservationToOrder: jest.fn(),
    drainPendingEvents: jest.fn(() => []),
  }
  const transaction = {
    execute: jest.fn(async (sql: string) => sql.includes('select status') ? [{ status: 'confirmed' }] : []),
  }
  const entityManager = {
    transactional: jest.fn(async (callback: (manager: typeof transaction) => Promise<unknown>) => callback(transaction)),
  }
  const rootManager = { fork: jest.fn(() => entityManager) }
  await handleOrderCreditLifecycle({ orderId }, {
    ...scope,
    resolve<T>(name: string): T {
      if (name === 'em') return rootManager as unknown as T
      if (name === 'customerCreditServiceFactory') return (() => credit) as unknown as T
      throw new Error('[internal] Unexpected lifecycle service')
    },
  }, 'reinstate')

  expect(findWithDecryption).toHaveBeenCalledTimes(3)
  expect(findWithDecryption).toHaveBeenLastCalledWith(
    transaction,
    expect.anything(),
    expect.objectContaining({
      ...scope,
      entryType: 'reserve',
      sourceType: 'order',
      sourceId: orderId,
      idempotencyKey: { $in: existing.map((entry) => entry.idempotencyKey) },
    }),
    undefined,
    scope,
  )
  expect(findOneWithDecryption).not.toHaveBeenCalled()
  expect(credit.reserveCredit).not.toHaveBeenCalled()
  expect(credit.releaseCredit).not.toHaveBeenCalled()
  expect(credit.linkCreditReservationToOrder).not.toHaveBeenCalled()
  expect(invalidateCrudCache).not.toHaveBeenCalled()
})

type ReservationRow = { id: string; idempotencyKey: string; creditAccountId: string; linkedOrderId: string }
type ReleaseRow = { id: string; relatedEntryId: string; amount: ReturnType<typeof moneyToColumns> }
type ReinstatementRow = { idempotencyKey: string; linkedOrderId: string | null }
type AccountRow = { id: string; customerId: string }

type HarnessOptions = {
  status: string | null
  reservations?: ReservationRow[]
  releases?: ReleaseRow[]
  reinstatements?: ReinstatementRow[]
  accounts?: AccountRow[]
  releaseOutcome?: 'released' | 'replay' | 'fail'
  reserveOutcome?: 'reserved' | 'refused'
  commitFails?: boolean
}

function usd(amount: string): Money {
  return restoreMoney({ amount, currencyCode: 'USD', currencyDecimalPlaces: 2 })
}

function creditEvent(
  eventId: 'customer_groups.credit.released' | 'customer_groups.credit.reserved',
  scope: { tenantId: string; organizationId: string },
  creditAccountId: string,
): PendingCreditEvent {
  return {
    eventId,
    payload: {
      ...scope,
      creditAccountId,
      customerId: randomUUID(),
      currencyCode: 'USD',
      entryId: randomUUID(),
      amount: snapshotMoney(usd('1')),
      exposureAfter: snapshotMoney(usd('1')),
    },
    options: { persistent: true },
  } as PendingCreditEvent
}

function reservation(orderId: string, creditAccountId: string = randomUUID(), idempotencyKey = `checkout:${randomUUID()}`): ReservationRow {
  return { id: randomUUID(), idempotencyKey, creditAccountId, linkedOrderId: orderId }
}

function releaseOf(row: ReservationRow, amount: string): ReleaseRow {
  return { id: randomUUID(), relatedEntryId: row.id, amount: moneyToColumns(usd(amount)) }
}

function lifecycleHarness(build: (orderId: string) => HarnessOptions) {
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const orderId = randomUUID()
  const options = build(orderId)
  const pending: PendingCreditEvent[] = []
  jest.mocked(findWithDecryption).mockImplementation((async (
    _manager: unknown,
    entity: unknown,
    where: Record<string, unknown>,
  ) => {
    if (entity === CustomerCreditAccount) return options.accounts ?? []
    if (where.entryType === 'release') return options.releases ?? []
    if (where.idempotencyKey) return options.reinstatements ?? []
    return options.reservations ?? []
  }) as unknown as typeof findWithDecryption)
  const credit = {
    releaseCredit: jest.fn(async (input: { reserveIdempotencyKey: string; reason?: string }) => {
      if (options.releaseOutcome === 'fail') throw new Error('[internal] release failed')
      if (options.releaseOutcome === 'replay') return { released: false, entryId: randomUUID() }
      const row = options.reservations?.find((entry) => entry.idempotencyKey === input.reserveIdempotencyKey)
      pending.push(creditEvent('customer_groups.credit.released', scope, row?.creditAccountId ?? randomUUID()))
      return { released: true, entryId: randomUUID() }
    }),
    reserveCredit: jest.fn(async (input: { buyer: { customerId: string } }) => {
      if (options.reserveOutcome === 'refused') {
        return { reserved: false, released: false, entry: null, check: { allowed: false, reason: 'on_hold' } }
      }
      const account = options.accounts?.find((entry) => entry.customerId === input.buyer.customerId)
      pending.push(creditEvent('customer_groups.credit.reserved', scope, account?.id ?? randomUUID()))
      return { reserved: true, released: false, entry: { entryId: randomUUID() }, check: { allowed: true, reason: 'ok' } }
    }),
    linkCreditReservationToOrder: jest.fn(async () => ({ linked: true, entryId: randomUUID() })),
    drainPendingEvents: jest.fn(() => pending.splice(0)),
  }
  const transaction = {
    execute: jest.fn(async (sql: string) => {
      if (!sql.includes('select status')) return []
      return options.status === null ? [] : [{ status: options.status }]
    }),
  }
  const entityManager = {
    transactional: jest.fn(async (callback: (manager: typeof transaction) => Promise<unknown>) => {
      const result = await callback(transaction)
      if (options.commitFails) throw new Error('[internal] commit failed')
      return result
    }),
  }
  const rootManager = { fork: jest.fn(() => entityManager) }
  const resolve = jest.fn(<T,>(name: string): T => {
    if (name === 'em') return rootManager as unknown as T
    if (name === 'customerCreditServiceFactory') return (() => credit) as unknown as T
    throw new Error(`[internal] Unexpected lifecycle service ${name}`)
  })
  const ctx = { ...scope, resolve }
  return { scope, orderId, options, payload: { orderId }, ctx, credit, transaction, rootManager }
}

describe('credit-account cache flush after a committed lifecycle pass', () => {
  it('flushes each written account once, after the events, with the credit-account resource kind', async () => {
    const sharedAccount = randomUUID()
    const otherAccount = randomUUID()
    const harness = lifecycleHarness((orderId) => ({
      status: 'cancelled',
      reservations: [reservation(orderId, sharedAccount), reservation(orderId, sharedAccount), reservation(orderId, otherAccount)],
    }))

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'cancelled')

    expect(harness.credit.releaseCredit).toHaveBeenCalledTimes(3)
    expect(invalidateCrudCache).toHaveBeenCalledTimes(2)
    for (const accountId of [sharedAccount, otherAccount]) {
      expect(invalidateCrudCache).toHaveBeenCalledWith(
        expect.objectContaining({ resolve: expect.any(Function) }),
        CREDIT_ACCOUNT_RESOURCE_KIND,
        { id: accountId, ...harness.scope },
        harness.scope.tenantId,
        'subscriber:customer_groups:order-credit-lifecycle:cancelled',
      )
    }
    const emitOrder = jest.mocked(emitPendingCreditEvents).mock.invocationCallOrder[0]
    for (const flushOrder of jest.mocked(invalidateCrudCache).mock.invocationCallOrder) {
      expect(flushOrder).toBeGreaterThan(emitOrder)
    }
    expect(CREDIT_ACCOUNT_RESOURCE_KIND).toBe('customer.groups.credit.account')
  })

  it('resolves the cache through the subscriber context', async () => {
    const harness = lifecycleHarness((orderId) => ({ status: 'cancelled', reservations: [reservation(orderId)] }))
    jest.mocked(invalidateCrudCache).mockImplementation(async (container) => {
      expect(() => container.resolve('cache')).toThrow('[internal] Unexpected lifecycle service cache')
    })

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'cancelled')

    expect(invalidateCrudCache).toHaveBeenCalledTimes(1)
    expect(harness.ctx.resolve).toHaveBeenCalledWith('cache')
  })

  it('flushes nothing when the pass writes nothing', async () => {
    const harness = lifecycleHarness((orderId) => ({ status: 'cancelled', reservations: [reservation(orderId)], releaseOutcome: 'replay' }))

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'cancelled')

    expect(harness.credit.releaseCredit).toHaveBeenCalledTimes(1)
    expect(emitPendingCreditEvents).toHaveBeenCalledWith([])
    expect(invalidateCrudCache).not.toHaveBeenCalled()
  })

  it('flushes nothing and emits nothing when the transaction does not commit', async () => {
    const harness = lifecycleHarness((orderId) => ({ status: 'cancelled', reservations: [reservation(orderId)], commitFails: true }))

    await expect(handleOrderCreditLifecycle(harness.payload, harness.ctx, 'cancelled')).rejects.toThrow('[internal] commit failed')

    expect(harness.credit.releaseCredit).toHaveBeenCalledTimes(1)
    expect(emitPendingCreditEvents).not.toHaveBeenCalled()
    expect(invalidateCrudCache).not.toHaveBeenCalled()
  })

  it('reports a failed flush and does not fail the event', async () => {
    const account: AccountRow = { id: randomUUID(), customerId: randomUUID() }
    const harness = lifecycleHarness((orderId) => {
      const row = reservation(orderId, account.id)
      return { status: 'confirmed', reservations: [row], releases: [releaseOf(row, '-60')], accounts: [account] }
    })
    const failure = new Error('[internal] cache down')
    jest.mocked(invalidateCrudCache).mockRejectedValue(failure)

    await expect(handleOrderCreditLifecycle(harness.payload, harness.ctx, 'reinstate')).resolves.toBeUndefined()

    expect(harness.credit.reserveCredit).toHaveBeenCalledTimes(1)
    expect(invalidateCrudCache).toHaveBeenCalledTimes(1)
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
    expect(reportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'customer_groups',
      code: 'customer_groups.credit_cache_invalidation_failed',
      attributes: { ...harness.scope, orderId: harness.orderId, action: 'reinstate' },
    })
  })
})
