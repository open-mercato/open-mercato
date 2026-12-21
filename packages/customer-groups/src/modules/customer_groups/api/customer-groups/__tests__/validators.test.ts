import {
  assortmentScopeSchema,
  customerCreditAccountCreateSchema,
  customerCreditAccountUpdateSchema,
  customerGroupCreateSchema,
  customerGroupTermsCreateSchema,
  customerGroupTermsUpdateSchema,
  customerGroupUpdateSchema,
} from '../../../data/validators'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const GROUP_ID = '22222222-2222-4222-8222-222222222222'

describe('customer group update schemas', () => {
  it('does not inject create-time defaults into a partial group update', () => {
    const parsed = customerGroupUpdateSchema.parse({ id: GROUP_ID, tenantId: TENANT_ID, name: 'Renamed' })

    expect(parsed).toEqual({ id: GROUP_ID, tenantId: TENANT_ID, name: 'Renamed' })
    expect(Object.prototype.hasOwnProperty.call(parsed, 'isDefault')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(parsed, 'isActive')).toBe(false)
  })

  it('still carries explicitly sent flags on a group update', () => {
    const parsed = customerGroupUpdateSchema.parse({ id: GROUP_ID, tenantId: TENANT_ID, isDefault: true, isActive: false })

    expect(parsed.isDefault).toBe(true)
    expect(parsed.isActive).toBe(false)
  })

  it('keeps the defaults on group create', () => {
    const parsed = customerGroupCreateSchema.parse({
      tenantId: TENANT_ID,
      code: 'wholesale',
      name: 'Wholesale',
      kind: 'b2b',
      priority: 10,
    })

    expect(parsed.isDefault).toBe(false)
    expect(parsed.isActive).toBe(true)
  })

  it('does not inject allowPurchaseOnAccount into a partial terms update', () => {
    const parsed = customerGroupTermsUpdateSchema.parse({ id: GROUP_ID, paymentTermsDays: 30 })

    expect(parsed).toEqual({ id: GROUP_ID, paymentTermsDays: 30 })
    expect(Object.prototype.hasOwnProperty.call(parsed, 'allowPurchaseOnAccount')).toBe(false)
  })

  it('leaves allowPurchaseOnAccount unset on terms create so it inherits', () => {
    const parsed = customerGroupTermsCreateSchema.parse({ tenantId: TENANT_ID, groupId: GROUP_ID })

    expect(parsed.allowPurchaseOnAccount).toBeUndefined()
  })

  it('accepts an explicit null allowPurchaseOnAccount on a terms update to go back to inheriting', () => {
    const parsed = customerGroupTermsUpdateSchema.parse({ id: GROUP_ID, allowPurchaseOnAccount: null })

    expect(parsed.allowPurchaseOnAccount).toBeNull()
  })

  it('leaves the new Release 5 terms columns unset on create so they inherit', () => {
    const parsed = customerGroupTermsCreateSchema.parse({ tenantId: TENANT_ID, groupId: GROUP_ID })

    expect(parsed.termsCurrencyCode).toBeUndefined()
    expect(parsed.approvalPolicy).toBeUndefined()
    expect(parsed.allowQuoteRequests).toBeUndefined()
    expect(parsed.requiresPoNumber).toBeUndefined()
  })

  it('accepts explicit nulls on the new Release 5 terms columns to go back to inheriting', () => {
    const parsed = customerGroupTermsUpdateSchema.parse({
      id: GROUP_ID,
      termsCurrencyCode: null,
      approvalPolicy: null,
      allowQuoteRequests: null,
      requiresPoNumber: null,
    })

    expect(parsed.termsCurrencyCode).toBeNull()
    expect(parsed.approvalPolicy).toBeNull()
    expect(parsed.allowQuoteRequests).toBeNull()
    expect(parsed.requiresPoNumber).toBeNull()
  })

  it('rejects an approvalPolicy outside buyer/merchant/both (no either value, D-R5-1)', () => {
    expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, approvalPolicy: 'either' }).success).toBe(false)
    expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, approvalPolicy: 'both' }).success).toBe(true)
  })

  it('accepts only an uppercase three-letter ISO code as termsCurrencyCode (spec §5.3)', () => {
    expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, termsCurrencyCode: 'eur' }).success).toBe(false)
    expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, termsCurrencyCode: 'EURO' }).success).toBe(false)
    expect(customerGroupTermsUpdateSchema.parse({ id: GROUP_ID, termsCurrencyCode: 'EUR' }).termsCurrencyCode).toBe('EUR')
    expect(customerGroupTermsUpdateSchema.parse({ id: GROUP_ID, termsCurrencyCode: '' }).termsCurrencyCode).toBeNull()
  })
})

