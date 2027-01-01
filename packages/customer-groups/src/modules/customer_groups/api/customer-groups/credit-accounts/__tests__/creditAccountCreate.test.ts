jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((opts: unknown) => ({ opts })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
jest.mock('../../../../lib/customerScope', () => ({
  findCustomerInScope: jest.fn(),
}))

import { NextResponse } from 'next/server'
import type { CrudCtx, CrudFactoryOptions } from '@open-mercato/shared/lib/crud/factory'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { withCreateConflictRecheck } from '../../../../lib/createConflictRecheck'
import { findCustomerInScope } from '../../../../lib/customerScope'
import { CustomerCreditAccount } from '../../../../data/entities'
import { customerCreditAccountCrud, serializeCreatedCreditAccount, toCustomerCreditAccountEntityData } from '../crud'

type CreditAccountCrudOptions = CrudFactoryOptions<Record<string, unknown>, Record<string, unknown>, Record<string, unknown>>

const opts = (customerCreditAccountCrud as unknown as { opts: CreditAccountCrudOptions }).opts
const findCustomerInScopeMock = findCustomerInScope as jest.MockedFunction<typeof findCustomerInScope>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG_ID = '55555555-5555-4555-8555-555555555555'
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '66666666-6666-4666-8666-666666666666'

type CurrencyRow = { code: string; decimalPlaces: number; symbol: string | null }

function createCtx(options: {
  existingCount?: number
  selectedOrganizationId?: string | null
  organizationScope?: {
    selectedId: string | null
    filterIds: string[] | null
    allowedIds: string[] | null
    tenantId?: string | null
  } | null
  currencies?: CurrencyRow[]
  withoutCurrencies?: boolean
  request?: Request
} = {}) {
  const count = jest.fn(async () => options.existingCount ?? 0)
  const em = { fork: () => em, count }
  const currencies = options.currencies ?? [
    { code: 'EUR', decimalPlaces: 2, symbol: '€' },
    { code: 'JPY', decimalPlaces: 0, symbol: '¥' },
    { code: 'BHD', decimalPlaces: 3, symbol: null },
  ]
  const getCurrency = jest.fn(async (lookup: { code: string }) => currencies.find((row) => row.code === lookup.code) ?? null)
  const defaultOrgId = options.selectedOrganizationId ?? ORG_ID
  const defaultScope = {
    selectedId: defaultOrgId,
    filterIds: [defaultOrgId],
    allowedIds: [defaultOrgId],
    tenantId: TENANT_ID,
  }
  const ctx = {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'currencyPrecisionService' && !options.withoutCurrencies) {
          return { getCurrency, getDecimalPlaces: async () => null }
        }
        throw new Error(`[internal] unresolved ${name}`)
      },
    },
    auth: { tenantId: TENANT_ID, sub: USER_ID, orgId: ORG_ID },
    organizationScope: options.organizationScope === undefined ? defaultScope : options.organizationScope,
    selectedOrganizationId: options.selectedOrganizationId === undefined ? defaultOrgId : options.selectedOrganizationId,
    organizationIds: null,
    request: options.request,
  } as unknown as CrudCtx
  return { ctx, count, getCurrency }
}

function parse(body: Record<string, unknown>) {
  return opts.create!.schema.safeParse(body)
}

async function beforeCreate(body: Record<string, unknown>, ctx: CrudCtx) {
  const parsed = opts.create!.schema.parse(body)
  return opts.hooks!.beforeCreate!(parsed, ctx)
}

async function expectHttpError(promise: Promise<unknown>, status: number, code?: string) {
  try {
    await promise
  } catch (err) {
    expect(isCrudHttpError(err)).toBe(true)
    const httpError = err as { status: number; body: Record<string, unknown> }
    expect(httpError.status).toBe(status)
    if (code) expect(httpError.body.code).toBe(code)
    return httpError.body
  }
  throw new Error('[internal] expected an error')
}

