import { randomUUID } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { CartCreateCommandInput, CartCreateResult } from '../../../commands/cart'
import type { CartLinesAddInput } from '../../../commands/lines'
import '../../../commands/cart'
import '../../../commands/lines'
import {
  cartRacesRunAgainstPostgres,
  type CartRaceHarness,
  type HarnessContextServices,
  type TenantScope,
} from '../../../commands/__tests__/support/cartCommandRaceHarness'

let mockRequestContainer: AwilixContainer | null = null
let mockScope: TenantScope | null = null

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => {
    if (!mockRequestContainer) throw new Error('[internal] no request container prepared')
    return mockRequestContainer
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () =>
    mockScope ? { sub: 'staff-admin', tenantId: mockScope.tenantId, orgId: mockScope.organizationId } : null,
  ),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () =>
    mockScope
      ? { selectedId: mockScope.organizationId, filterIds: [mockScope.organizationId], allowedIds: [mockScope.organizationId], tenantId: mockScope.tenantId }
      : null,
  ),
}))

import { POST } from '../[id]/reprice/route'
import { startCartRaceHarness } from '../../../commands/__tests__/support/cartCommandRaceHarness'

/**
 * Cart spec §14 `TC-CART-TRUST-07` and the §4.1 generated total column (slice CA4a), on real
 * PostgreSQL. The admin re-price runs through its route with only the request container, the
 * staff session and the organization scope mocked onto the harness, so the identity refresh,
 * the optimistic lock and `cart.reprice` are the real ones.
 */
const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip

const grantingRbac = { userHasAllFeatures: async () => true, getGrantedFeatures: async () => ['*'] }

type CartRow = Record<string, unknown>