describe('customer group column bounds', () => {
  const INT4_MAX = 2147483647
  const NUMERIC_16_2_MAX = 99999999999999.99
  const groupInput = { tenantId: TENANT_ID, code: 'wholesale', name: 'Wholesale', kind: 'b2b' }

  it('accepts priorities down to the floor, including the negative placeholders adopt produces', () => {
    expect(customerGroupCreateSchema.safeParse({ ...groupInput, priority: -1000000000 }).success).toBe(true)
    expect(customerGroupCreateSchema.safeParse({ ...groupInput, priority: INT4_MAX }).success).toBe(true)
    expect(customerGroupUpdateSchema.safeParse({ id: GROUP_ID, tenantId: TENANT_ID, priority: -15 }).success).toBe(true)
  })

  it('rejects priorities outside the range that keeps reorder parking and adopt inside int4', () => {
    expect(customerGroupCreateSchema.safeParse({ ...groupInput, priority: INT4_MAX + 1 }).success).toBe(false)
    expect(customerGroupCreateSchema.safeParse({ ...groupInput, priority: -1000000001 }).success).toBe(false)
    expect(customerGroupCreateSchema.safeParse({ ...groupInput, priority: -2147483648 }).success).toBe(false)
    expect(customerGroupUpdateSchema.safeParse({ id: GROUP_ID, tenantId: TENANT_ID, priority: INT4_MAX + 1 }).success).toBe(false)
  })

  it('bounds paymentTermsDays to int4', () => {
    expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, paymentTermsDays: INT4_MAX }).success).toBe(true)
    expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, paymentTermsDays: INT4_MAX + 1 }).success).toBe(false)
  })

  it.each(['approvalRequiredAbove', 'minOrderValue', 'defaultCreditLimit'])(
    'accepts %s beyond the former numeric(16,2) bound',
    (field) => {
      expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, [field]: NUMERIC_16_2_MAX }).success).toBe(true)
      expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, [field]: '100000000000000' }).success).toBe(true)
      expect(customerGroupTermsCreateSchema.safeParse({ tenantId: TENANT_ID, groupId: GROUP_ID, [field]: 1e15 }).success).toBe(true)
    },
  )

  it.each(['approvalRequiredAbove', 'minOrderValue', 'defaultCreditLimit'])(
    'rejects %s beyond the decimal size caps instead of clearing it',
    (field) => {
      expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, [field]: 1e305 }).success).toBe(false)
      expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, [field]: '1e305' }).success).toBe(false)
      expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, [field]: `0.${'1'.repeat(1001)}` }).success).toBe(false)
      expect(
        customerGroupTermsCreateSchema.safeParse({ tenantId: TENANT_ID, groupId: GROUP_ID, [field]: 1e305 }).success,
      ).toBe(false)
    },
  )

  it('keeps blank and null terms amounts clearing the value', () => {
    const parsed = customerGroupTermsUpdateSchema.parse({ id: GROUP_ID, defaultCreditLimit: '', minOrderValue: null })

    expect(parsed.defaultCreditLimit).toBeNull()
    expect(parsed.minOrderValue).toBeNull()
  })

  it('still rejects negative terms values', () => {
    expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, minOrderValue: -1 }).success).toBe(false)
    expect(customerGroupTermsUpdateSchema.safeParse({ id: GROUP_ID, paymentTermsDays: -1 }).success).toBe(false)
  })
})

