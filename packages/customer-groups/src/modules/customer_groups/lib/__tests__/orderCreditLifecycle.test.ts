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
import onOrderCancelled, { metadata as cancelledMetadata } from '../../subscribers/order-cancelled-credit'
import onOrderConfirmed, { metadata as confirmedMetadata } from '../../subscribers/order-confirmed-credit'
import onOrderDeleted, { metadata as deletedMetadata } from '../../subscribers/order-deleted-credit'
import onOrderRevived, { metadata as revivedMetadata } from '../../subscribers/order-revived-credit'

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
  function resolveService<T>(name: string): T {
    if (name === 'em') return rootManager as unknown as T
    if (name === 'customerCreditServiceFactory') return (() => credit) as unknown as T
    throw new Error(`[internal] Unexpected lifecycle service ${name}`)
  }
  const resolve = jest.fn(resolveService) as jest.MockedFunction<typeof resolveService>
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

describe('release on sales.order.cancelled', () => {
  it.each(['cancelled', 'canceled'])('a %s order releases every linked reservation with the note order_cancelled', async (status) => {
    const harness = lifecycleHarness((orderId) => ({ status, reservations: [reservation(orderId), reservation(orderId)] }))

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'cancelled')

    expect(harness.transaction.execute).toHaveBeenNthCalledWith(
      1,
      'select pg_advisory_xact_lock(hashtextextended(?, 0))',
      [`customer_groups_credit_lifecycle:${harness.orderId}`],
    )
    expect(harness.transaction.execute).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('tenant_id = ? and organization_id = ? and deleted_at is null'),
      [harness.orderId, harness.scope.tenantId, harness.scope.organizationId],
    )
    expect(findWithDecryption).toHaveBeenCalledWith(
      harness.transaction,
      expect.anything(),
      { ...harness.scope, linkedOrderId: harness.orderId, entryType: 'reserve' },
      { orderBy: { creditAccountId: 'asc', id: 'asc' } },
      harness.scope,
    )
    expect(harness.credit.releaseCredit.mock.calls).toEqual(harness.options.reservations!.map((row) => [
      { scope: harness.scope, reserveIdempotencyKey: row.idempotencyKey, reason: 'order_cancelled' },
    ]))
    expect(emitPendingCreditEvents).toHaveBeenCalledWith([
      expect.objectContaining({ eventId: 'customer_groups.credit.released' }),
      expect.objectContaining({ eventId: 'customer_groups.credit.released' }),
    ])
  })

  it('a stale cancellation delivered after a revival releases nothing', async () => {
    const harness = lifecycleHarness((orderId) => ({ status: 'on_hold', reservations: [reservation(orderId)] }))

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'cancelled')

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(harness.credit.releaseCredit).not.toHaveBeenCalled()
    expect(invalidateCrudCache).not.toHaveBeenCalled()
  })

  it('a cancelled order without a linked reservation writes nothing', async () => {
    const harness = lifecycleHarness(() => ({ status: 'cancelled', reservations: [] }))

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'cancelled')

    expect(findWithDecryption).toHaveBeenCalledTimes(1)
    expect(harness.rootManager.fork).toHaveBeenCalledTimes(1)
    expect(harness.credit.releaseCredit).not.toHaveBeenCalled()
    expect(emitPendingCreditEvents).toHaveBeenCalledWith([])
    expect(invalidateCrudCache).not.toHaveBeenCalled()
  })

  it('a replayed cancellation (same transitionId) releases nothing new', async () => {
    const harness = lifecycleHarness((orderId) => ({ status: 'cancelled', reservations: [reservation(orderId)], releaseOutcome: 'replay' }))

    await handleOrderCreditLifecycle({ ...harness.payload, transitionId: randomUUID() }, harness.ctx, 'cancelled')

    expect(harness.credit.releaseCredit).toHaveBeenCalledTimes(1)
    expect(emitPendingCreditEvents).toHaveBeenCalledWith([])
    expect(invalidateCrudCache).not.toHaveBeenCalled()
  })

  it('a cancelled order is not released by the deletion handler', async () => {
    const harness = lifecycleHarness((orderId) => ({ status: 'cancelled', reservations: [reservation(orderId)] }))

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'deleted')

    expect(harness.credit.releaseCredit).not.toHaveBeenCalled()
  })
})

