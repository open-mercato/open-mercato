import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import {
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  uniqueStamp,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers'
import {
  SESSIONS_PATH,
  SESSION_CURRENT_PATH,
  createCheckoutSession,
  deleteSessionsForCarts,
  expectNoForbiddenKeys,
  hashSessionToken,
  readSessionEventKinds,
  readSessionRow,
  sessionRequest,
} from './helpers/sessions'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'cart', 'ecommerce', 'customer_accounts', 'sales'],
}

type Buyer = { user: CustomerUserFixture; session: PortalSession }

/**
 * TC-CHKT-053: `POST /api/checkout/sessions` (§9.0). A guest cart opens a session with its
 * `X-Cart-Token` alone; an identified cart needs its own buyer's customer session (D-R5-21);
 * the plaintext token is returned once and only its hash is stored; a second create supersedes
 * the open session; a cart token of another tenant answers the unknown-cart 404.
 */
test.describe('TC-CHKT-053: checkout session create', () => {
  test.describe.configure({ mode: 'serial' })

  let adminToken = ''
  let superadminToken = ''
  let store: CartStorefrontFixture | null = null
  let owner: Buyer | null = null
  let otherBuyer: Buyer | null = null
  let tenantB: SecondTenantCartActor | null = null
  let storeB: CartStorefrontFixture | null = null
  const cartIds: string[] = []

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin')
    superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    store = await createCartStorefrontFixture(request, adminToken, {})
    const stamp = uniqueStamp()
    const ownerUser = await createCustomerUserFixture(request, adminToken, { displayName: `QA Session Owner ${stamp}` })
    owner = { user: ownerUser, session: await portalLogin(request, { email: ownerUser.email, password: ownerUser.password, tenantId }) }
    const otherUser = await createCustomerUserFixture(request, adminToken, { displayName: `QA Session Other ${stamp}` })
    otherBuyer = { user: otherUser, session: await portalLogin(request, { email: otherUser.email, password: otherUser.password, tenantId }) }
  })

  test.afterAll(async ({ request }) => {
    try {
      await deleteSessionsForCarts(cartIds)
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, otherBuyer?.user.id ?? null)
      await deleteCustomerUserFixture(request, adminToken, owner?.user.id ?? null)
      await cleanupCartStorefrontFixture(request, tenantB?.token ?? null, storeB)
      if (superadminToken) await cleanupSecondTenantCartActor(request, superadminToken, tenantB)
      await cleanupCartStorefrontFixture(request, adminToken, store)
    }
  })

  async function createCart(hostname: string, headers?: Record<string, string>) {
    const cart = await createStorefrontCart(hostname, headers)
    cartIds.push(cart.cartId)
    return cart
  }

  test('a guest cart opens a session with its cart token; the token comes back once and only its hash is stored', async () => {
    const cart = await createCart(store!.hostname)

    const created = await createCheckoutSession(store!.hostname, cart.token)

    expect(created.session).toEqual(expect.objectContaining({ status: 'open', step: 'contact', customerUserId: null }))
    expectNoForbiddenKeys(created.session)
    const row = await readSessionRow(created.session.id)
    expect(row?.token_hash).toBe(hashSessionToken(created.token))
    expect(JSON.stringify(row)).not.toContain(created.token)
    expect(row?.cart_id).toBe(cart.cartId)
    expect(await readSessionEventKinds(created.session.id)).toContain('session_created')

    const read = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken: created.token })
    expect(read.status, read.text).toBe(200)
    expect(read.body).not.toHaveProperty('token')
    expect(read.text).not.toContain(created.token)
  })

  test('an identified cart opens a session only with its own buyer\'s customer session', async () => {
    const ownCookie = portalCookieHeaders(owner!.session)
    const cart = await createCart(store!.hostname, ownCookie)

    const unknown = await sessionRequest(store!.hostname, SESSIONS_PATH, { cartToken: 'unknown-cart-token', body: { source: 'cart' } })
    expect(unknown.status, unknown.text).toBe(404)
    const anonymous = await sessionRequest(store!.hostname, SESSIONS_PATH, { cartToken: cart.token, body: { source: 'cart' } })
    expect(anonymous.status, anonymous.text).toBe(404)
    expect(anonymous.text).toBe(unknown.text)
    const foreignBuyer = await sessionRequest(store!.hostname, SESSIONS_PATH, {
      cartToken: cart.token,
      body: { source: 'cart' },
      headers: portalCookieHeaders(otherBuyer!.session),
    })
    expect(foreignBuyer.status, foreignBuyer.text).toBe(404)
    expect(foreignBuyer.text).toBe(unknown.text)

    const created = await createCheckoutSession(store!.hostname, cart.token, ownCookie)
    expect(created.session.customerUserId).toBe(owner!.user.id)
  })

  test('a second create supersedes the cart\'s open session', async () => {
    const cart = await createCart(store!.hostname)
    const first = await createCheckoutSession(store!.hostname, cart.token)

    const second = await createCheckoutSession(store!.hostname, cart.token)

    expect(second.session.id).not.toBe(first.session.id)
    expect((await readSessionRow(first.session.id))?.status).toBe('canceled')
    expect((await readSessionRow(second.session.id))?.status).toBe('open')
    expect(await readSessionEventKinds(first.session.id)).toContain('session_canceled')
    const stale = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken: first.token })
    expect(stale.status, 'a superseded session is still readable by its token').toBe(200)
    expect((stale.body as { session: { status: string } }).session.status).toBe('canceled')
  })

  test('a cart token of another tenant answers the unknown-cart 404', async ({ request }) => {
    tenantB = await createSecondTenantCartActor(request, superadminToken, uniqueStamp())
    storeB = await createCartStorefrontFixture(request, tenantB.token, {})
    const foreignCart = await createCart(storeB.hostname)

    const unknown = await sessionRequest(store!.hostname, SESSIONS_PATH, { cartToken: 'unknown-cart-token', body: { source: 'cart' } })
    const crossTenant = await sessionRequest(store!.hostname, SESSIONS_PATH, { cartToken: foreignCart.token, body: { source: 'cart' } })

    expect(crossTenant.status, crossTenant.text).toBe(404)
    expect(crossTenant.text).toBe(unknown.text)
  })
})
