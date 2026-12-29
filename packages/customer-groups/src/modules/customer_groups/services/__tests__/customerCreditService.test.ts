import { moneyEquals, snapshotMoney, type Money } from '@open-mercato/shared/lib/money'
import {
  COMPANY_ID,
  FakeCreditEntityManager,
  ORG_ID,
  OTHER_ORG_ID,
  PERSON_ID,
  SCOPE,
  TENANT_ID,
  money,
  seedAccount,
  seedCustomer,
  seedEntry,
  termsAllowing,
} from './creditServiceTestKit'

const mockEmitCustomerGroupsEvent = jest.fn(async (..._args: unknown[]) => {})

jest.mock('../../events', () => ({
  emitCustomerGroupsEvent: (...args: unknown[]) => mockEmitCustomerGroupsEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    em: { findOne: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options: unknown,
  ) => em.findOne(entity, where, options),
  findWithDecryption: (
    em: { find: (...args: unknown[]) => unknown },
    entity: unknown,
    where: unknown,
    options: unknown,
  ) => em.find(entity, where, options),
}))

import {
  CustomerCreditServiceError,
  DefaultCustomerCreditService,
  emitPendingCreditEvents,
  isCustomerCreditServiceError,
  type AdjustCreditInput,
  type ReserveCreditInput,
  type SettleCreditInput,
} from '../customerCreditService'
import type { CustomerGroupsService } from '../customerGroupsService'

function buildService(em: FakeCreditEntityManager, groups: CustomerGroupsService = termsAllowing(true)) {
  return new DefaultCustomerCreditService(em.asEntityManager(), groups)
}

const CHECKOUT_SESSION_ID = '66666666-6666-4666-8666-666666666666'
const ORDER_ID = '77777777-7777-4777-8777-777777777777'
const OTHER_ORDER_ID = '88888888-8888-4888-8888-888888888888'

function reserveInput(overrides: Partial<ReserveCreditInput> = {}): ReserveCreditInput {
  return {
    scope: SCOPE,
    buyer: { customerId: COMPANY_ID },
    amount: money('100.00'),
    sourceType: 'checkout',
    sourceId: CHECKOUT_SESSION_ID,
    idempotencyKey: 'checkout:attempt-1',
    ...overrides,
  }
}

function emittedEventIds(): string[] {
  return mockEmitCustomerGroupsEvent.mock.calls.map((call) => String(call[0]))
}

function hideKeyLookupOnce(service: DefaultCustomerCreditService) {
  const lookup = service as unknown as { findEntryByKey: (...args: unknown[]) => Promise<unknown> }
  return jest.spyOn(lookup, 'findEntryByKey').mockResolvedValueOnce(null)
}

function expectMoney(actual: Money | null | undefined, amount: string, decimalPlaces = 2) {
  expect(actual).not.toBeNull()
  expect(snapshotMoney(actual as Money)).toEqual({ amount, currencyCode: 'USD', currencyDecimalPlaces: decimalPlaces })
}