describe('release on sales.order.deleted', () => {
  it('a missing order row releases every linked reservation with the note order_deleted', async () => {
    const harness = lifecycleHarness((orderId) => ({ status: null, reservations: [reservation(orderId)] }))

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'deleted')

    expect(harness.credit.releaseCredit).toHaveBeenCalledWith({
      scope: harness.scope,
      reserveIdempotencyKey: harness.options.reservations![0].idempotencyKey,
      reason: 'order_deleted',
    })
    expect(invalidateCrudCache).toHaveBeenCalledWith(
      expect.anything(),
      CREDIT_ACCOUNT_RESOURCE_KIND,
      { id: harness.options.reservations![0].creditAccountId, ...harness.scope },
      harness.scope.tenantId,
      'subscriber:customer_groups:order-credit-lifecycle:deleted',
    )
  })

  it.each(['confirmed', 'draft'])('a redelivery after the order exists again (%s) releases nothing', async (status) => {
    const harness = lifecycleHarness((orderId) => ({ status, reservations: [reservation(orderId)] }))

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'deleted')

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(harness.credit.releaseCredit).not.toHaveBeenCalled()
    expect(invalidateCrudCache).not.toHaveBeenCalled()
  })
})

describe('reinstatement on sales.order.confirmed and sales.order.revived', () => {
  it('a live order reserves the released amount under reinstate:<key> for the order and links it', async () => {
    const account: AccountRow = { id: randomUUID(), customerId: randomUUID() }
    const harness = lifecycleHarness((orderId) => {
      const row = reservation(orderId, account.id)
      return { status: 'confirmed', reservations: [row], releases: [releaseOf(row, '-60')], accounts: [account] }
    })
    const key = harness.options.reservations![0].idempotencyKey

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'reinstate')

    expect(harness.credit.reserveCredit).toHaveBeenCalledTimes(1)
    const reserveInput = harness.credit.reserveCredit.mock.calls[0][0] as unknown as Record<string, unknown>
    expect(reserveInput).toMatchObject({
      scope: harness.scope,
      buyer: { customerId: account.customerId },
      sourceType: 'order',
      sourceId: harness.orderId,
      idempotencyKey: `reinstate:${key}`,
    })
    expect(snapshotMoney(reserveInput.amount as Money)).toEqual(snapshotMoney(usd('60')))
    expect(harness.credit.linkCreditReservationToOrder).toHaveBeenCalledWith({
      scope: harness.scope,
      orderId: harness.orderId,
      idempotencyKey: `reinstate:${key}`,
    })
    expect(harness.credit.releaseCredit).not.toHaveBeenCalled()
    expect(invalidateCrudCache).toHaveBeenCalledWith(
      expect.anything(),
      CREDIT_ACCOUNT_RESOURCE_KIND,
      { id: account.id, ...harness.scope },
      harness.scope.tenantId,
      'subscriber:customer_groups:order-credit-lifecycle:reinstate',
    )
  })

  it('a first confirmation with no release writes nothing', async () => {
    const harness = lifecycleHarness((orderId) => ({ status: 'confirmed', reservations: [reservation(orderId)], releases: [] }))

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'reinstate')

    expect(findWithDecryption).toHaveBeenCalledTimes(2)
    expect(harness.credit.reserveCredit).not.toHaveBeenCalled()
    expect(harness.credit.linkCreditReservationToOrder).not.toHaveBeenCalled()
    expect(invalidateCrudCache).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'canceled'])('a stale confirmation after a second cancellation (%s) writes nothing', async (status) => {
    const harness = lifecycleHarness((orderId) => {
      const row = reservation(orderId)
      return { status, reservations: [row], releases: [releaseOf(row, '-60')] }
    })

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'reinstate')

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(harness.credit.reserveCredit).not.toHaveBeenCalled()
  })

  it('a missing order row writes nothing', async () => {
    const harness = lifecycleHarness((orderId) => {
      const row = reservation(orderId)
      return { status: null, reservations: [row], releases: [releaseOf(row, '-60')] }
    })

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'reinstate')

    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(harness.credit.reserveCredit).not.toHaveBeenCalled()
  })

  it('an existing unlinked reinstatement is only linked', async () => {
    const harness = lifecycleHarness((orderId) => {
      const row = reservation(orderId)
      return {
        status: 'on_hold',
        reservations: [row],
        releases: [releaseOf(row, '-60')],
        reinstatements: [{ idempotencyKey: `reinstate:${row.idempotencyKey}`, linkedOrderId: null }],
      }
    })

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'reinstate')

    expect(harness.credit.reserveCredit).not.toHaveBeenCalled()
    expect(harness.credit.linkCreditReservationToOrder).toHaveBeenCalledWith({
      scope: harness.scope,
      orderId: harness.orderId,
      idempotencyKey: `reinstate:${harness.options.reservations![0].idempotencyKey}`,
    })
    expect(invalidateCrudCache).not.toHaveBeenCalled()
  })

  it('a second cancel and revive cycle reserves under reinstate:reinstate:<key>', async () => {
    const account: AccountRow = { id: randomUUID(), customerId: randomUUID() }
    const harness = lifecycleHarness((orderId) => {
      const original = reservation(orderId, account.id, `checkout:${randomUUID()}`)
      const firstReinstatement = reservation(orderId, account.id, `reinstate:${original.idempotencyKey}`)
      return {
        status: 'confirmed',
        reservations: [original, firstReinstatement],
        releases: [releaseOf(original, '-60'), releaseOf(firstReinstatement, '-60')],
        reinstatements: [{ idempotencyKey: firstReinstatement.idempotencyKey, linkedOrderId: orderId }],
        accounts: [account],
      }
    })
    const firstKey = harness.options.reservations![1].idempotencyKey

    await handleOrderCreditLifecycle(harness.payload, harness.ctx, 'reinstate')

    expect(harness.credit.reserveCredit).toHaveBeenCalledTimes(1)
    expect(harness.credit.reserveCredit).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: `reinstate:${firstKey}` }))
    expect(`reinstate:${firstKey}`).toMatch(/^reinstate:reinstate:checkout:/)
    expect(harness.credit.linkCreditReservationToOrder).toHaveBeenCalledTimes(1)
  })

  it('a refusal reports, links nothing, notifies once per customer after commit and does not throw', async () => {
    const account: AccountRow = { id: randomUUID(), customerId: randomUUID() }
    const harness = lifecycleHarness((orderId) => {
      const first = reservation(orderId, account.id)
      const second = reservation(orderId, account.id)
      return {
        status: 'confirmed',
        reservations: [first, second],
        releases: [releaseOf(first, '-60'), releaseOf(second, '-10')],
        accounts: [account],
        reserveOutcome: 'refused',
      }
    })

    await expect(handleOrderCreditLifecycle(harness.payload, harness.ctx, 'reinstate')).resolves.toBeUndefined()

    expect(harness.credit.reserveCredit).toHaveBeenCalledTimes(2)
    expect(harness.credit.linkCreditReservationToOrder).not.toHaveBeenCalled()
    expect(reportTelemetryError).toHaveBeenCalledTimes(2)
    expect(reportTelemetryError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customer_groups',
      code: 'customer_groups.credit_reinstatement_refused',
      attributes: { ...harness.scope, orderId: harness.orderId, reason: 'on_hold' },
    })
    expect(notifyCreditReinstatementRefused).toHaveBeenCalledTimes(1)
    expect(notifyCreditReinstatementRefused).toHaveBeenCalledWith(
      harness.ctx,
      expect.anything(),
      harness.scope,
      harness.orderId,
      account.customerId,
    )
    const commitOrder = jest.mocked(emitPendingCreditEvents).mock.invocationCallOrder[0]
    expect(jest.mocked(notifyCreditReinstatementRefused).mock.invocationCallOrder[0]).toBeGreaterThan(commitOrder)
    expect(invalidateCrudCache).not.toHaveBeenCalled()
  })
})

