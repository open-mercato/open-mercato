import {
  customerCreditAccountCreateRequestSchema,
  customerCreditAdjustCommandSchema,
  customerCreditAdjustRequestSchema,
  customerCreditAccountListQuerySchema,
  customerCreditAccountUpdateRequestSchema,
  customerCreditLedgerListQuerySchema,
} from '../../../../data/validators'

const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'

describe('credit-account create request schema', () => {
  it('accepts a MoneyInput limit and takes the account currency from it', () => {
    const parsed = customerCreditAccountCreateRequestSchema.parse({
      customerId: CUSTOMER_ID,
      creditLimit: { amount: '1500.50', currencyCode: 'eur' },
    })

    expect(parsed.creditLimit).toEqual({ amount: '1500.5', currencyCode: 'EUR' })
    expect(parsed.isOnHold).toBeUndefined()
  })

  it('refuses scope and identity fields because the body is strict', () => {
    for (const extra of [
      { organizationId: ACCOUNT_ID },
      { tenantId: ACCOUNT_ID },
      { currencyCode: 'EUR' },
      { updatedByUserId: ACCOUNT_ID },
    ]) {
      const result = customerCreditAccountCreateRequestSchema.safeParse({
        customerId: CUSTOMER_ID,
        creditLimit: { amount: '10.00', currencyCode: 'EUR' },
        ...extra,
      })
      expect(result.success).toBe(false)
    }
  })

  it('requires the credit limit', () => {
    expect(customerCreditAccountCreateRequestSchema.safeParse({ customerId: CUSTOMER_ID }).success).toBe(false)
  })

  it('refuses a JSON number, a non-decimal string and a negative amount', () => {
    for (const amount of [100, '12abc', '-1.00']) {
      const result = customerCreditAccountCreateRequestSchema.safeParse({
        customerId: CUSTOMER_ID,
        creditLimit: { amount, currencyCode: 'EUR' },
      })
      expect(result.success).toBe(false)
    }
  })

  it('requires a hold reason while the account is on hold', () => {
    const missing = customerCreditAccountCreateRequestSchema.safeParse({
      customerId: CUSTOMER_ID,
      creditLimit: { amount: '10.00', currencyCode: 'EUR' },
      isOnHold: true,
    })
    expect(missing.success).toBe(false)
    if (!missing.success) expect(missing.error.issues[0]?.path).toEqual(['holdReason'])

    const present = customerCreditAccountCreateRequestSchema.safeParse({
      customerId: CUSTOMER_ID,
      creditLimit: { amount: '10.00', currencyCode: 'EUR' },
      isOnHold: true,
      holdReason: 'Overdue invoices',
    })
    expect(present.success).toBe(true)
  })
})

describe('credit-account update request schema', () => {
  it('parses a partial update and drops identity fields', () => {
    const parsed = customerCreditAccountUpdateRequestSchema.parse({
      id: ACCOUNT_ID,
      creditLimit: { amount: '2000.00', currencyCode: 'EUR' },
      customerId: CUSTOMER_ID,
      currencyCode: 'USD',
      organizationId: OTHER_ACCOUNT_ID,
    })

    expect(parsed).toEqual({ id: ACCOUNT_ID, creditLimit: { amount: '2000', currencyCode: 'EUR' } })
  })

  it('turns a blank hold reason into null so it can be cleared', () => {
    const parsed = customerCreditAccountUpdateRequestSchema.parse({ id: ACCOUNT_ID, isOnHold: false, holdReason: '   ' })
    expect(parsed.holdReason).toBeNull()
  })

  it('refuses a JSON number limit', () => {
    const result = customerCreditAccountUpdateRequestSchema.safeParse({
      id: ACCOUNT_ID,
      creditLimit: { amount: 10, currencyCode: 'EUR' },
    })
    expect(result.success).toBe(false)
  })
})

