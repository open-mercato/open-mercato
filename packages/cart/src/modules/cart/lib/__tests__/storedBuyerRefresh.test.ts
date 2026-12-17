/** @jest-environment node */
import { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildStoredBuyerRefreshInput, refreshStoredBuyerIdentity } from '../storedBuyerRefresh'
import type { StoredBuyerRefreshCaller } from '../storedBuyerRefresh'

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const ORG_ID = '00000000-0000-4000-8000-000000000002'

function makeCart(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cart-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    storeId: null,
    customerId: 'customer-1',
    customerUserId: 'customer-user-1',
    taxMode: 'gross' as const,
    ...overrides,
  }
}

function makeContainer(service: unknown) {
  return {
    resolve: (name: string) => {
      if (name === 'storeContextService' && service !== undefined) return service
      return undefined
    },
  }
}

function resolved(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    storeId: null,
    customerId: 'customer-1',
    customerIds: ['customer-1', 'company-1'],
    customerUserId: 'customer-user-1',
    customerGroupIds: ['group-1'],
    priceKindId: 'price-kind-1',
    taxMode: null,
    currencyCode: 'EUR',
    buyerDigest: 'digest-2',
    ...overrides,
  }
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return undefined
}

describe('refreshStoredBuyerIdentity', () => {
  it('builds the input with customerUserId alone, and storeId only when the cart has one (D-R5-SF2)', () => {
    expect(buildStoredBuyerRefreshInput(makeCart())).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, customerUserId: 'customer-user-1' })
    expect(buildStoredBuyerRefreshInput(makeCart({ customerUserId: null, storeId: 'store-1' }))).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      storeId: 'store-1',
      customerId: 'customer-1',
    })
  })

  it('answers unavailable when storeContextService is not registered', async () => {
    await expect(refreshStoredBuyerIdentity(makeContainer(undefined), makeCart(), 'admin_reprice')).resolves.toEqual({ status: 'unavailable' })
  })

  it.each<StoredBuyerRefreshCaller>(['lock', 'admin_reprice'])('answers 503 buyer_resolution_unavailable without resolveForBuyer (%s)', async (caller) => {
    const error = await capture(refreshStoredBuyerIdentity(makeContainer({}), makeCart(), caller))
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(503)
    expect((error as { body: Record<string, unknown> }).body).toMatchObject({ code: 'buyer_resolution_unavailable' })
  })

  it.each([
    ['admin_reprice', 'store_misconfigured', 503, 'store_misconfigured'],
    ['admin_reprice', 'buyer_out_of_scope', 409, 'cart_buyer_unresolvable'],
    ['admin_reprice', 'store_out_of_scope', 409, 'cart_buyer_unresolvable'],
    ['lock', 'store_misconfigured', 409, 'cart_buyer_unresolvable'],
    ['lock', 'buyer_out_of_scope', 409, 'cart_buyer_unresolvable'],
  ] as const)('maps a %s refusal %s to %i %s', async (caller, code, status, answer) => {
    const refusalStatus = code === 'store_misconfigured' ? 503 : 403
    const service = { resolveForBuyer: jest.fn(async () => { throw new StorefrontResolutionError(refusalStatus, code) }) }
    const error = await capture(refreshStoredBuyerIdentity(makeContainer(service), makeCart(), caller))
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(status)
    expect((error as { body: Record<string, unknown> }).body).toMatchObject({ code: answer })
  })

  it('lets any other error propagate', async () => {
    const service = { resolveForBuyer: jest.fn(async () => { throw new Error('[internal] boom') }) }
    const error = await capture(refreshStoredBuyerIdentity(makeContainer(service), makeCart(), 'admin_reprice'))
    expect(isCrudHttpError(error)).toBe(false)
    expect((error as Error).message).toBe('[internal] boom')
  })

  it('returns the refreshed fields and the assortment scope the service resolved', async () => {
    const assortmentScope = { kind: 'scope' }
    const service = { resolveForBuyer: jest.fn(async () => resolved({ storeId: 'store-1', assortmentScope })) }
    const result = await refreshStoredBuyerIdentity(makeContainer(service), makeCart({ storeId: 'store-1' }), 'admin_reprice')
    expect(result).toEqual({
      status: 'refreshed',
      fields: {
        customerId: 'customer-1',
        customerIds: ['customer-1', 'company-1'],
        customerUserId: 'customer-user-1',
        customerGroupIds: ['group-1'],
        priceKindId: 'price-kind-1',
        taxMode: 'gross',
        buyerDigest: 'digest-2',
      },
      assortmentScope,
    })
  })

  it('omits the assortment scope when the service returned none', async () => {
    const service = { resolveForBuyer: jest.fn(async () => resolved()) }
    const result = await refreshStoredBuyerIdentity(makeContainer(service), makeCart(), 'lock')
    expect(result).not.toHaveProperty('assortmentScope')
  })
})
