import { randomUUID } from 'node:crypto'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { handleOrderCreditLifecycle } from '../orderCreditLifecycle'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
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
})