describeWithPostgres('admin re-price and the generated total column (real commands, PostgreSQL)', () => {
  let harness: CartRaceHarness | undefined

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-admin-reprice')
  }, 120_000)

  afterEach(async () => {
    mockRequestContainer = null
    mockScope = null
    expect(await h().releaseAll()).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  async function readRow(cartId: string): Promise<CartRow> {
    const rows = await h().orm.em.fork().getConnection().execute<CartRow[]>('select * from carts where id = ?', [cartId])
    return rows[0]
  }

  async function execute(sql: string, params: unknown[]): Promise<void> {
    await h().orm.em.fork().getConnection().execute(sql, params)
  }

  async function apiCartWithBuyer(scope: TenantScope, buyer: Record<string, unknown>): Promise<string> {
    const product = await h().seedPricedProduct(scope)
    const ctx = h().requestContext(scope, { rbacService: grantingRbac })
    const created = await h().runInContext<CartCreateCommandInput, CartCreateResult>('cart.create', {
      channel: 'api',
      storeId: null,
      salesChannelId: null,
      currencyCode: 'USD',
      locale: 'en-US',
      taxMode: 'net',
      customerId: null,
      customerUserId: null,
      email: null,
      ...buyer,
    } as CartCreateCommandInput, ctx)
    await h().runInContext<CartLinesAddInput, unknown>('cart.lines.add', {
      ...scope,
      cartId: created.cartId,
      productId: product.productId,
      quantity: '1',
      addedByActorType: 'rep',
    }, h().requestContext(scope, { rbacService: grantingRbac }))
    return created.cartId
  }

  async function postReprice(scope: TenantScope, cartId: string, services: HarnessContextServices = {}, expected?: string) {
    const cart = await h().readCart(cartId)
    mockScope = scope
    mockRequestContainer = h().requestContext(scope, { rbacService: grantingRbac, ...services }).container
    const response = await POST(
      new Request(`http://localhost/api/cart/carts/${cartId}/reprice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: expected ?? cart.updatedAt.toISOString() },
        body: '{}',
      }),
      { params: Promise.resolve({ id: cartId }) },
    )
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  describe('TC-CART-TRUST-07: the admin re-price refreshes the stored buyer identity (§6a.4 admin row)', () => {
    it('re-prices with the stored identity when the service is not registered', async () => {
      const scope = h().newTenant()
      const customerId = randomUUID()
      const cartId = await apiCartWithBuyer(scope, { customerId })

      const outcome = await postReprice(scope, cartId)

      expect(outcome.status).toBe(200)
      expect(outcome.body.versionBumpReason).toBe('repricing')
      expect((await h().readCart(cartId)).customerIds).toEqual([customerId])
    })

    const refusals: Array<[string, HarnessContextServices, number, string]> = [
      ['a service without resolveForBuyer', { storeContextService: { resolve: async () => null } }, 503, 'buyer_resolution_unavailable'],
      ['a store_misconfigured refusal', { storeContextService: { resolveForBuyer: async () => { throw new StorefrontResolutionError(503, 'store_misconfigured') } } }, 503, 'store_misconfigured'],
      ['a buyer_out_of_scope refusal', { storeContextService: { resolveForBuyer: async () => { throw new StorefrontResolutionError(403, 'buyer_out_of_scope') } } }, 409, 'cart_buyer_unresolvable'],
    ]

    it.each(refusals)('%s answers %i %s and leaves the row byte-identical', async (_label, services, status, code) => {
      const scope = h().newTenant()
      const cartId = await apiCartWithBuyer(scope, { customerId: randomUUID() })
      const before = await readRow(cartId)

      const outcome = await postReprice(scope, cartId, services)

      expect(outcome.status).toBe(status)
      expect(outcome.body.code).toBe(code)
      expect(await readRow(cartId)).toEqual(before)
    })

    it('writes the refreshed buyer and never rewrites customerUserId', async () => {
      const scope = h().newTenant()
      const customerUserId = randomUUID()
      const companyId = randomUUID()
      const refreshedGroup = randomUUID()
      const cartId = await apiCartWithBuyer(scope, { customerUserId, customerId: companyId })
      const resolveForBuyer = jest.fn(async () => ({
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        storeId: null,
        customerId: companyId,
        customerIds: [companyId],
        customerUserId: randomUUID(),
        customerGroupIds: [refreshedGroup],
        priceKindId: null,
        taxMode: 'gross' as const,
        currencyCode: null,
        buyerDigest: 'digest-admin-reprice',
      }))

      const outcome = await postReprice(scope, cartId, { storeContextService: { resolveForBuyer } })

      expect(outcome.status).toBe(200)
      expect(resolveForBuyer).toHaveBeenCalledWith({ tenantId: scope.tenantId, organizationId: scope.organizationId, customerUserId })
      const cart = await h().readCart(cartId)
      expect(cart.customerGroupIds).toEqual([refreshedGroup])
      expect(cart.buyerDigest).toBe('digest-admin-reprice')
      expect(cart.customerUserId).toBe(customerUserId)
      expect(cart.taxMode).toBe('net')
    })

    it('answers 409 with the current cart for a stale version and writes nothing', async () => {
      const scope = h().newTenant()
      const cartId = await apiCartWithBuyer(scope, { customerId: randomUUID() })
      const before = await readRow(cartId)
      const current = await h().readCart(cartId)

      const outcome = await postReprice(scope, cartId, {}, '2020-01-01T00:00:00.000Z')

      expect(outcome.status).toBe(409)
      expect(outcome.body.currentUpdatedAt).toBe(current.updatedAt.toISOString())
      expect(outcome.body.cart).toMatchObject({ updatedAt: current.updatedAt.toISOString(), status: 'active' })
      expect(await readRow(cartId)).toEqual(before)
    })
  })

  it('re-prices an abandoned basket without reactivating it or moving last_activity_at', async () => {
    const scope = h().newTenant()
    const cartId = await apiCartWithBuyer(scope, { customerId: randomUUID() })
    const lastActivityAt = new Date('2026-01-01T00:00:00.000Z')
    await execute('update carts set status = ?, last_activity_at = ? where id = ?', ['abandoned', lastActivityAt, cartId])

    const outcome = await postReprice(scope, cartId)

    expect(outcome.status).toBe(200)
    const row = await readRow(cartId)
    expect(row.status).toBe('abandoned')
    expect(new Date(row.last_activity_at as string).getTime()).toBe(lastActivityAt.getTime())
  })

  describe('the generated grand_total_gross_amount column (§4.1)', () => {
    it('computes from the exact key, falls back to the display key, and sorts a value above 10^12', async () => {
      const scope = h().newTenant()
      const large = await apiCartWithBuyer(scope, { customerId: randomUUID() })
      const small = await apiCartWithBuyer(scope, { customerId: randomUUID() })
      const displayOnly = await apiCartWithBuyer(scope, { customerId: randomUUID() })
      await execute('update carts set totals = ?::jsonb where id = ?', [JSON.stringify({ grandTotalGrossAmountExact: '1234567890123.4567', grandTotalGrossAmount: '1' }), large])
      await execute('update carts set totals = ?::jsonb where id = ?', [JSON.stringify({ grandTotalGrossAmountExact: '9.99', grandTotalGrossAmount: '9.99' }), small])
      await execute('update carts set totals = ?::jsonb where id = ?', [JSON.stringify({ grandTotalGrossAmount: '50.00' }), displayOnly])

      expect(String((await readRow(large)).grand_total_gross_amount)).toBe('1234567890123.4567')
      expect(String((await readRow(displayOnly)).grand_total_gross_amount)).toBe('50.00')

      const ordered = await h().orm.em.fork().getConnection().execute<Array<{ id: string }>>(
        'select id from carts where tenant_id = ? order by grand_total_gross_amount desc',
        [scope.tenantId],
      )
      expect(ordered.map((row) => row.id)).toEqual([large, displayOnly, small])
    })
  })
})