describe('assortment scope schema', () => {
  const CATEGORY_ID = '33333333-3333-4333-8333-333333333333'
  const TAG_ID = '44444444-4444-4444-8444-444444444444'
  const PRODUCT_ID = '55555555-5555-4555-8555-555555555555'

  it('accepts every authored id list', () => {
    const scope = {
      categoryIds: [CATEGORY_ID],
      tagIds: [TAG_ID],
      excludeProductIds: [PRODUCT_ID],
      excludeCategoryIds: [CATEGORY_ID],
      excludeTagIds: [TAG_ID],
    }

    expect(assortmentScopeSchema.parse(scope)).toEqual(scope)
  })

  it('accepts null as unrestricted', () => {
    expect(assortmentScopeSchema.parse(null)).toBeNull()
  })

  it('accepts empty id lists', () => {
    expect(assortmentScopeSchema.parse({ categoryIds: [] })).toEqual({ categoryIds: [] })
  })

  it('rejects allOf on an authored scope', () => {
    expect(assortmentScopeSchema.safeParse({ allOf: [{ categoryIds: [CATEGORY_ID] }] }).success).toBe(false)
  })

  it('rejects unknown keys', () => {
    expect(assortmentScopeSchema.safeParse({ categoryIds: [CATEGORY_ID], productIds: [PRODUCT_ID] }).success).toBe(false)
  })

  it('rejects non-uuid ids', () => {
    expect(assortmentScopeSchema.safeParse({ tagIds: ['not-a-uuid'] }).success).toBe(false)
    expect(assortmentScopeSchema.safeParse({ excludeProductIds: [42] }).success).toBe(false)
  })

  it('carries an assortment scope through terms create and update', () => {
    const scope = { categoryIds: [CATEGORY_ID] }

    expect(customerGroupTermsCreateSchema.parse({ tenantId: TENANT_ID, groupId: GROUP_ID, assortmentScope: scope }).assortmentScope).toEqual(scope)
    expect(customerGroupTermsUpdateSchema.parse({ id: GROUP_ID, assortmentScope: null }).assortmentScope).toBeNull()
    expect(Object.prototype.hasOwnProperty.call(customerGroupTermsUpdateSchema.parse({ id: GROUP_ID }), 'assortmentScope')).toBe(false)
  })

  it('rejects a terms payload whose assortment scope carries allOf', () => {
    const result = customerGroupTermsCreateSchema.safeParse({
      tenantId: TENANT_ID,
      groupId: GROUP_ID,
      assortmentScope: { allOf: [] },
    })

    expect(result.success).toBe(false)
  })
})

