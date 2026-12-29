import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerCompanyFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import {
  createCustomerGroupFixture,
  createCustomerGroupMembershipFixture,
  deleteCustomerGroupIfExists,
  deleteCustomerGroupMembershipIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures'
import {
  CART_CURRENT_PATH,
  cartStorefrontRequest,
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  readCartRow,
  uniqueStamp,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers'
import {
  SESSION_CURRENT_PATH,
  createCheckoutSession,
  deleteSessionsForCarts,
  expectNoForbiddenKeys,
  sessionRequest,
} from './helpers/sessions'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'cart', 'ecommerce', 'customer_accounts', 'customer_groups', 'customers', 'sales'],
}

type Buyer = { user: CustomerUserFixture; session: PortalSession }

/**
 * TC-CHKT-054: `GET /api/checkout/sessions/current` (§9.0, §9.3, R10/C21). The session token is
 * read from `X-Checkout-Session-Token` only; an unknown token, a binding mismatch and another
 * tenant's session answer one 404 body; a guest cart a buyer later claims needs that buyer's
 * session; the view carries no internal column.
 */
test.describe('TC-CHKT-054: current checkout session read', () => {
  test.describe.configure({ mode: 'serial' })

  let adminToken = ''
  let superadminToken = ''
  let store: CartStorefrontFixture | null = null
  let ownerCompanyId: string | null = null
  let ownerGroupId: string | null = null
  let ownerMembershipId: string | null = null
  let owner: Buyer | null = null
  let otherBuyer: Buyer | null = null
  let tenantB: SecondTenantCartActor | null = null
  let storeB: CartStorefrontFixture | null = null
  const cartIds: string[] = []

  test.beforeAll(async ({ request }) => {
    test.setTimeout(60_000)
    adminToken = await getAuthToken(request, 'admin')
    superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    store = await createCartStorefrontFixture(request, adminToken, {})
    const stamp = uniqueStamp()
    ownerCompanyId = await createCustomerCompanyFixture(request, adminToken, `QA Session Read Company ${stamp}`)
    ownerGroupId = await createCustomerGroupFixture(request, adminToken, { code: `qa-chkt-read-${stamp}`, name: `QA Session Read ${stamp}`, kind: 'b2b' })
    ownerMembershipId = await createCustomerGroupMembershipFixture(request, adminToken, { groupId: ownerGroupId, customerId: ownerCompanyId })
    const ownerUser = await createCustomerUserFixture(request, adminToken, {
      displayName: `QA Session Read Owner ${stamp}`,
      customerEntityId: ownerCompanyId,
    })
    owner = { user: ownerUser, session: await portalLogin(request, { email: ownerUser.email, password: ownerUser.password, tenantId }) }
    const otherUser = await createCustomerUserFixture(request, adminToken, { displayName: `QA Session Read Other ${stamp}` })
    otherBuyer = { user: otherUser, session: await portalLogin(request, { email: otherUser.email, password: otherUser.password, tenantId }) }
  })

  test.afterAll(async ({ request }) => {
    try {
      await deleteSessionsForCarts(cartIds)
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, otherBuyer?.user.id ?? null)
      await deleteCustomerUserFixture(request, adminToken, owner?.user.id ?? null)
      await deleteCustomerGroupMembershipIfExists(request, adminToken, ownerMembershipId)
      await deleteCustomerGroupIfExists(request, adminToken, ownerGroupId)
      await deleteCustomerCompanyFixture(request, adminToken, ownerCompanyId)
      await cleanupCartStorefrontFixture(request, tenantB?.token ?? null, storeB)
      if (superadminToken) await cleanupSecondTenantCartActor(request, superadminToken, tenantB)
      await cleanupCartStorefrontFixture(request, adminToken, store)
    }
  })

  async function guestSession(hostname = store!.hostname) {
    const cart = await createStorefrontCart(hostname)
    cartIds.push(cart.cartId)
    return { cart, created: await createCheckoutSession(hostname, cart.token) }
  }

  test('the header token reads the session; a path or query token is never accepted', async () => {
    const { created } = await guestSession()

    const read = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken: created.token })
    expect(read.status, read.text).toBe(200)
    expect((read.body as { session: { id: string } }).session.id).toBe(created.session.id)

    const byQuery = await sessionRequest(store!.hostname, `${SESSION_CURRENT_PATH}?token=${encodeURIComponent(created.token)}`, { method: 'GET' })
    expect(byQuery.status, byQuery.text).toBe(404)
    const byPath = await sessionRequest(store!.hostname, `/api/checkout/sessions/${encodeURIComponent(created.token)}`, { method: 'GET' })
    expect([401, 403, 404], byPath.text).toContain(byPath.status)
    expect(byPath.text).not.toContain(created.session.id)
  })

  test('an unknown token, a binding mismatch and another tenant\'s session answer one 404 body', async ({ request }) => {
    const ownCookie = portalCookieHeaders(owner!.session)
    const identifiedCart = await createStorefrontCart(store!.hostname, ownCookie)
    cartIds.push(identifiedCart.cartId)
    const identified = await createCheckoutSession(store!.hostname, identifiedCart.token, ownCookie)

    tenantB = await createSecondTenantCartActor(request, superadminToken, uniqueStamp())
    storeB = await createCartStorefrontFixture(request, tenantB.token, {})
    const foreign = await guestSession(storeB.hostname)

    const unknown = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken: 'unknown-session-token' })
    expect(unknown.status, unknown.text).toBe(404)
    const refusals = [
      await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken: identified.token }),
      await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
        method: 'GET',
        sessionToken: identified.token,
        headers: portalCookieHeaders(otherBuyer!.session),
      }),
      await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
        method: 'GET',
        sessionToken: identified.token,
        headers: { Authorization: `Bearer ${adminToken}` },
      }),
      await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
        method: 'GET',
        sessionToken: foreign.created.token,
        headers: ownCookie,
      }),
    ]
    for (const refused of refusals) {
      expect(refused.status, refused.text).toBe(404)
      expect(refused.text).toBe(unknown.text)
    }

    const own = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken: identified.token, headers: ownCookie })
    expect(own.status, own.text).toBe(200)
  })

  test('a guest cart the buyer later claims needs the buyer\'s session', async () => {
    const { cart, created } = await guestSession()
    const ownCookie = portalCookieHeaders(owner!.session)

    const claimed = await cartStorefrontRequest(store!.hostname, CART_CURRENT_PATH, { method: 'GET', cartToken: cart.token, headers: ownCookie })
    expect(claimed.status, claimed.text).toBe(200)
    expect((await readCartRow(cart.cartId))?.customerUserId).toBe(owner!.user.id)

    const tokenOnly = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken: created.token })
    expect(tokenOnly.status, tokenOnly.text).toBe(404)
    const withSession = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken: created.token, headers: ownCookie })
    expect(withSession.status, withSession.text).toBe(200)
  })

  test('the session view carries no internal column', async () => {
    const { created } = await guestSession()
    const read = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken: created.token })
    expect(read.status, read.text).toBe(200)
    expectNoForbiddenKeys(read.body, [created.token])
    expect((read.body as { session: Record<string, unknown> }).session).toEqual(expect.objectContaining({
      requiredSteps: ['contact', 'addresses', 'delivery', 'payment', 'review'],
      completedSteps: [],
      invalidation: null,
    }))
  })
})