describe('failures and invalid deliveries', () => {
  it('a failing release reports customer_groups.credit_order_lifecycle_failed and rethrows before events and flush', async () => {
    const harness = lifecycleHarness((orderId) => ({ status: 'cancelled', reservations: [reservation(orderId)], releaseOutcome: 'fail' }))

    await expect(handleOrderCreditLifecycle(harness.payload, harness.ctx, 'cancelled')).rejects.toThrow('[internal] release failed')

    expect(reportTelemetryError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customer_groups',
      code: 'customer_groups.credit_order_lifecycle_failed',
      attributes: { ...harness.scope, orderId: harness.orderId, action: 'cancelled' },
    })
    expect(emitPendingCreditEvents).not.toHaveBeenCalled()
    expect(invalidateCrudCache).not.toHaveBeenCalled()
    expect(notifyCreditReinstatementRefused).not.toHaveBeenCalled()
  })

  it.each([
    ['a missing tenant', { tenantId: null }, null],
    ['a non-uuid organization', { organizationId: 'org' }, null],
    ['a payload without an order id', {}, {}],
    ['a non-uuid order id', {}, { orderId: 'order-1' }],
  ])('%s returns without any read', async (_label, scopeOverride, payloadOverride) => {
    const harness = lifecycleHarness((orderId) => ({ status: 'cancelled', reservations: [reservation(orderId)] }))

    await handleOrderCreditLifecycle(payloadOverride ?? harness.payload, { ...harness.ctx, ...scopeOverride }, 'cancelled')

    expect(harness.ctx.resolve).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })
})

