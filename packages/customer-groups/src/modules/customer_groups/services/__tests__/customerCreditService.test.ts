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
  isCustomerCreditServiceError,
} from '../customerCreditService'
import type { CustomerGroupsService } from '../customerGroupsService'

function buildService(em: FakeCreditEntityManager, groups: CustomerGroupsService = termsAllowing(true)) {
  return new DefaultCustomerCreditService(em.asEntityManager(), groups)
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
})
