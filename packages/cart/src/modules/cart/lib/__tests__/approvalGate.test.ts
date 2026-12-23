import { asFunction, asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createMoney, restoreMoney } from '@open-mercato/shared/lib/money'
import {
  approvalCovers,
  approvalForCart,
  approvalQualifies,
  computeGoodsGrossExact,
  computeRequiresApproval,
  isApprovalServiceError,
  normalizeApprovalExpiryDays,
  resolveCartRequiresApproval,
  resolveCartTermsReader,
  tryResolveCustomerPurchaseApprovalService,
  tryResolveTransactionBoundApprovalService,
} from '../approvalGate'
import type { CartApprovalReader, CartTermsReader } from '../approvalGate'

const USD = restoreMoney({ amount: '0', currencyCode: 'USD', currencyDecimalPlaces: 2 }).currency
const EUR = restoreMoney({ amount: '0', currencyCode: 'EUR', currencyDecimalPlaces: 2 }).currency

const requestEm = { name: 'request-em' } as unknown as EntityManager
const lockEm = { name: 'lock-em' } as unknown as EntityManager

const baseCart = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  customerId: 'cust-1',
  customerIds: ['cust-1', 'company-1'],
  currencyCode: 'USD',
}

function termsReader(terms: { approvalRequiredAbove: number | null; termsCurrencyCode?: string | null }) {
  return { resolveTerms: jest.fn(async () => terms) }
}

function buildRequestContainer(build: (em: EntityManager) => CartTermsReader) {
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  const seenEms: EntityManager[] = []
  container.register({
    em: asValue(requestEm),
    customerGroupsService: asFunction(({ em }: { em: EntityManager }) => {
      seenEms.push(em)
      return build(em)
    }).scoped(),
  })
  return { container, seenEms }
}

describe('computeGoodsGrossExact (§9a.1, I3)', () => {
  it('reads the exact decimal string first', () => {
    expect(computeGoodsGrossExact({ grandTotalGrossAmountExact: '1000.1000001', grandTotalGrossAmount: 1000.1 })).toBe('1000.1000001')
  })

  it('falls back to the legacy float total as its decimal string', () => {
    expect(computeGoodsGrossExact({ grandTotalGrossAmount: 24.5 })).toBe('24.5')
    expect(computeGoodsGrossExact({ grandTotalGrossAmount: '24.50' })).toBe('24.5')
  })

  it("is '0' for a missing or unreadable total", () => {
    expect(computeGoodsGrossExact({})).toBe('0')
    expect(computeGoodsGrossExact(null)).toBe('0')
    expect(computeGoodsGrossExact(undefined)).toBe('0')
    expect(computeGoodsGrossExact({ grandTotalGrossAmountExact: 'not-a-number' })).toBe('0')
  })
})

describe('computeRequiresApproval (§9a.2)', () => {
  const cases: Array<[string, number | null, string | null | undefined, string, boolean]> = [
    ['no threshold', null, 'USD', '1000000', false],
    ['no threshold, currency mismatch', null, 'EUR', '1', false],
    ['currency mismatch below the threshold', 1000, 'EUR', '1', true],
    ['null termsCurrencyCode with a threshold', 1000, null, '1', true],
    ['undefined termsCurrencyCode with a threshold', 1000, undefined, '1', true],
    ['exactly at the threshold', 100, 'USD', '100', false],
    ['below the threshold', 100, 'USD', '99.99', false],
    ['above the threshold', 100, 'USD', '100.01', true],
    ['one minor unit over a value a float rounds', 1000.1, 'USD', '1000.1000001', true],
    ['equal to a fractional threshold', 1000.1, 'USD', '1000.1000', false],
  ]

  it.each(cases)('%s', (_label, approvalRequiredAbove, termsCurrencyCode, goodsGrossExact, expected) => {
    expect(
      computeRequiresApproval({ approvalRequiredAbove, termsCurrencyCode, cartCurrencyCode: 'USD', goodsGrossExact }),
    ).toBe(expected)
  })
})

describe('approvalForCart (§9a.4)', () => {
  const view = (subjectType: string, subjectId: string) => ({
    id: 'approval-1',
    status: 'approved',
    amountGross: createMoney('100', USD),
    subjectType,
    subjectId,
  })

  it("keeps the cart's own approval", () => {
    const approval = view('cart', 'cart-1')
    expect(approvalForCart(approval, 'cart-1')).toBe(approval)
  })

  it.each([
    ['another cart', view('cart', 'cart-2')],
    ['another subject type', view('quote', 'cart-1')],
  ])('drops an approval of %s', (_label, approval) => {
    expect(approvalForCart(approval, 'cart-1')).toBeNull()
  })

  it('passes a missing approval through', () => {
    expect(approvalForCart(null, 'cart-1')).toBeNull()
  })
})