describe('order lifecycle subscribers', () => {
  it.each([
    { handler: onOrderCancelled, metadata: cancelledMetadata, event: 'sales.order.cancelled', id: 'customer_groups:order-cancelled-credit', status: 'cancelled', writes: 'release' },
    { handler: onOrderDeleted, metadata: deletedMetadata, event: 'sales.order.deleted', id: 'customer_groups:order-deleted-credit', status: null, writes: 'release' },
    { handler: onOrderConfirmed, metadata: confirmedMetadata, event: 'sales.order.confirmed', id: 'customer_groups:order-confirmed-credit', status: 'confirmed', writes: 'reserve' },
    { handler: onOrderRevived, metadata: revivedMetadata, event: 'sales.order.revived', id: 'customer_groups:order-revived-credit', status: 'on_hold', writes: 'reserve' },
  ])('$id stays persistent on $event and runs its lifecycle action', async ({ handler, metadata, event, id, status, writes }) => {
    expect(metadata).toEqual({ event, persistent: true, id })
    const account: AccountRow = { id: randomUUID(), customerId: randomUUID() }
    const harness = lifecycleHarness((orderId) => {
      const row = reservation(orderId, account.id)
      return { status, reservations: [row], releases: [releaseOf(row, '-60')], accounts: [account] }
    })

    await handler(harness.payload, harness.ctx)

    expect(harness.credit.releaseCredit).toHaveBeenCalledTimes(writes === 'release' ? 1 : 0)
    expect(harness.credit.reserveCredit).toHaveBeenCalledTimes(writes === 'reserve' ? 1 : 0)
  })
})