describe('customer credit account schema', () => {
  const ORG_ID = '66666666-6666-4666-8666-666666666666'
  const CUSTOMER_ID = '77777777-7777-4777-8777-777777777777'
  const ACCOUNT_ID = '88888888-8888-4888-8888-888888888888'

  const baseCreate = {
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    customerId: CUSTOMER_ID,
    currencyCode: 'USD',
    creditLimit: { amount: '1000.00', currencyCode: 'USD' },
  }

  it('accepts a create payload with no hold and keeps the amount a decimal string', () => {
    const result = customerCreditAccountCreateSchema.safeParse(baseCreate)

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.isOnHold).toBe(false)
      expect(result.data.creditLimit).toEqual({ amount: '1000', currencyCode: 'USD' })
    }
  })

  it('keeps an amount with more significant digits than a float holds exactly', () => {
    const result = customerCreditAccountCreateSchema.safeParse({
      ...baseCreate,
      creditLimit: { amount: '90071992547409.93', currencyCode: 'USD' },
    })

    expect(result.success).toBe(true)
    if (result.success) expect(result.data.creditLimit.amount).toBe('90071992547409.93')
  })

  it('rejects isOnHold=true without a holdReason', () => {
    const result = customerCreditAccountCreateSchema.safeParse({ ...baseCreate, isOnHold: true })

    expect(result.success).toBe(false)
  })

  it('accepts isOnHold=true with a holdReason', () => {
    const result = customerCreditAccountCreateSchema.safeParse({
      ...baseCreate,
      isOnHold: true,
      holdReason: 'Past due invoice',
    })

    expect(result.success).toBe(true)
  })

  it('rejects a negative creditLimit', () => {
    const result = customerCreditAccountCreateSchema.safeParse({
      ...baseCreate,
      creditLimit: { amount: '-1', currencyCode: 'USD' },
    })

    expect(result.success).toBe(false)
  })

  it('accepts a zero creditLimit', () => {
    const result = customerCreditAccountCreateSchema.safeParse({
      ...baseCreate,
      creditLimit: { amount: '0', currencyCode: 'USD' },
    })

    expect(result.success).toBe(true)
  })

  it('rejects a creditLimit sent as a JSON number or a non-decimal string', () => {
    expect(
      customerCreditAccountCreateSchema.safeParse({ ...baseCreate, creditLimit: { amount: 1000, currencyCode: 'USD' } }).success,
    ).toBe(false)
    expect(customerCreditAccountCreateSchema.safeParse({ ...baseCreate, creditLimit: 1000 }).success).toBe(false)
    expect(
      customerCreditAccountCreateSchema.safeParse({ ...baseCreate, creditLimit: { amount: '12abc', currencyCode: 'USD' } }).success,
    ).toBe(false)
  })

  it('requires an ISO 4217 account currency, normalizing case like the limit currency', () => {
    const lowerCase = customerCreditAccountCreateSchema.safeParse({
      ...baseCreate,
      currencyCode: ' usd ',
      creditLimit: { amount: '1000', currencyCode: 'usd' },
    })
    expect(lowerCase.success).toBe(true)
    if (lowerCase.success) expect(lowerCase.data.currencyCode).toBe('USD')
    const invalid = customerCreditAccountCreateSchema.safeParse({ ...baseCreate, currencyCode: 'US1' })
    expect(invalid.success).toBe(false)
    if (!invalid.success) {
      expect(invalid.error.issues.map((issue) => issue.path.join('.'))).toEqual(['currencyCode'])
    }
    expect(customerCreditAccountCreateSchema.safeParse({ ...baseCreate, currencyCode: 'USDT' }).success).toBe(false)
    expect(customerCreditAccountCreateSchema.safeParse({ ...baseCreate, currencyCode: 'US' }).success).toBe(false)
  })

  it('rejects a creditLimit in a currency other than the account currency', () => {
    const result = customerCreditAccountCreateSchema.safeParse({
      ...baseCreate,
      creditLimit: { amount: '1000', currencyCode: 'EUR' },
    })

    expect(result.success).toBe(false)
  })

  it('enforces the same hold-reason rule on update', () => {
    expect(
      customerCreditAccountUpdateSchema.safeParse({ id: ACCOUNT_ID, isOnHold: true }).success,
    ).toBe(false)
    expect(
      customerCreditAccountUpdateSchema.safeParse({
        id: ACCOUNT_ID,
        isOnHold: true,
        holdReason: 'Fraud review',
      }).success,
    ).toBe(true)
  })

  it('keeps the account identity fixed on update', () => {
    const result = customerCreditAccountUpdateSchema.safeParse({
      id: ACCOUNT_ID,
      customerId: '22222222-2222-4222-8222-222222222222',
      currencyCode: 'EUR',
      creditLimit: { amount: '1', currencyCode: 'USD' },
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).not.toHaveProperty('customerId')
      expect(result.data).not.toHaveProperty('currencyCode')
    }
  })

  it('validates the creditLimit on update without requiring the account currency', () => {
    expect(
      customerCreditAccountUpdateSchema.safeParse({ id: ACCOUNT_ID, creditLimit: { amount: '250.50', currencyCode: 'USD' } }).success,
    ).toBe(true)
    expect(
      customerCreditAccountUpdateSchema.safeParse({ id: ACCOUNT_ID, creditLimit: { amount: '-0.01', currencyCode: 'USD' } }).success,
    ).toBe(false)
  })
})