describe('approvalQualifies (§9a.3)', () => {
  const approved = (amount: string, currency = USD) => ({ status: 'approved', amountGross: createMoney(amount, currency) })

  it('needs an approval', () => {
    expect(approvalQualifies({ approval: null, cartCurrencyCode: 'USD', goodsGrossExact: '1' })).toBe(false)
  })

  it.each(['pending', 'rejected', 'expired', 'withdrawn'])('a %s approval never qualifies', (status) => {
    expect(
      approvalQualifies({ approval: { status, amountGross: createMoney('5000', USD) }, cartCurrencyCode: 'USD', goodsGrossExact: '1' }),
    ).toBe(false)
  })

  it('an approval in another currency never qualifies', () => {
    expect(approvalQualifies({ approval: approved('5000', EUR), cartCurrencyCode: 'USD', goodsGrossExact: '1' })).toBe(false)
  })

  it('qualifies when the approved amount equals or exceeds the goods gross', () => {
    expect(approvalQualifies({ approval: approved('1500'), cartCurrencyCode: 'USD', goodsGrossExact: '1500.0000' })).toBe(true)
    expect(approvalQualifies({ approval: approved('1500'), cartCurrencyCode: 'USD', goodsGrossExact: '1200' })).toBe(true)
  })

  it('does not qualify once the goods gross is above the approved amount', () => {
    expect(approvalQualifies({ approval: approved('1500'), cartCurrencyCode: 'USD', goodsGrossExact: '1500.0001' })).toBe(false)
  })
})

describe('resolveCartTermsReader', () => {
  it("resolves from a child scope whose em is the caller's em", async () => {
    const { container, seenEms } = buildRequestContainer(() => termsReader({ approvalRequiredAbove: null }))
    const handle = resolveCartTermsReader(container, lockEm)
    expect(handle.reader).not.toBeNull()
    expect(seenEms).toEqual([lockEm])
    await handle.dispose()
    expect(container.resolve<EntityManager>('em')).toBe(requestEm)
  })

  it('resolves from the container itself without an em', async () => {
    const { container, seenEms } = buildRequestContainer(() => termsReader({ approvalRequiredAbove: null }))
    const handle = resolveCartTermsReader(container)
    expect(handle.reader).not.toBeNull()
    expect(seenEms).toEqual([requestEm])
    await handle.dispose()
  })

  it('resolves from a container that cannot create a scope', async () => {
    const reader = termsReader({ approvalRequiredAbove: null })
    const container = { resolve: jest.fn(() => reader) }
    const handle = resolveCartTermsReader(container, lockEm)
    expect(handle.reader).toBe(reader)
    expect(container.resolve).toHaveBeenCalledWith('customerGroupsService', { allowUnregistered: true })
  })

  it('is null when customerGroupsService is not registered', async () => {
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    container.register({ em: asValue(requestEm) })
    const handle = resolveCartTermsReader(container, lockEm)
    expect(handle.reader).toBeNull()
    await handle.dispose()
  })
})