describe('credit-account list query schema', () => {
  it('accepts a comma-separated list of uuids', () => {
    const parsed = customerCreditAccountListQuerySchema.parse({ ids: `${ACCOUNT_ID},${OTHER_ACCOUNT_ID}` })
    expect(parsed.ids).toBe(`${ACCOUNT_ID},${OTHER_ACCOUNT_ID}`)
  })

  it('refuses a malformed or mixed ids list instead of dropping entries', () => {
    expect(customerCreditAccountListQuerySchema.safeParse({ ids: 'not-a-uuid' }).success).toBe(false)
    expect(customerCreditAccountListQuerySchema.safeParse({ ids: `${ACCOUNT_ID},nope` }).success).toBe(false)
    expect(customerCreditAccountListQuerySchema.safeParse({ ids: [ACCOUNT_ID, OTHER_ACCOUNT_ID] }).success).toBe(false)
  })

  it('refuses more than 100 ids', () => {
    const ids = Array.from({ length: 101 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
    expect(customerCreditAccountListQuerySchema.safeParse({ ids: ids.join(',') }).success).toBe(false)
    expect(customerCreditAccountListQuerySchema.safeParse({ ids: ids.slice(0, 100).join(',') }).success).toBe(true)
  })

  it('uppercases the currency filter and refuses a non-ISO code', () => {
    expect(customerCreditAccountListQuerySchema.parse({ currencyCode: 'eur' }).currencyCode).toBe('EUR')
    expect(customerCreditAccountListQuerySchema.safeParse({ currencyCode: 'EURO' }).success).toBe(false)
  })

  it('caps the page size at 100', () => {
    expect(customerCreditAccountListQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false)
    expect(customerCreditAccountListQuerySchema.parse({}).pageSize).toBe(50)
  })
})

describe('credit ledger list query schema', () => {
  it('defaults to the first page of 50 and caps the page size at 100', () => {
    expect(customerCreditLedgerListQuerySchema.parse({})).toEqual({ page: 1, pageSize: 50 })
    expect(customerCreditLedgerListQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false)
    expect(customerCreditLedgerListQuerySchema.safeParse({ page: '0' }).success).toBe(false)
  })
})

describe('credit adjust request schema', () => {
  it('accepts a signed MoneyInput amount, a note and an optional idempotency key', () => {
    const parsed = customerCreditAdjustRequestSchema.parse({
      amount: { amount: '-50.00', currencyCode: 'eur' },
      note: '  Payment received  ',
      idempotencyKey: ' K1 ',
    })

    expect(parsed).toEqual({ amount: { amount: '-50', currencyCode: 'EUR' }, note: 'Payment received', idempotencyKey: 'K1' })
  })

  it('refuses a JSON number amount and a bare decimal string', () => {
    for (const amount of [150, '150', { amount: 150, currencyCode: 'EUR' }]) {
      expect(customerCreditAdjustRequestSchema.safeParse({ amount, note: 'x' }).success).toBe(false)
    }
  })

  it('requires a non-blank note', () => {
    for (const note of [undefined, '', '   ']) {
      const result = customerCreditAdjustRequestSchema.safeParse({ amount: { amount: '10', currencyCode: 'EUR' }, note })
      expect(result.success).toBe(false)
      expect(result.error?.issues.some((issue) => issue.path.includes('note'))).toBe(true)
    }
  })

  it('refuses scope and identity fields because the body is strict', () => {
    for (const extra of [{ customerId: CUSTOMER_ID }, { organizationId: ACCOUNT_ID }, { tenantId: ACCOUNT_ID }]) {
      const result = customerCreditAdjustRequestSchema.safeParse({
        amount: { amount: '10', currencyCode: 'EUR' },
        note: 'Correction',
        ...extra,
      })
      expect(result.success).toBe(false)
    }
  })

  it('leaves zero to the command, which refuses it as invalid_amount', () => {
    expect(customerCreditAdjustRequestSchema.safeParse({ amount: { amount: '0', currencyCode: 'EUR' }, note: 'x' }).success).toBe(true)
  })
})

describe('credit adjust command schema', () => {
  it('carries the account id and passes the amount through unparsed', () => {
    const parsed = customerCreditAdjustCommandSchema.parse({ creditAccountId: ACCOUNT_ID, amount: 150, note: 'Correction' })

    expect(parsed).toEqual({ creditAccountId: ACCOUNT_ID, amount: 150, note: 'Correction' })
  })

  it('refuses a non-uuid account id', () => {
    expect(customerCreditAdjustCommandSchema.safeParse({ creditAccountId: 'nope', amount: {}, note: 'x' }).success).toBe(false)
  })
})