describe('credit-account create', () => {
  beforeEach(() => {
    findCustomerInScopeMock.mockReset()
    findCustomerInScopeMock.mockResolvedValue({ organizationId: ORG_ID })
  })

  describe('request body', () => {
    it('is strict: scope, audit and currency fields cannot be smuggled through the body', () => {
      for (const extra of [{ organizationId: ORG_ID }, { tenantId: TENANT_ID }, { updatedByUserId: USER_ID }, { currencyCode: 'EUR' }]) {
        expect(parse({ customerId: CUSTOMER_ID, creditLimit: { amount: '1.00', currencyCode: 'EUR' }, ...extra }).success).toBe(false)
      }
    })

    it('requires creditLimit (the group default only pre-fills the form)', () => {
      expect(parse({ customerId: CUSTOMER_ID }).success).toBe(false)
    })

    it('requires a hold reason when the account is created on hold', () => {
      expect(parse({ customerId: CUSTOMER_ID, creditLimit: { amount: '1.00', currencyCode: 'EUR' }, isOnHold: true }).success).toBe(false)
    })
  })

  describe('hooks.beforeCreate', () => {
    it('resolves the limit in the target organization and returns it for the insert', async () => {
      const { ctx, getCurrency } = createCtx({ selectedOrganizationId: SELECTED_ORG_ID })
      const result = await beforeCreate({ customerId: CUSTOMER_ID, creditLimit: { amount: '1500.50', currencyCode: 'eur' } }, ctx)

      expect(findCustomerInScopeMock).toHaveBeenCalledWith(expect.anything(), CUSTOMER_ID, {
        tenantId: TENANT_ID,
        organizationIds: [SELECTED_ORG_ID],
      })
      expect(getCurrency).toHaveBeenCalledWith(expect.objectContaining({ code: 'EUR', tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID }))
      expect(result).toMatchObject({
        customerId: CUSTOMER_ID,
        creditLimit: { amount: '1500.5', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      })
    })

    it('answers 400 when the customer is outside the target organization', async () => {
      findCustomerInScopeMock.mockResolvedValue(null)
      const { ctx } = createCtx()
      const body = await expectHttpError(
        beforeCreate({ customerId: CUSTOMER_ID, creditLimit: { amount: '10.00', currencyCode: 'EUR' } }, ctx),
        400,
      )
      expect(body.error).toBe('The selected customer does not exist in this organization.')
    })

    it('refuses home org A fallback with 400 organization_scope_required when organizationScope is limited to org B and nothing is selected (#13898)', async () => {
      const { ctx } = createCtx({
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [SELECTED_ORG_ID],
          allowedIds: [SELECTED_ORG_ID],
        },
        selectedOrganizationId: null,
      })

      await expectHttpError(
        beforeCreate({ customerId: CUSTOMER_ID, creditLimit: { amount: '10.00', currencyCode: 'EUR' } }, ctx),
        400,
        'organization_scope_required',
      )
      expect(findCustomerInScopeMock).not.toHaveBeenCalled()
    })

    it('denies home org A with 403 when selectedOrganizationId is outside allowedIds', async () => {
      const { ctx } = createCtx({
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: [SELECTED_ORG_ID],
          allowedIds: [SELECTED_ORG_ID],
        },
        selectedOrganizationId: ORG_ID,
      })

      await expectHttpError(
        beforeCreate({ customerId: CUSTOMER_ID, creditLimit: { amount: '10.00', currencyCode: 'EUR' } }, ctx),
        403,
      )
      expect(findCustomerInScopeMock).not.toHaveBeenCalled()
    })

    it.each([
      ['a 0-dp currency', { amount: '1000', currencyCode: 'JPY' }, {}],
      ['a 3-dp currency', { amount: '10.000', currencyCode: 'BHD' }, {}],
      ['an unknown currency', { amount: '10.00', currencyCode: 'XYZ' }, {}],
      ['a deployment without the currencies module', { amount: '10.00', currencyCode: 'EUR' }, { withoutCurrencies: true }],
    ])('answers 400 credit_currency_unsupported for %s', async (_label, creditLimit, ctxOptions) => {
      const { ctx, count } = createCtx(ctxOptions)
      await expectHttpError(beforeCreate({ customerId: CUSTOMER_ID, creditLimit }, ctx), 400, 'credit_currency_unsupported')
      expect(count).not.toHaveBeenCalled()
    })

    it.each([
      ['a JSON number', { amount: 10, currencyCode: 'EUR' }],
      ['a non-decimal string', { amount: 'ten', currencyCode: 'EUR' }],
      ['a negative amount', { amount: '-5.00', currencyCode: 'EUR' }],
      ['more decimals than the currency allows', { amount: '10.005', currencyCode: 'EUR' }],
    ])('answers 400 invalid_amount for %s', async (_label, creditLimit) => {
      const { ctx } = createCtx()
      await expectHttpError(beforeCreate({ customerId: CUSTOMER_ID, creditLimit }, ctx), 400, 'invalid_amount')
    })

    it('answers 409 credit_account_exists for a live account in the same currency', async () => {
      const { ctx, count } = createCtx({ existingCount: 1 })
      await expectHttpError(
        beforeCreate({ customerId: CUSTOMER_ID, creditLimit: { amount: '10.00', currencyCode: 'EUR' } }, ctx),
        409,
        'credit_account_exists',
      )
      expect(count).toHaveBeenCalledWith(CustomerCreditAccount, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        customerId: CUSTOMER_ID,
        currencyCode: 'EUR',
        deletedAt: null,
      })
    })

    it('turns an insert race into 409 credit_account_exists through the conflict recheck', async () => {
      const request = new Request('http://localhost/api/customer_groups/customer-groups/credit-accounts', { method: 'POST' })
      let existing = 0
      const { ctx, count } = createCtx({ request })
      count.mockImplementation(async () => existing)
      const handler = withCreateConflictRecheck(async () => {
        await beforeCreate({ customerId: CUSTOMER_ID, creditLimit: { amount: '10.00', currencyCode: 'EUR' } }, ctx)
        existing = 1
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
      })
      const response = await handler(request)
      expect(response.status).toBe(409)
      await expect(response.json()).resolves.toMatchObject({ code: 'credit_account_exists' })
    })
  })

  describe('create.mapToEntity and response', () => {
    it('writes the resolved limit as MoneyColumns, the currency from it and the acting user from the session', () => {
      const data = toCustomerCreditAccountEntityData(
        {
          customerId: CUSTOMER_ID,
          creditLimit: { amount: '1500.5', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
          isOnHold: false,
          holdReason: 'ignored while not on hold',
        },
        USER_ID,
      )
      expect(data).toMatchObject({
        customerId: CUSTOMER_ID,
        currencyCode: 'EUR',
        creditLimit: { amount: '1500.5', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
        isOnHold: false,
        holdReason: null,
        updatedByUserId: USER_ID,
      })
      expect(data.creditLimit).toBeInstanceOf(MoneyColumns)
    })

    it('refuses to insert a limit that beforeCreate did not resolve', () => {
      expect(() =>
        toCustomerCreditAccountEntityData({ customerId: CUSTOMER_ID, creditLimit: { amount: '1', currencyCode: 'EUR' } }, USER_ID),
      ).toThrow('[internal]')
    })

    it('answers the created account with a MoneyInput limit', () => {
      const entity = Object.assign(new CustomerCreditAccount(), {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        customerId: CUSTOMER_ID,
        currencyCode: 'EUR',
        creditLimit: Object.assign(new MoneyColumns(), { amount: '1500.50', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
        isOnHold: false,
        updatedAt: new Date('2026-12-01T10:00:00.000Z'),
      })
      expect(serializeCreatedCreditAccount(entity)).toEqual({
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        organizationId: ORG_ID,
        customerId: CUSTOMER_ID,
        currencyCode: 'EUR',
        creditLimit: { amount: '1500.5', currencyCode: 'EUR' },
        isOnHold: false,
        updatedAt: '2026-12-01T10:00:00.000Z',
      })
    })
  })
})