describe('resolveCartRequiresApproval', () => {
  it('is false, without an error, when customer_groups is not registered', async () => {
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    await expect(resolveCartRequiresApproval(container, baseCart, '1000000', { em: lockEm })).resolves.toBe(false)
  })

  it('reads the terms for the cart buyer and applies §9a.2', async () => {
    const reader = termsReader({ approvalRequiredAbove: 100, termsCurrencyCode: 'USD' })
    const { container, seenEms } = buildRequestContainer(() => reader)

    await expect(resolveCartRequiresApproval(container, baseCart, '150', { em: lockEm })).resolves.toBe(true)
    await expect(resolveCartRequiresApproval(container, baseCart, '100', { em: lockEm })).resolves.toBe(false)
    expect(reader.resolveTerms).toHaveBeenCalledWith({
      customerId: 'cust-1',
      customerIds: ['cust-1', 'company-1'],
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(seenEms).toEqual([lockEm, lockEm])
  })

  it('passes a guest identity as null customerId and no customerIds', async () => {
    const reader = termsReader({ approvalRequiredAbove: 10, termsCurrencyCode: 'USD' })
    const { container } = buildRequestContainer(() => reader)
    const guest = { ...baseCart, customerId: null, customerIds: null }
    await expect(resolveCartRequiresApproval(container, guest as never, '11')).resolves.toBe(true)
    expect(reader.resolveTerms).toHaveBeenCalledWith(expect.objectContaining({ customerId: null, customerIds: [] }))
  })

  it('propagates a failure of a registered reader', async () => {
    const { container } = buildRequestContainer(() => ({
      resolveTerms: async () => {
        throw new Error('terms read failed')
      },
    }))
    await expect(resolveCartRequiresApproval(container, baseCart, '1', { em: lockEm })).rejects.toThrow('terms read failed')
  })

  it('propagates a construction failure of a registered reader', async () => {
    const { container } = buildRequestContainer(() => {
      throw new Error('cannot build customerGroupsService')
    })
    await expect(resolveCartRequiresApproval(container, baseCart, '1', { em: lockEm })).rejects.toThrow(
      'cannot build customerGroupsService',
    )
  })
})

describe('tryResolveTransactionBoundApprovalService', () => {
  it("builds the reader from the factory with the caller's em", () => {
    const reader: CartApprovalReader = { getApproval: jest.fn() }
    const factory = jest.fn(() => reader)
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    container.register({ customerPurchaseApprovalServiceFactory: asValue(factory) })
    expect(tryResolveTransactionBoundApprovalService(container, lockEm)).toBe(reader)
    expect(factory).toHaveBeenCalledWith(lockEm)
  })

  it('has no fallback to the request-root approval service', () => {
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    container.register({ customerPurchaseApprovalService: asValue({ getApproval: jest.fn() }) })
    expect(tryResolveTransactionBoundApprovalService(container, lockEm)).toBeNull()
  })
})

describe('approvalCovers (§9a.4)', () => {
  it('covers in the cart currency at or above the goods gross, whatever the status', () => {
    const approval = { amountGross: createMoney('100.00', USD) }
    expect(approvalCovers(approval, 'USD', '100.00')).toBe(true)
    expect(approvalCovers(approval, 'USD', '99.99')).toBe(true)
    expect(approvalCovers(approval, 'USD', '100.01')).toBe(false)
  })

  it('never covers in another currency', () => {
    expect(approvalCovers({ amountGross: createMoney('500.00', EUR) }, 'USD', '1.00')).toBe(false)
  })

  it('keeps approvalQualifies as approved and covering', () => {
    const amountGross = createMoney('100.00', USD)
    expect(approvalQualifies({ approval: { status: 'pending', amountGross }, cartCurrencyCode: 'USD', goodsGrossExact: '1' })).toBe(false)
    expect(approvalQualifies({ approval: { status: 'approved', amountGross }, cartCurrencyCode: 'USD', goodsGrossExact: '1' })).toBe(true)
  })
})

describe('isApprovalServiceError', () => {
  it('recognises the customer_groups error by its shape, not by instanceof', () => {
    const shapeOnly = { name: 'CustomerPurchaseApprovalServiceError', code: 'approval_not_pending' }
    expect(isApprovalServiceError(shapeOnly, 'approval_not_pending')).toBe(true)
    expect(isApprovalServiceError(shapeOnly, 'invalid_buyer')).toBe(false)
  })

  it('rejects other errors and non-objects', () => {
    const other = Object.assign(new Error('boom'), { code: 'approval_not_pending' })
    expect(isApprovalServiceError(other, 'approval_not_pending')).toBe(false)
    expect(isApprovalServiceError(null, 'approval_not_pending')).toBe(false)
    expect(isApprovalServiceError('approval_not_pending', 'approval_not_pending')).toBe(false)
  })
})

describe('tryResolveCustomerPurchaseApprovalService', () => {
  it('reads the request-root service', () => {
    const service = { getApproval: jest.fn(), requestApproval: jest.fn(), withdrawApproval: jest.fn() }
    const container = createContainer({ injectionMode: InjectionMode.PROXY })
    container.register({ customerPurchaseApprovalService: asValue(service) })
    expect(tryResolveCustomerPurchaseApprovalService(container)).toBe(service)
  })

  it('is null when customer_groups is not registered', () => {
    expect(tryResolveCustomerPurchaseApprovalService(createContainer())).toBeNull()
  })
})

describe('normalizeApprovalExpiryDays', () => {
  it('keeps a positive finite number, also from a string', () => {
    expect(normalizeApprovalExpiryDays(30)).toBe(30)
    expect(normalizeApprovalExpiryDays('7')).toBe(7)
  })

  it('falls back to 14 days', () => {
    for (const value of [undefined, null, 0, -3, Number.NaN, Number.POSITIVE_INFINITY, '', 'x', {}]) {
      expect(normalizeApprovalExpiryDays(value)).toBe(14)
    }
  })
})