describe('customerCreditService', () => {
  beforeEach(() => {
    mockEmitCustomerGroupsEvent.mockClear()
  })

  describe('isCustomerCreditServiceError', () => {
    test('recognises the error by name and code, also as a plain object from another bundle', () => {
      expect(isCustomerCreditServiceError(new CustomerCreditServiceError('no_account', '[internal] none'))).toBe(true)
      expect(isCustomerCreditServiceError({ name: 'CustomerCreditServiceError', code: 'idempotency_key_mismatch' })).toBe(true)
    })

    test('refuses other errors and unknown codes', () => {
      expect(isCustomerCreditServiceError(new Error('boom'))).toBe(false)
      expect(isCustomerCreditServiceError({ name: 'CustomerCreditServiceError', code: 'something_else' })).toBe(false)
      expect(isCustomerCreditServiceError({ name: 'OtherError', code: 'no_account' })).toBe(false)
      expect(isCustomerCreditServiceError(null)).toBe(false)
      expect(isCustomerCreditServiceError('no_account')).toBe(false)
    })
  })

  describe('checkCredit', () => {
    test('not_permitted wins even when an account exists, and names the account', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)

      const check = await buildService(em, termsAllowing(false)).checkCredit({
        scope: SCOPE,
        buyer: { customerId: COMPANY_ID },
        amount: money('10.00'),
      })

      expect(check).toMatchObject({ allowed: false, reason: 'not_permitted', creditAccountId: account.id, exposure: null, available: null })
      expectMoney(check.creditLimit, '500')
    })

    test('no_account when no live account exists in the requested currency', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em, { currencyCode: 'EUR' })
      seedAccount(em, { deletedAt: new Date() })

      const check = await buildService(em).checkCredit({ scope: SCOPE, buyer: { customerId: COMPANY_ID }, amount: money('10.00') })

      expect(check).toEqual({
        allowed: false,
        reason: 'no_account',
        customerId: COMPANY_ID,
        creditAccountId: null,
        creditLimit: null,
        exposure: null,
        available: null,
        currencyCode: 'USD',
      })
    })

    test('on_hold refuses regardless of exposure', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em, { isOnHold: true, creditLimit: '1000.00' })

      const check = await buildService(em).checkCredit({ scope: SCOPE, buyer: { customerId: COMPANY_ID }, amount: money('1.00') })

      expect(check).toMatchObject({ allowed: false, reason: 'on_hold' })
    })

    test('limit_exceeded when exposure plus the amount is above the limit', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em, { creditLimit: '100.00' })
      seedEntry(em, account, { amount: '60.00' })

      const check = await buildService(em).checkCredit({ scope: SCOPE, buyer: { customerId: COMPANY_ID }, amount: money('40.01') })

      expect(check).toMatchObject({ allowed: false, reason: 'limit_exceeded' })
      expectMoney(check.exposure, '60')
      expectMoney(check.available, '40')
    })

    test('ok at exactly the limit, with limit, exposure and available as Money', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em, { creditLimit: '100.00' })
      seedEntry(em, account, { amount: '60.00' })

      const check = await buildService(em).checkCredit({ scope: SCOPE, buyer: { customerId: COMPANY_ID }, amount: money('40.00') })

      expect(check).toMatchObject({ allowed: true, reason: 'ok', creditAccountId: account.id, currencyCode: 'USD' })
      expectMoney(check.creditLimit, '100')
      expectMoney(check.exposure, '60')
      expectMoney(check.available, '40')
    })

    test('rescales the input half-up to the account precision before comparing', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em, { creditLimit: '100.00' })
      const service = buildService(em)

      const belowHalf = await service.checkCredit({ scope: SCOPE, buyer: { customerId: COMPANY_ID }, amount: money('100.0049', 'USD', 4) })
      const atHalf = await service.checkCredit({ scope: SCOPE, buyer: { customerId: COMPANY_ID }, amount: money('100.005', 'USD', 3) })

      expect(belowHalf.reason).toBe('ok')
      expect(atHalf.reason).toBe('limit_exceeded')
    })

    test('another tenant or organization never sees the account', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)

      const otherTenant = await service.checkCredit({
        scope: { tenantId: '99999999-9999-4999-8999-999999999999', organizationId: ORG_ID },
        buyer: { customerId: COMPANY_ID },
        amount: money('1.00'),
      })
      const otherOrganization = await service.checkCredit({
        scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
        buyer: { customerId: COMPANY_ID },
        amount: money('1.00'),
      })

      expect(otherTenant.reason).toBe('no_account')
      expect(otherOrganization.reason).toBe('no_account')
    })

    test('passes the full buyer identity and the organization to resolveTerms', async () => {
      const em = new FakeCreditEntityManager()
      seedCustomer(em, PERSON_ID, 'person')
      seedCustomer(em, COMPANY_ID, 'company')
      seedAccount(em)
      const groups = termsAllowing(true)

      const check = await buildService(em, groups).checkCredit({
        scope: SCOPE,
        buyer: { customerIds: [PERSON_ID, COMPANY_ID] },
        amount: money('1.00'),
      })

      expect(check.customerId).toBe(COMPANY_ID)
      expect(groups.resolveTerms).toHaveBeenCalledWith({
        customerId: null,
        customerIds: [PERSON_ID, COMPANY_ID],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
    })

    test('a single customerId reaches resolveTerms with the organization', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const groups = termsAllowing(true)

      await buildService(em, groups).checkCredit({ scope: SCOPE, buyer: { customerId: COMPANY_ID }, amount: money('1.00') })

      expect(groups.resolveTerms).toHaveBeenCalledWith({ customerId: COMPANY_ID, tenantId: TENANT_ID, organizationId: ORG_ID })
      expect(em.executedSql.some((sql) => sql.includes('customer_entities'))).toBe(false)
    })

    test('a person without a company uses the person account', async () => {
      const em = new FakeCreditEntityManager()
      seedCustomer(em, PERSON_ID, 'person')
      const account = seedAccount(em, { customerId: PERSON_ID })

      const check = await buildService(em).checkCredit({ scope: SCOPE, buyer: { customerIds: [PERSON_ID] }, amount: money('1.00') })

      expect(check).toMatchObject({ reason: 'ok', customerId: PERSON_ID, creditAccountId: account.id })
    })

    test.each([
      ['an empty customerIds', { customerIds: [] }],
      ['customerIds naming no live customer of the scope', { customerIds: [PERSON_ID, COMPANY_ID] }],
      ['a customerId that is not a uuid', { customerId: 'customer-1' }],
    ])('invalid_buyer for %s', async (_label, buyer) => {
      const em = new FakeCreditEntityManager()
      seedCustomer(em, COMPANY_ID, 'company', { organizationId: OTHER_ORG_ID })
      seedCustomer(em, PERSON_ID, 'person', { deletedAt: new Date() })

      await expect(
        buildService(em).checkCredit({ scope: SCOPE, buyer, amount: money('1.00') }),
      ).rejects.toMatchObject({ name: 'CustomerCreditServiceError', code: 'invalid_buyer' })
    })

    test('takes no lock and writes nothing', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)

      await buildService(em).checkCredit({ scope: SCOPE, buyer: { customerId: COMPANY_ID }, amount: money('1.00') })

      expect(em.lockedAccountReads).toHaveLength(0)
      expect(em.entries).toHaveLength(0)
      expect(em.isInTransaction()).toBe(false)
    })
  })

  describe('getAccountExposure', () => {
    test('reports the ledger exposure even when the terms forbid purchase on account', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em, { creditLimit: '500.00' })
      seedEntry(em, account, { amount: '120.00' })
      seedEntry(em, account, { amount: '-20.50' })
      const groups = termsAllowing(false)

      const view = await buildService(em, groups).getAccountExposure({ scope: SCOPE, creditAccountId: String(account.id) })

      expectMoney(view.exposure, '99.5')
      expectMoney(view.available, '400.5')
      expect(groups.resolveTerms).not.toHaveBeenCalled()
    })

    test('an account without entries has exposure zero in its own currency and precision', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em, { currencyCode: 'KWD', decimalPlaces: 3, creditLimit: '10.000' })

      const view = await buildService(em).getAccountExposure({ scope: SCOPE, creditAccountId: String(account.id) })

      expect(snapshotMoney(view.exposure)).toEqual({ amount: '0', currencyCode: 'KWD', currencyDecimalPlaces: 3 })
      expect(moneyEquals(view.available as Money, money('10', 'KWD', 3))).toBe(true)
    })

    test('exposure below zero is reported as is (prepaid credit)', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em, { creditLimit: '100.00' })
      seedEntry(em, account, { amount: '-30.00' })

      const view = await buildService(em).getAccountExposure({ scope: SCOPE, creditAccountId: String(account.id) })

      expectMoney(view.exposure, '-30')
      expectMoney(view.available, '130')
    })

    test('answers no_account for an account of another organization', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em, { organizationId: OTHER_ORG_ID })

      await expect(
        buildService(em).getAccountExposure({ scope: SCOPE, creditAccountId: String(account.id) }),
      ).rejects.toMatchObject({ code: 'no_account' })
    })
  })

  describe('getAccountExposures', () => {
    test('one grouped query answers every account the scope can see', async () => {
      const em = new FakeCreditEntityManager()
      const first = seedAccount(em, { creditLimit: '500.00' })
      const second = seedAccount(em, { creditLimit: '300.00', customerId: PERSON_ID })
      const empty = seedAccount(em, { creditLimit: '50.00', currencyCode: 'EUR' })
      const foreign = seedAccount(em, { organizationId: OTHER_ORG_ID })
      seedEntry(em, first, { amount: '100.00' })
      seedEntry(em, first, { amount: '-20.50' })
      seedEntry(em, second, { amount: '50.00' })
      seedEntry(em, foreign, { amount: '1.00' })
      const service = buildService(em)

      const views = await service.getAccountExposures({
        scope: SCOPE,
        creditAccountIds: [String(first.id), String(second.id), String(empty.id), String(foreign.id), String(first.id)],
      })

      expect(Array.from(views.keys()).sort()).toEqual([first.id, second.id, empty.id].map(String).sort())
      expectMoney(views.get(String(first.id))?.exposure, '79.5')
      expectMoney(views.get(String(second.id))?.available, '250')
      expect(snapshotMoney(views.get(String(empty.id))!.exposure)).toEqual({ amount: '0', currencyCode: 'EUR', currencyDecimalPlaces: 2 })
      const groupedQueries = em.executedSql.filter((sql) => sql.includes('group by credit_account_id'))
      expect(groupedQueries).toHaveLength(1)

      for (const account of [first, second, empty]) {
        const single = await service.getAccountExposure({ scope: SCOPE, creditAccountId: String(account.id) })
        const batched = views.get(String(account.id))!
        expect(moneyEquals(single.exposure, batched.exposure)).toBe(true)
        expect(moneyEquals(single.available as Money, batched.available as Money)).toBe(true)
      }
    })

    test('an empty id list answers an empty map without a query', async () => {
      const em = new FakeCreditEntityManager()

      const views = await buildService(em).getAccountExposures({ scope: SCOPE, creditAccountIds: [] })

      expect(views.size).toBe(0)
      expect(em.executedSql).toHaveLength(0)
    })
  })

  describe('reserveCredit', () => {
    test('appends a reserve entry under the lock and emits credit.reserved after commit', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em, { creditLimit: '500.00' })
      seedEntry(em, account, { amount: '50.00' })

      const result = await buildService(em).reserveCredit(reserveInput())

      expect(result).toMatchObject({ reserved: true, released: false })
      expect(result.check).toMatchObject({ allowed: true, reason: 'ok', creditAccountId: account.id, customerId: COMPANY_ID })
      expectMoney(result.check.exposure, '150')
      expectMoney(result.check.available, '350')
      expect(em.lockedAccountReads).toEqual([account])
      expect(em.savepoints).toBe(1)
      expect(em.savepointOptions).toEqual([{ clear: true }])
      const stored = em.entries.find((entry) => entry.idempotencyKey === 'checkout:attempt-1')!
      expect(stored).toMatchObject({
        id: result.entry?.entryId,
        creditAccountId: account.id,
        entryType: 'reserve',
        amount: { amount: '100', currencyCode: 'USD', currencyDecimalPlaces: 2 },
        balanceAfter: { amount: '150', currencyCode: 'USD', currencyDecimalPlaces: 2 },
        sourceType: 'checkout',
        sourceId: CHECKOUT_SESSION_ID,
        createdByActorType: 'system',
      })
      expect(typeof stored.id).toBe('string')
      expect(mockEmitCustomerGroupsEvent).toHaveBeenCalledTimes(1)
      expect(mockEmitCustomerGroupsEvent).toHaveBeenCalledWith(
        'customer_groups.credit.reserved',
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          creditAccountId: account.id,
          customerId: COMPANY_ID,
          currencyCode: 'USD',
          entryId: stored.id,
          amount: { amount: '100', currencyCode: 'USD', currencyDecimalPlaces: 2 },
          exposureAfter: { amount: '150', currencyCode: 'USD', currencyDecimalPlaces: 2 },
          sourceType: 'checkout',
          sourceId: CHECKOUT_SESSION_ID,
          relatedEntryId: null,
          linkedOrderId: null,
        },
        { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID },
      )
    })

    test.each([
      ['0.005', 3, '0.01'],
      ['10.0049', 4, '10'],
      ['10.0050', 4, '10.01'],
    ])('rescales %s (dp %i) half-up to the account precision before storing', async (amount, decimalPlaces, stored) => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)

      const result = await buildService(em).reserveCredit(reserveInput({ amount: money(amount, 'USD', decimalPlaces) }))

      expect(result.reserved).toBe(true)
      expectMoney(result.entry?.amount, stored)
      expect(em.entries[0].amount).toEqual({ amount: stored, currencyCode: 'USD', currencyDecimalPlaces: 2 })
    })

    test.each([['0'], ['-1'], ['-0.01']])('refuses an amount of %s with invalid_amount before any lock', async (amount) => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)

      await expect(buildService(em).reserveCredit(reserveInput({ amount: money(amount) }))).rejects.toMatchObject({
        code: 'invalid_amount',
      })
      expect(em.lockedAccountReads).toHaveLength(0)
      expect(em.entries).toHaveLength(0)
    })

    test('refuses an amount that rescales to zero with invalid_amount and writes nothing', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)

      await expect(
        buildService(em).reserveCredit(reserveInput({ amount: money('0.004', 'USD', 3) })),
      ).rejects.toMatchObject({ code: 'invalid_amount' })
      expect(em.entries).toHaveLength(0)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('accepts only the checkout and order source types', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)

      await expect(
        // @ts-expect-error reserveCredit narrows sourceType to 'checkout' | 'order'
        service.reserveCredit(reserveInput({ sourceType: 'invoice' })),
      ).rejects.toThrow('[internal] reserveCredit: unsupported sourceType invoice')
      await expect(
        service.reserveCredit(reserveInput({ sourceType: 'order', sourceId: ORDER_ID, idempotencyKey: 'reinstate:checkout:attempt-1' })),
      ).resolves.toMatchObject({ reserved: true })
      expect(em.entries).toHaveLength(1)
    })

    test('on_hold refuses without writing or emitting', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em, { isOnHold: true, creditLimit: '1000.00' })

      const result = await buildService(em).reserveCredit(reserveInput())

      expect(result).toMatchObject({ reserved: false, released: false, entry: null, check: { allowed: false, reason: 'on_hold' } })
      expect(em.entries).toHaveLength(0)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('limit_exceeded refuses without writing and emits credit.limit_exceeded with the rescaled amount', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em, { creditLimit: '100.00' })
      seedEntry(em, account, { amount: '60.00' })

      const result = await buildService(em).reserveCredit(reserveInput({ amount: money('40.005', 'USD', 3) }))

      expect(result).toMatchObject({ reserved: false, entry: null, check: { allowed: false, reason: 'limit_exceeded' } })
      expect(em.entries).toHaveLength(1)
      expect(mockEmitCustomerGroupsEvent).toHaveBeenCalledTimes(1)
      expect(mockEmitCustomerGroupsEvent).toHaveBeenCalledWith(
        'customer_groups.credit.limit_exceeded',
        {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          creditAccountId: account.id,
          customerId: COMPANY_ID,
          currencyCode: 'USD',
          requestedAmount: { amount: '40.01', currencyCode: 'USD', currencyDecimalPlaces: 2 },
          exposure: { amount: '60', currencyCode: 'USD', currencyDecimalPlaces: 2 },
          creditLimit: { amount: '100', currencyCode: 'USD', currencyDecimalPlaces: 2 },
          sourceType: 'checkout',
          sourceId: CHECKOUT_SESSION_ID,
        },
        { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID },
      )
    })

    test('not_permitted refuses before any lock and emits nothing', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)

      const result = await buildService(em, termsAllowing(false)).reserveCredit(reserveInput())

      expect(result.check).toMatchObject({ allowed: false, reason: 'not_permitted', creditAccountId: account.id })
      expect(em.lockedAccountReads).toHaveLength(0)
      expect(em.isInTransaction()).toBe(false)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('no_account when the buyer has no live account in the currency', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em, { currencyCode: 'EUR' })

      const result = await buildService(em).reserveCredit(reserveInput())

      expect(result).toMatchObject({ reserved: false, entry: null, check: { allowed: false, reason: 'no_account', currencyCode: 'USD' } })
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('resolves the company account when customerIds carries the person and the company', async () => {
      const em = new FakeCreditEntityManager()
      seedCustomer(em, PERSON_ID, 'person')
      seedCustomer(em, COMPANY_ID, 'company')
      seedAccount(em, { customerId: PERSON_ID })
      const companyAccount = seedAccount(em, { customerId: COMPANY_ID })

      const result = await buildService(em).reserveCredit(reserveInput({ buyer: { customerIds: [PERSON_ID, COMPANY_ID] } }))

      expect(result.entry?.creditAccountId).toBe(companyAccount.id)
      expect(result.check.customerId).toBe(COMPANY_ID)
    })

    test('rule 1: the same key with the same amount, currency and source returns the original entry', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      const first = await service.reserveCredit(reserveInput({ amount: money('10.00') }))
      mockEmitCustomerGroupsEvent.mockClear()

      const replay = await service.reserveCredit(reserveInput({ amount: money('10.004', 'USD', 3) }))

      expect(replay).toMatchObject({ reserved: true, released: false, entry: { entryId: first.entry?.entryId } })
      expect(replay.check).toMatchObject({ allowed: true, reason: 'ok' })
      expectMoney(replay.check.exposure, '10')
      expect(em.entries).toHaveLength(1)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test.each([
      ['another amount', { amount: money('11.00') }],
      ['another source id', { sourceId: ORDER_ID }],
      ['another source type', { sourceType: 'order' as const }],
    ])('rule 2: the same key with %s answers idempotency_key_mismatch', async (_label, change) => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      await service.reserveCredit(reserveInput({ amount: money('10.00') }))

      await expect(service.reserveCredit(reserveInput({ amount: money('10.00'), ...change }))).rejects.toMatchObject({
        name: 'CustomerCreditServiceError',
        code: 'idempotency_key_mismatch',
      })
      expect(em.entries).toHaveLength(1)
    })

    test('rule 2: a key already used by another entry type answers idempotency_key_mismatch', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)
      seedEntry(em, account, { idempotencyKey: 'checkout:attempt-1', entryType: 'adjust' })

      await expect(buildService(em).reserveCredit(reserveInput())).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
    })

    test('a key of another organization is never replayed as this reservation', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const foreign = seedAccount(em, { organizationId: OTHER_ORG_ID })
      seedEntry(em, foreign, {
        entryType: 'reserve',
        amount: '100.00',
        idempotencyKey: 'checkout:attempt-1',
        sourceType: 'checkout',
        sourceId: CHECKOUT_SESSION_ID,
      })

      await expect(buildService(em).reserveCredit(reserveInput())).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
      expect(em.entries).toHaveLength(1)
    })

    test('a key reserved for another company of the same organization answers idempotency_key_mismatch', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const otherCompany = seedAccount(em, { customerId: PERSON_ID })
      seedEntry(em, otherCompany, {
        entryType: 'reserve',
        amount: '100.00',
        idempotencyKey: 'checkout:attempt-1',
        sourceType: 'checkout',
        sourceId: CHECKOUT_SESSION_ID,
      })
      const service = buildService(em)

      await expect(service.reserveCredit(reserveInput())).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
      hideKeyLookupOnce(service)
      await expect(service.reserveCredit(reserveInput())).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
      expect(em.entries).toHaveLength(1)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('rule 3: a released key is not reusable, and the check describes the account now', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em, { creditLimit: '500.00' })
      const service = buildService(em)
      const first = await service.reserveCredit(reserveInput())
      await service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: 'checkout:attempt-1', reason: 'payment failed' })
      mockEmitCustomerGroupsEvent.mockClear()

      const replay = await service.reserveCredit(reserveInput())

      expect(replay).toMatchObject({ reserved: false, released: true, entry: { entryId: first.entry?.entryId } })
      expect(replay.check).toMatchObject({ allowed: true, reason: 'ok' })
      expectMoney(replay.check.exposure, '0')
      expect(em.entries).toHaveLength(2)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('a replay check reports a hold placed after the reservation; reason ok only with allowed', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)
      const service = buildService(em)
      await service.reserveCredit(reserveInput())
      account.isOnHold = true

      const replay = await service.reserveCredit(reserveInput())

      expect(replay).toMatchObject({ reserved: true, released: false })
      expect(replay.check).toMatchObject({ allowed: false, reason: 'on_hold' })
    })

    test('a lost unique-key race resolves in the live transaction as a replay', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      const first = await service.reserveCredit(reserveInput())
      mockEmitCustomerGroupsEvent.mockClear()
      hideKeyLookupOnce(service)

      const replay = await service.reserveCredit(reserveInput())

      expect(replay).toMatchObject({ reserved: true, entry: { entryId: first.entry?.entryId } })
      expect(em.entries).toHaveLength(1)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('a lost unique-key race against another organization answers idempotency_key_mismatch', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const foreign = seedAccount(em, { organizationId: OTHER_ORG_ID })
      seedEntry(em, foreign, {
        entryType: 'reserve',
        amount: '100.00',
        idempotencyKey: 'checkout:attempt-1',
        sourceType: 'checkout',
        sourceId: CHECKOUT_SESSION_ID,
      })
      const service = buildService(em)
      hideKeyLookupOnce(service)

      await expect(service.reserveCredit(reserveInput())).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
      expect(em.entries).toHaveLength(1)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })
  })

  describe('releaseCredit', () => {
    async function reserved(em: FakeCreditEntityManager, amount = '100.00') {
      const service = buildService(em)
      const reservation = await service.reserveCredit(reserveInput({ amount: money(amount) }))
      mockEmitCustomerGroupsEvent.mockClear()
      return { service, reservation }
    }

    test('releases the open amount under release:<key> and emits credit.released once', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)
      const { service, reservation } = await reserved(em)

      const first = await service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: 'checkout:attempt-1', reason: 'payment failed' })
      const second = await service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: 'checkout:attempt-1', reason: 'again' })

      expect(first.released).toBe(true)
      expect(second).toEqual({ released: false, entryId: first.entryId })
      const release = em.entries.find((entry) => entry.id === first.entryId)!
      expect(release).toMatchObject({
        entryType: 'release',
        idempotencyKey: 'release:checkout:attempt-1',
        relatedEntryId: reservation.entry?.entryId,
        amount: { amount: '-100', currencyCode: 'USD', currencyDecimalPlaces: 2 },
        balanceAfter: { amount: '0', currencyCode: 'USD', currencyDecimalPlaces: 2 },
        sourceType: 'checkout',
        sourceId: CHECKOUT_SESSION_ID,
        createdByActorType: 'system',
        note: 'payment failed',
      })
      expect(em.lockedAccountReads.at(-1)).toBe(account)
      expect(emittedEventIds()).toEqual(['customer_groups.credit.released'])
    })

    test('releases only the open amount after a partial settle', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)
      const { service, reservation } = await reserved(em)
      seedEntry(em, account, { entryType: 'settle', amount: '-40.00', relatedEntryId: reservation.entry?.entryId })

      const result = await service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: 'checkout:attempt-1', reason: 'cancelled' })

      expect(result.released).toBe(true)
      expect(em.entries.find((entry) => entry.id === result.entryId)?.amount).toEqual({
        amount: '-60',
        currencyCode: 'USD',
        currencyDecimalPlaces: 2,
      })
    })

    test('writes nothing after a full settle', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)
      const { service, reservation } = await reserved(em)
      seedEntry(em, account, { entryType: 'settle', amount: '-100.00', relatedEntryId: reservation.entry?.entryId })

      const result = await service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: 'checkout:attempt-1', reason: 'cancelled' })

      expect(result).toEqual({ released: false, entryId: null })
      expect(em.entries).toHaveLength(2)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('an unknown key, or a key of another organization, is a no-op without a lock', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const { service } = await reserved(em)
      const locksBefore = em.lockedAccountReads.length

      await expect(
        service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: 'checkout:unknown', reason: 'x' }),
      ).resolves.toEqual({ released: false, entryId: null })
      await expect(
        service.releaseCredit({
          scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
          reserveIdempotencyKey: 'checkout:attempt-1',
          reason: 'x',
        }),
      ).resolves.toEqual({ released: false, entryId: null })
      expect(em.lockedAccountReads).toHaveLength(locksBefore)
      expect(em.entries).toHaveLength(1)
    })

    test('a release key held by an unrelated entry answers idempotency_key_mismatch', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)
      const { service } = await reserved(em)
      seedEntry(em, account, { idempotencyKey: 'release:checkout:attempt-1', entryType: 'adjust' })

      await expect(
        service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: 'checkout:attempt-1', reason: 'x' }),
      ).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
    })
  })

  describe('linkCreditReservationToOrder', () => {
    test('links once; the same order again is a no-op; another order is a mismatch', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      const reservation = await service.reserveCredit(reserveInput())
      mockEmitCustomerGroupsEvent.mockClear()

      const linked = await service.linkCreditReservationToOrder({ scope: SCOPE, idempotencyKey: 'checkout:attempt-1', orderId: ORDER_ID })
      const again = await service.linkCreditReservationToOrder({ scope: SCOPE, idempotencyKey: 'checkout:attempt-1', orderId: ORDER_ID })

      expect(linked).toEqual({ linked: true, entryId: reservation.entry?.entryId })
      expect(again).toEqual({ linked: false, entryId: reservation.entry?.entryId })
      expect(em.entries[0].linkedOrderId).toBe(ORDER_ID)
      await expect(
        service.linkCreditReservationToOrder({ scope: SCOPE, idempotencyKey: 'checkout:attempt-1', orderId: OTHER_ORDER_ID }),
      ).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
      expect(em.entries[0].linkedOrderId).toBe(ORDER_ID)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('an unknown key answers { linked: false, entryId: null } and writes nothing', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)

      const result = await buildService(em).linkCreditReservationToOrder({
        scope: SCOPE,
        idempotencyKey: 'checkout:unknown',
        orderId: ORDER_ID,
      })

      expect(result).toEqual({ linked: false, entryId: null })
      expect(em.lockedAccountReads).toHaveLength(0)
    })

    test('another organization linking this key is a no-op', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      await service.reserveCredit(reserveInput())

      const result = await service.linkCreditReservationToOrder({
        scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
        idempotencyKey: 'checkout:attempt-1',
        orderId: OTHER_ORDER_ID,
      })

      expect(result).toEqual({ linked: false, entryId: null })
      expect(em.entries[0].linkedOrderId ?? null).toBeNull()
    })
  })

  describe('events on a joined transaction', () => {
    test('queues the events of a call that joins an open transaction until the caller drains them', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em, { creditLimit: '150.00' })
      const service = buildService(em)
      await em.begin()

      await service.reserveCredit(reserveInput())
      await service.reserveCredit(reserveInput({ idempotencyKey: 'checkout:attempt-2' }))
      await service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: 'checkout:attempt-1', reason: 'compensation' })
      await em.commit()

      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
      const drained = service.drainPendingEvents()
      expect(drained.map((event) => event.eventId)).toEqual([
        'customer_groups.credit.reserved',
        'customer_groups.credit.limit_exceeded',
        'customer_groups.credit.released',
      ])
      for (const event of drained) {
        expect(event.options).toEqual({ persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID })
        expect(event.payload).toMatchObject({ tenantId: TENANT_ID, organizationId: ORG_ID })
      }
      expect(service.drainPendingEvents()).toEqual([])

      await emitPendingCreditEvents(drained)
      expect(mockEmitCustomerGroupsEvent.mock.calls).toEqual(
        drained.map((event) => [event.eventId, event.payload, event.options]),
      )
    })

    test('a call that opened its own transaction leaves nothing to drain', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)

      await service.reserveCredit(reserveInput())

      expect(emittedEventIds()).toEqual(['customer_groups.credit.reserved'])
      expect(service.drainPendingEvents()).toEqual([])
    })
  })

  describe('settleCredit', () => {
    const PAYMENT_ID = '99999999-9999-4999-8999-999999999999'

    function settleInput(overrides: Partial<SettleCreditInput> = {}): SettleCreditInput {
      return {
        scope: SCOPE,
        buyer: { customerId: COMPANY_ID },
        amount: money('40.00'),
        sourceType: 'payment',
        sourceId: PAYMENT_ID,
        idempotencyKey: 'payment:1',
        ...overrides,
      }
    }

    test('an account-level settle lowers exposure and emits credit.settled', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)
      seedEntry(em, account, { amount: '100.00' })

      const result = await buildService(em).settleCredit(settleInput())

      expect(result.settled).toBe(true)
      expect(result.entry).toMatchObject({ entryType: 'settle', relatedEntryId: null, creditAccountId: account.id })
      expectMoney(result.entry.amount, '-40')
      expectMoney(result.entry.balanceAfter, '60')
      expect(em.entries.find((entry) => entry.id === result.entry.entryId)).toMatchObject({
        sourceType: 'payment',
        sourceId: PAYMENT_ID,
        createdByActorType: 'system',
      })
      expect(emittedEventIds()).toEqual(['customer_groups.credit.settled'])
      expect(mockEmitCustomerGroupsEvent.mock.calls[0][1]).toMatchObject({
        entryId: result.entry.entryId,
        amount: { amount: '-40', currencyCode: 'USD', currencyDecimalPlaces: 2 },
        exposureAfter: { amount: '60', currencyCode: 'USD', currencyDecimalPlaces: 2 },
        sourceType: 'payment',
      })
    })

    test('a settle for a reservation links it and leaves only the rest to release', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      const reservation = await service.reserveCredit(reserveInput())

      const settle = await service.settleCredit(settleInput({ reserveIdempotencyKey: 'checkout:attempt-1' }))
      const release = await service.releaseCredit({ scope: SCOPE, reserveIdempotencyKey: 'checkout:attempt-1', reason: 'cancelled' })

      expect(settle.entry.relatedEntryId).toBe(reservation.entry?.entryId)
      expect(em.entries.find((entry) => entry.id === release.entryId)?.amount).toEqual({
        amount: '-60',
        currencyCode: 'USD',
        currencyDecimalPlaces: 2,
      })
    })

    test('a settle above the open amount answers settle_exceeds_reservation and writes nothing', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)
      const service = buildService(em)
      const reservation = await service.reserveCredit(reserveInput())
      seedEntry(em, account, { entryType: 'settle', amount: '-70.00', relatedEntryId: reservation.entry?.entryId })
      mockEmitCustomerGroupsEvent.mockClear()

      await expect(
        service.settleCredit(settleInput({ amount: money('30.01'), reserveIdempotencyKey: 'checkout:attempt-1' })),
      ).rejects.toMatchObject({ code: 'settle_exceeds_reservation' })
      await expect(
        service.settleCredit(settleInput({ amount: money('30.00'), reserveIdempotencyKey: 'checkout:attempt-1' })),
      ).resolves.toMatchObject({ settled: true })
      expect(emittedEventIds()).toEqual(['customer_groups.credit.settled'])
    })

    test('a reservation key that names no reservation of the account answers reservation_not_found', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const otherAccount = seedAccount(em, { customerId: PERSON_ID })
      seedEntry(em, otherAccount, { entryType: 'reserve', amount: '100.00', idempotencyKey: 'checkout:person' })
      const service = buildService(em)

      await expect(service.settleCredit(settleInput({ reserveIdempotencyKey: 'checkout:unknown' }))).rejects.toMatchObject({
        name: 'CustomerCreditServiceError',
        code: 'reservation_not_found',
      })
      await expect(service.settleCredit(settleInput({ reserveIdempotencyKey: 'checkout:person' }))).rejects.toMatchObject({
        code: 'reservation_not_found',
      })
      expect(em.entries).toHaveLength(1)
    })

    test.each([['0'], ['-1']])('refuses an amount of %s with invalid_amount', async (amount) => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)

      await expect(buildService(em).settleCredit(settleInput({ amount: money(amount) }))).rejects.toMatchObject({
        code: 'invalid_amount',
      })
      expect(em.lockedAccountReads).toHaveLength(0)
    })

    test('rescales half-up and refuses an amount that rescales to zero', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)

      const result = await service.settleCredit(settleInput({ amount: money('0.005', 'USD', 3) }))
      await expect(
        service.settleCredit(settleInput({ amount: money('0.004', 'USD', 3), idempotencyKey: 'payment:2' })),
      ).rejects.toMatchObject({ code: 'invalid_amount' })

      expectMoney(result.entry.amount, '-0.01')
      expect(em.entries).toHaveLength(1)
    })

    test('a replay returns the original entry without writing or emitting', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      const first = await service.settleCredit(settleInput())
      mockEmitCustomerGroupsEvent.mockClear()

      const replay = await service.settleCredit(settleInput({ amount: money('40.001', 'USD', 3) }))

      expect(replay).toEqual({ settled: false, entry: first.entry })
      expect(em.entries).toHaveLength(1)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test.each([
      ['another amount', { amount: money('41.00') }],
      ['another source', { sourceType: 'invoice' as const }],
      ['another account', { buyer: { customerId: PERSON_ID } }],
    ])('the same key with %s answers idempotency_key_mismatch', async (_label, change) => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      seedAccount(em, { customerId: PERSON_ID })
      const service = buildService(em)
      await service.settleCredit(settleInput())

      await expect(service.settleCredit(settleInput(change))).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
      expect(em.entries).toHaveLength(1)
    })

    test('a lost unique-key race on another account answers idempotency_key_mismatch, not a raw error', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const otherAccount = seedAccount(em, { customerId: PERSON_ID })
      seedEntry(em, otherAccount, { entryType: 'settle', amount: '-40.00', idempotencyKey: 'payment:1', sourceType: 'payment', sourceId: PAYMENT_ID })
      const service = buildService(em)
      hideKeyLookupOnce(service)

      await expect(service.settleCredit(settleInput())).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
      expect(em.entries).toHaveLength(1)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('answers no_account without a live account in the currency', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em, { currencyCode: 'EUR' })

      await expect(buildService(em).settleCredit(settleInput())).rejects.toMatchObject({ code: 'no_account' })
    })
  })

  describe('adjustCredit', () => {
    const STAFF_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

    function adjustInput(overrides: Partial<AdjustCreditInput> = {}): AdjustCreditInput {
      return {
        scope: SCOPE,
        buyer: { customerId: COMPANY_ID },
        amount: money('25.00'),
        note: 'manual correction',
        idempotencyKey: 'adjust:client:1',
        createdByUserId: STAFF_USER_ID,
        ...overrides,
      }
    }

    test('appends a staff adjustment and emits credit.adjusted', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em)
      seedEntry(em, account, { amount: '10.00' })

      const result = await buildService(em).adjustCredit(adjustInput())

      expect(result.entry).toMatchObject({ entryType: 'adjust', relatedEntryId: null, idempotencyKey: 'adjust:client:1' })
      expectMoney(result.entry.amount, '25')
      expectMoney(result.entry.balanceAfter, '35')
      expect(em.entries.find((entry) => entry.id === result.entry.entryId)).toMatchObject({
        sourceType: 'manual',
        sourceId: null,
        createdByActorType: 'staff_user',
        createdByUserId: STAFF_USER_ID,
        note: 'manual correction',
      })
      expect(emittedEventIds()).toEqual(['customer_groups.credit.adjusted'])
      expect(mockEmitCustomerGroupsEvent.mock.calls[0][1]).toMatchObject({ sourceType: 'manual', sourceId: null, relatedEntryId: null })
      expect(JSON.stringify(mockEmitCustomerGroupsEvent.mock.calls[0][1])).not.toContain('manual correction')
    })

    test('a negative adjustment may take exposure below zero (prepaid credit)', async () => {
      const em = new FakeCreditEntityManager()
      const account = seedAccount(em, { creditLimit: '100.00' })
      const service = buildService(em)

      const result = await service.adjustCredit(adjustInput({ amount: money('-30.00') }))
      const view = await service.getAccountExposure({ scope: SCOPE, creditAccountId: String(account.id) })

      expectMoney(result.entry.balanceAfter, '-30')
      expectMoney(view.exposure, '-30')
      expectMoney(view.available, '130')
    })

    test.each([
      ['-0.005', '-0.01'],
      ['0.005', '0.01'],
    ])('rescales %s half away from zero to %s', async (amount, stored) => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)

      const result = await buildService(em).adjustCredit(adjustInput({ amount: money(amount, 'USD', 3) }))

      expectMoney(result.entry.amount, stored)
    })

    test.each([
      ['zero', money('0')],
      ['an amount that rescales to zero', money('0.004', 'USD', 3)],
    ])('refuses %s with invalid_amount', async (_label, amount) => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)

      await expect(buildService(em).adjustCredit(adjustInput({ amount }))).rejects.toMatchObject({ code: 'invalid_amount' })
      expect(em.entries).toHaveLength(0)
    })

    test('answers no_account without a live account in the currency', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em, { isOnHold: true, currencyCode: 'EUR' })

      await expect(buildService(em).adjustCredit(adjustInput())).rejects.toMatchObject({ code: 'no_account' })
    })

    test('rule 8: a replayed client key returns the original entry without a second post', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      const first = await service.adjustCredit(adjustInput())
      mockEmitCustomerGroupsEvent.mockClear()

      const replay = await service.adjustCredit(adjustInput({ note: 'retried' }))

      expect(replay.entry).toEqual(first.entry)
      expect(em.entries).toHaveLength(1)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test.each([
      ['another amount', { amount: money('26.00') }],
      ['another related entry', { relatedEntryId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }],
    ])('the same key on the same account with %s answers idempotency_key_mismatch', async (_label, change) => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      await service.adjustCredit(adjustInput())

      await expect(service.adjustCredit(adjustInput(change))).rejects.toMatchObject({ code: 'idempotency_key_mismatch' })
      expect(em.entries).toHaveLength(1)
    })

    test('the same key on another account hits the unique key and answers idempotency_key_mismatch', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      seedAccount(em, { customerId: PERSON_ID })
      const service = buildService(em)
      await service.adjustCredit(adjustInput())
      mockEmitCustomerGroupsEvent.mockClear()
      const savepointsBefore = em.savepoints

      await expect(service.adjustCredit(adjustInput({ buyer: { customerId: PERSON_ID } }))).rejects.toMatchObject({
        name: 'CustomerCreditServiceError',
        code: 'idempotency_key_mismatch',
      })
      expect(em.savepoints).toBe(savepointsBefore + 1)
      expect(em.entries).toHaveLength(1)
      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
    })

    test('the undo appends the inverse entry under undo:<entryId> and never deletes', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      const original = await service.adjustCredit(adjustInput())
      mockEmitCustomerGroupsEvent.mockClear()

      const undo = await service.adjustCredit(adjustInput({
        amount: money('-25.00'),
        idempotencyKey: `undo:${original.entry.entryId}`,
        relatedEntryId: original.entry.entryId,
        note: 'undo',
      }))

      expect(undo.entry).toMatchObject({ relatedEntryId: original.entry.entryId, idempotencyKey: `undo:${original.entry.entryId}` })
      expectMoney(undo.entry.balanceAfter, '0')
      expect(em.entries).toHaveLength(2)
      expect(emittedEventIds()).toEqual(['customer_groups.credit.adjusted'])
      expect(mockEmitCustomerGroupsEvent.mock.calls[0][1]).toMatchObject({ relatedEntryId: original.entry.entryId })
    })

    test('on a joined transaction the adjustment is queued for the caller', async () => {
      const em = new FakeCreditEntityManager()
      seedAccount(em)
      const service = buildService(em)
      await em.begin()

      const result = await service.adjustCredit(adjustInput())
      await em.commit()

      expect(mockEmitCustomerGroupsEvent).not.toHaveBeenCalled()
      expect(service.drainPendingEvents()).toEqual([
        expect.objectContaining({
          eventId: 'customer_groups.credit.adjusted',
          payload: expect.objectContaining({ entryId: result.entry.entryId }),
        }),
      ])
    })
  })
})
