import { restoreMoney, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import {
  buildQuoteApprovalRequirement,
  createQuoteApprovalLookup,
  evaluateQuoteApprovalGate,
  isTrustedSystemCommandContext,
  parseQuoteApprovalRequirement,
  readTrustedQuoteApprovalClaim,
  type QuoteApprovalProofView,
} from '../publicQuoteTenantScope'

const APPROVAL_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CART_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const COMPANY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const BUYER_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const SCOPE = { tenantId: '00000000-0000-4000-8000-000000000000', organizationId: '11111111-1111-4111-8111-111111111111' }

function eur(amount: string): MoneySnapshot {
  return { amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 }
}

function approval(overrides: Partial<QuoteApprovalProofView> = {}): QuoteApprovalProofView {
  return {
    id: APPROVAL_ID,
    status: 'approved',
    customerId: COMPANY_ID,
    subjectType: 'cart',
    subjectId: CART_ID,
    amountGross: restoreMoney(eur('615.00')),
    ...overrides,
  }
}

function requirement(overrides: Record<string, unknown> = {}) {
  return {
    required: true,
    approvalId: APPROVAL_ID,
    approvalSubjectType: 'cart',
    approvalSubjectId: CART_ID,
    approvalCustomerId: COMPANY_ID,
    buyerCustomerEntityId: BUYER_ID,
    quotedShippingGross: eur('5'),
    recordedAt: '2026-12-18T00:00:00.000Z',
    ...overrides,
  }
}

async function gate(grandTotal: string, options: { view?: QuoteApprovalProofView | null; raw?: unknown; currencyCode?: string } = {}) {
  const view = options.view === undefined ? approval() : options.view
  return evaluateQuoteApprovalGate({
    rawRequirement: options.raw === undefined ? requirement() : options.raw,
    quote: { currencyCode: options.currencyCode ?? 'EUR', grandTotalGrossAmount: grandTotal, customerEntityId: BUYER_ID },
    lookupApproval: async () => view,
  })
}

describe('quote approval requirement helpers', () => {
  it('trusts only a system context with no auth', () => {
    expect(isTrustedSystemCommandContext({ systemActor: true, auth: null })).toBe(true)
    expect(isTrustedSystemCommandContext({ systemActor: true, auth: { sub: 'user-1' } as never })).toBe(false)
    expect(isTrustedSystemCommandContext({ auth: null })).toBe(false)
  })

  it('reads the approvalClaim input only from a trusted system caller', () => {
    const trusted = { systemActor: true, auth: null }
    const claim = { required: true, approvalId: APPROVAL_ID }
    expect(readTrustedQuoteApprovalClaim({ approvalClaim: claim }, trusted)).toEqual(claim)
    expect(readTrustedQuoteApprovalClaim({ approvalClaim: { required: false, approvalId: null } }, trusted)).toEqual({ required: false, approvalId: null })
    expect(readTrustedQuoteApprovalClaim({ approvalClaim: claim }, { systemActor: true, auth: { sub: 'user-1' } as never })).toBeNull()
    expect(readTrustedQuoteApprovalClaim({ approvalClaim: claim }, { auth: null })).toBeNull()
    expect(readTrustedQuoteApprovalClaim({ metadata: { pendingApproval: claim } }, trusted)).toBeNull()
    expect(readTrustedQuoteApprovalClaim({ approvalClaim: null }, trusted)).toBeNull()
    expect(readTrustedQuoteApprovalClaim(null, trusted)).toBeNull()
  })

  it('rejects a trusted caller\'s malformed claim instead of guessing', () => {
    const trusted = { systemActor: true, auth: null }
    expect(() => readTrustedQuoteApprovalClaim({ approvalClaim: { required: 'yes', approvalId: APPROVAL_ID } }, trusted)).toThrow()
    expect(() => readTrustedQuoteApprovalClaim({ approvalClaim: { required: true, approvalId: 'not-a-uuid' } }, trusted)).toThrow()
    expect(readTrustedQuoteApprovalClaim({ approvalClaim: { required: 'yes' } }, { auth: null })).toBeNull()
  })

  it('records the approval provenance and the quoted delivery charge', async () => {
    const built = await buildQuoteApprovalRequirement({
      claim: { required: true, approvalId: APPROVAL_ID },
      buyerCustomerEntityId: BUYER_ID,
      quotedShippingGross: eur('5'),
      lookupApproval: async () => approval(),
      now: new Date('2026-12-18T00:00:00.000Z'),
    })
    expect(built).toEqual(requirement())
    expect(parseQuoteApprovalRequirement(built)).toEqual(built)
  })

  it('records an unbound requirement when the approval cannot be read', async () => {
    const built = await buildQuoteApprovalRequirement({
      claim: { required: true, approvalId: APPROVAL_ID },
      buyerCustomerEntityId: BUYER_ID,
      quotedShippingGross: null,
      lookupApproval: null,
    })
    expect(built).toMatchObject({ required: true, approvalSubjectId: null, approvalCustomerId: null, quotedShippingGross: null })
    expect(await gate('100.00', { raw: built })).toBe('unsatisfied')
  })

  it('accepts a requirement recorded before quotedShippingGross existed as a zero delivery charge', async () => {
    const legacy: Record<string, unknown> = requirement()
    delete legacy.quotedShippingGross
    expect(await gate('615.00', { raw: legacy })).toBe('satisfied')
    expect(await gate('615.01', { raw: legacy })).toBe('unsatisfied')
  })
})

describe('evaluateQuoteApprovalGate — total ceiling (DEC-SA3-1 = B)', () => {
  it('accepts a total equal to the approved amount plus the quoted delivery (#8818)', async () => {
    expect(await gate('620.00')).toBe('satisfied')
  })

  it('refuses one minor unit over the ceiling, compared as exact decimals', async () => {
    expect(await gate('620.01')).toBe('unsatisfied')
  })

  it('compares beyond float precision', async () => {
    const view = approval({ amountGross: restoreMoney(eur('90071992547409.93')) })
    expect(await gate('90071992547414.93', { view })).toBe('satisfied')
    expect(await gate('90071992547414.94', { view })).toBe('unsatisfied')
  })

  it('refuses a delivery charge raised past the ceiling (#9084)', async () => {
    expect(await gate('4615.00')).toBe('unsatisfied')
  })

  it('accepts a lowered delivery charge and lowered goods with raised delivery within the ceiling (#9084)', async () => {
    expect(await gate('615.00')).toBe('satisfied')
    expect(await gate('619.99')).toBe('satisfied')
  })

  it('refuses another currency on the approval, the quote or the recorded delivery', async () => {
    expect(await gate('620.00', { view: approval({ amountGross: restoreMoney({ amount: '615.00', currencyCode: 'USD', currencyDecimalPlaces: 2 }) }) })).toBe('unsatisfied')
    expect(await gate('620.00', { currencyCode: 'USD' })).toBe('unsatisfied')
    expect(await gate('620.00', { raw: requirement({ quotedShippingGross: { amount: '5.00', currencyCode: 'USD', currencyDecimalPlaces: 2 } }) })).toBe('unsatisfied')
  })

  it('refuses an unreadable grand total', async () => {
    expect(await gate('not-a-number')).toBe('unsatisfied')
  })

  it('refuses every status but approved', async () => {
    for (const status of ['pending', 'expired', 'rejected', 'withdrawn']) {
      expect(await gate('100.00', { view: approval({ status }) })).toBe('unsatisfied')
    }
  })

  it('skips the gate for no requirement or a requirement that is not required', async () => {
    expect(await gate('9999.00', { raw: null })).toBe('not_required')
    expect(await gate('9999.00', { raw: requirement({ required: false, approvalId: null }) })).toBe('not_required')
  })

  it('fails closed for a malformed requirement', async () => {
    expect(await gate('1.00', { raw: { unexpected: true } })).toBe('unsatisfied')
    expect(await gate('1.00', { raw: requirement({ quotedShippingGross: { amount: 5 } }) })).toBe('unsatisfied')
  })
})

describe('createQuoteApprovalLookup', () => {
  const view = { ...approval(), approvalPolicy: 'any', buyer: {} }

  it('reads through the factory with the transaction EntityManager', async () => {
    const getApproval = jest.fn(async () => view)
    const factory = jest.fn(() => ({ getApproval }))
    const trx = { id: 'trx' }
    const container = { resolve: jest.fn((name: string) => (name === 'customerPurchaseApprovalServiceFactory' ? factory : undefined)) }
    const lookup = createQuoteApprovalLookup(container, SCOPE, trx as never)
    expect(await lookup?.(APPROVAL_ID)).toEqual(approval())
    expect(factory).toHaveBeenCalledWith(trx)
    expect(getApproval).toHaveBeenCalledWith({ scope: SCOPE, approvalId: APPROVAL_ID })
  })

  it('reads through the request-root service without a transaction', async () => {
    const getApproval = jest.fn(async () => null)
    const container = { resolve: jest.fn((name: string) => (name === 'customerPurchaseApprovalService' ? { getApproval } : undefined)) }
    const lookup = createQuoteApprovalLookup(container, SCOPE)
    expect(await lookup?.(APPROVAL_ID)).toBeNull()
  })

  it('is null when customer_groups is not registered', () => {
    expect(createQuoteApprovalLookup({ resolve: () => undefined }, SCOPE, {} as never)).toBeNull()
    expect(createQuoteApprovalLookup({ resolve: () => undefined }, SCOPE)).toBeNull()
  })

  it('propagates a registered peer that fails to build', () => {
    const container = { resolve: () => { throw new Error('boom') } }
    expect(() => createQuoteApprovalLookup(container, SCOPE)).toThrow('boom')
  })
})
