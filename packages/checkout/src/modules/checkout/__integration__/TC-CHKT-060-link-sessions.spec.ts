import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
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
  PRICES_PATH,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartProductFixture,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  deleteCartRowIfExists,
  readCartRow,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers'
import { deleteCheckoutEntityIfExists, readLink, verifyPayLinkPassword } from './helpers/fixtures'
import {
  SESSIONS_PATH,
  deleteSessionsForCarts,
  expectNoForbiddenKeys,
  hashSessionToken,
  readSessionRow,
  sessionRequest,
  type CreatedSession,
} from './helpers/sessions'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'cart', 'catalog', 'ecommerce', 'customer_accounts', 'customers', 'sales'],
}

const LINKS_PATH = '/api/checkout/links'
const DELIVERY_OPTIONS_PATH = '/api/checkout/sessions/current/delivery-options'
const OVERRIDE_GROSS = '7.50'
const CHANNEL_GROSS = 12
const CUSTOMER_GROSS = 9.6
const PRICE_TAX_RATE = 20

type Buyer = { user: CustomerUserFixture; session: PortalSession }

type CartLineRow = { productId: string; quantity: string; unitPriceGross: string | null; metadata: Record<string, unknown> | null }

type TemplateLineInput = {
  productId: string
  name: string
  quantity: number
  currencyCode: string
  unitPriceOverride?: { amount: string; currencyCode: string } | null
}

function baseHost(): string {
  return new URL(process.env.BASE_URL?.trim() || 'http://localhost:3000').host
}

async function readCartLines(cartId: string): Promise<CartLineRow[]> {
  return withClient(async (client) => {
    const result = await client.query<CartLineRow>(
      `select product_id as "productId", quantity, unit_price_gross as "unitPriceGross", metadata
         from cart_lines where cart_id = $1 and deleted_at is null order by line_number`,
      [cartId],
    )
    return (result as unknown as { rows: CartLineRow[] }).rows
  })
}

async function readLinkCartIds(linkId: string): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ cartId: string }>(
      `select distinct cart_id as "cartId" from cart_lines where metadata->>'checkoutLinkId' = $1
        union select cart_id as "cartId" from checkout_sessions where link_id = $2`,
      [linkId, linkId],
    )
    return (result as unknown as { rows: Array<{ cartId: string }> }).rows.map((row) => row.cartId)
  })
}

async function deleteLinkCartTemplateRows(linkIds: string[]): Promise<void> {
  if (linkIds.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from checkout_link_cart_templates where link_id = any($1::uuid[])', [linkIds]).catch(() => undefined)
  })
}

async function createCustomerPrice(
  request: APIRequestContext,
  token: string,
  product: CartProductFixture,
  input: { salesChannelId: string; customerId: string },
): Promise<void> {
  const response = await apiRequest(request, 'POST', PRICES_PATH, {
    token,
    data: {
      productId: product.productId,
      channelId: input.salesChannelId,
      priceKindId: product.priceKindId,
      customerId: input.customerId,
      currencyCode: 'EUR',
      unitPriceGross: CUSTOMER_GROSS,
      taxRate: PRICE_TAX_RATE,
    },
  })
  expect(response.status(), `customer price create should be 201 (${await response.text()})`).toBe(201)
}

/**
 * TC-CHKT-060: `POST /api/checkout/sessions` `{ source: 'link', slug }` (§4.3, §9.0, §9.2,
 * D-CH3-4). A simple checkout link seeds a `pay_link` cart from its template lines and opens a
 * session; a reload with the session token resumes it; no pay-link slot is held before submit;
 * the link password, currencies, delivery flat rate and another tenant's store host are honoured.
 */
test.describe('TC-CHKT-060: checkout sessions from simple checkout links', () => {
  test.describe.configure({ mode: 'serial' })

  let adminToken = ''
  let superadminToken = ''
  let store: CartStorefrontFixture | null = null
  let overrideProduct: CartProductFixture | null = null
  let catalogProduct: CartProductFixture | null = null
  let buyerCompanyId: string | null = null
  let buyer: Buyer | null = null
  let tenantB: SecondTenantCartActor | null = null
  let storeB: CartStorefrontFixture | null = null
  const linkIds: string[] = []

  test.beforeAll(async ({ request }) => {
    test.setTimeout(90_000)
    adminToken = await getAuthToken(request, 'admin')
    superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    store = await createCartStorefrontFixture(request, adminToken, {})
    const stamp = uniqueStamp()
    overrideProduct = await createCartProductFixture(request, adminToken, { stamp, label: 'link-override', salesChannelId: store.salesChannelId })
    catalogProduct = await createCartProductFixture(request, adminToken, {
      stamp,
      label: 'link-catalog',
      salesChannelId: store.salesChannelId,
      grossPrice: { unitPriceGross: CHANNEL_GROSS, taxRate: PRICE_TAX_RATE },
    })
    buyerCompanyId = await createCustomerCompanyFixture(request, adminToken, `QA Link Session Company ${stamp}`)
    await createCustomerPrice(request, adminToken, catalogProduct, { salesChannelId: store.salesChannelId, customerId: buyerCompanyId })
    const buyerUser = await createCustomerUserFixture(request, adminToken, {
      displayName: `QA Link Session Buyer ${stamp}`,
      customerEntityId: buyerCompanyId,
    })
    buyer = { user: buyerUser, session: await portalLogin(request, { email: buyerUser.email, password: buyerUser.password, tenantId }) }
  })

  test.afterAll(async ({ request }) => {
    try {
      const cartIds = (await Promise.all(linkIds.map((linkId) => readLinkCartIds(linkId)))).flat()
      await deleteSessionsForCarts(cartIds)
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId)
      await deleteLinkCartTemplateRows(linkIds)
      for (const linkId of linkIds) await deleteCheckoutEntityIfExists(request, adminToken, 'links', linkId)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, buyer?.user.id ?? null)
      await deleteCustomerCompanyFixture(request, adminToken, buyerCompanyId)
      await cleanupCartProductFixture(request, adminToken, catalogProduct)
      await cleanupCartProductFixture(request, adminToken, overrideProduct)
      await cleanupCartStorefrontFixture(request, tenantB?.token ?? null, storeB)
      if (superadminToken) await cleanupSecondTenantCartActor(request, superadminToken, tenantB)
      await cleanupCartStorefrontFixture(request, adminToken, store)
    }
  })

  function templateLines(currencyCode = 'EUR'): TemplateLineInput[] {
    return [
      {
        productId: overrideProduct!.productId,
        name: 'QA override line',
        quantity: 2,
        currencyCode,
        unitPriceOverride: { amount: OVERRIDE_GROSS, currencyCode },
      },
      { productId: catalogProduct!.productId, name: 'QA catalog line', quantity: 1, currencyCode },
    ]
  }

  async function createSimpleCheckoutLink(
    request: APIRequestContext,
    overrides: Record<string, unknown> = {},
  ): Promise<{ id: string; slug: string }> {
    const label = uniqueStamp()
    const response = await apiRequest(request, 'POST', LINKS_PATH, {
      token: adminToken,
      data: {
        name: `QA Link Session ${label}`,
        title: `QA Link Session ${label}`,
        checkoutType: 'simple_checkout',
        gatewayProviderKey: 'mock',
        status: 'active',
        salesChannelId: store!.salesChannelId,
        cartTemplateLines: templateLines(),
        ...overrides,
      },
    })
    const body = await readJsonSafe<{ id?: string; slug?: string }>(response)
    expect(response.status(), `simple checkout link create should be 201 (${JSON.stringify(body)})`).toBe(201)
    expect(typeof body?.id).toBe('string')
    expect(typeof body?.slug).toBe('string')
    linkIds.push(body!.id!)
    return { id: body!.id!, slug: body!.slug! }
  }

  async function openLinkSession(
    slug: string,
    options: { sessionToken?: string | null; headers?: Record<string, string>; hostname?: string } = {},
  ) {
    return sessionRequest(options.hostname ?? baseHost(), SESSIONS_PATH, {
      body: { source: 'link', slug },
      sessionToken: options.sessionToken ?? null,
      headers: options.headers,
    })
  }

  test('a link seeds a pay_link cart with its template lines and opens a session with the token once', async ({ request }) => {
    const link = await createSimpleCheckoutLink(request)

    const response = await openLinkSession(link.slug)

    expect(response.status, response.text).toBe(201)
    const created = response.body as CreatedSession
    expect(typeof created.token).toBe('string')
    expect(created.session).toEqual(expect.objectContaining({ status: 'open', linkId: link.id, currencyCode: 'EUR', customerUserId: null }))
    expectNoForbiddenKeys(created.session)
    const row = await readSessionRow(created.session.id)
    expect(row?.link_id).toBe(link.id)
    expect(row?.token_hash).toBe(hashSessionToken(created.token))
    expect(JSON.stringify(row)).not.toContain(created.token)

    const cartId = String(row?.cart_id)
    const cart = await readCartRow(cartId)
    expect(cart?.channel).toBe('pay_link')
    const lines = await readCartLines(cartId)
    expect(lines.map((line) => line.productId)).toEqual([overrideProduct!.productId, catalogProduct!.productId])
    expect(Number(lines[0]!.quantity)).toBe(2)
    expect(Number(lines[0]!.unitPriceGross)).toBe(Number(OVERRIDE_GROSS))
    expect(lines[0]!.metadata).toEqual(expect.objectContaining({ source: 'checkout_link_cart_template', checkoutLinkId: link.id }))
    expect(Number(lines[1]!.unitPriceGross), 'a guest pays the channel price').toBe(CHANNEL_GROSS)
  })

  test('a line without an override prices at a logged-in buyer\'s own rate', async ({ request }) => {
    const link = await createSimpleCheckoutLink(request)

    const response = await openLinkSession(link.slug, { headers: portalCookieHeaders(buyer!.session) })

    expect(response.status, response.text).toBe(201)
    const created = response.body as CreatedSession
    expect(created.session.customerUserId).toBe(buyer!.user.id)
    const row = await readSessionRow(created.session.id)
    const lines = await readCartLines(String(row?.cart_id))
    expect(Number(lines[0]!.unitPriceGross), 'the override wins for every buyer').toBe(Number(OVERRIDE_GROSS))
    expect(Number(lines[1]!.unitPriceGross), 'the buyer pays the customer price').toBe(CUSTOMER_GROSS)
  })

  test('the request body cannot add lines', async ({ request }) => {
    const link = await createSimpleCheckoutLink(request)

    const response = await sessionRequest(baseHost(), SESSIONS_PATH, {
      body: { source: 'link', slug: link.slug, lines: [{ productId: catalogProduct!.productId, quantity: 5 }] },
    })

    expect(response.status, response.text).toBe(400)
    expect((response.body as { error?: string }).error).toBe('invalid_request')
    expect(await readLinkCartIds(link.id)).toEqual([])
  })

  test('a reload with the session token returns the same session and creates no second cart', async ({ request }) => {
    const link = await createSimpleCheckoutLink(request)
    const first = await openLinkSession(link.slug)
    expect(first.status, first.text).toBe(201)
    const created = first.body as CreatedSession

    const reload = await openLinkSession(link.slug, { sessionToken: created.token })

    expect([200, 201], reload.text).toContain(reload.status)
    expect((reload.body as CreatedSession).session.id).toBe(created.session.id)
    expect(await readLinkCartIds(link.id)).toHaveLength(1)
  })

  test('with maxCompletions 1 two tokenless creates succeed and no slot is held', async ({ request }) => {
    const link = await createSimpleCheckoutLink(request, { maxCompletions: 1 })

    const first = await openLinkSession(link.slug)
    const second = await openLinkSession(link.slug)

    expect(first.status, first.text).toBe(201)
    expect(second.status, second.text).toBe(201)
    expect((second.body as CreatedSession).session.id).not.toBe((first.body as CreatedSession).session.id)
    const stored = await readLink(request, adminToken, link.id)
    expect(stored.completionCount).toBe(0)
    expect(stored.activeReservationCount).toBe(0)
  })

  test('a template with two currencies is refused by the link API', async ({ request }) => {
    const link = await createSimpleCheckoutLink(request)
    const [first, second] = templateLines()

    const response = await apiRequest(request, 'PUT', `${LINKS_PATH}/${encodeURIComponent(link.id)}`, {
      token: adminToken,
      data: { cartTemplateLines: [first, { ...second, currencyCode: 'USD' }] },
    })

    expect(response.status(), await response.text()).toBe(422)
    const detail = await apiRequest(request, 'GET', `${LINKS_PATH}/${encodeURIComponent(link.id)}`, { token: adminToken })
    const body = await readJsonSafe<{ cartTemplateLines?: Array<{ currencyCode: string }> }>(detail)
    expect(body?.cartTemplateLines?.map((line) => line.currencyCode)).toEqual(['EUR', 'EUR'])
  })

  test('a password link needs the access cookie from verify-password', async ({ request }) => {
    const password = 'Qa-link-s3cret'
    const link = await createSimpleCheckoutLink(request, { password })

    const locked = await openLinkSession(link.slug)
    expect(locked.status, locked.text).toBe(403)
    expect((locked.body as { error?: string }).error).toBe('link_password_required')

    const verified = await verifyPayLinkPassword(request, link.slug, password)
    expect(verified.ok(), await verified.text()).toBeTruthy()
    const setCookie = verified.headers()['set-cookie'] ?? ''
    expect(setCookie).toContain('om_checkout_access=')
    const accessCookie = setCookie.split(';')[0]!

    const unlocked = await openLinkSession(link.slug, { headers: { Cookie: accessCookie } })
    expect(unlocked.status, unlocked.text).toBe(201)
  })

  test('the delivery options of a link session offer the link flat rate with its tax rate and label', async ({ request }) => {
    const label = `QA Courier ${uniqueStamp()}`
    const link = await createSimpleCheckoutLink(request, {
      flatRateShipping: { amount: '5.00', currencyCode: 'EUR' },
      flatRateShippingTaxRate: '23',
      flatRateShippingLabel: label,
    })
    const opened = await openLinkSession(link.slug)
    expect(opened.status, opened.text).toBe(201)

    const response = await sessionRequest(baseHost(), DELIVERY_OPTIONS_PATH, {
      method: 'GET',
      sessionToken: (opened.body as CreatedSession).token,
    })

    expect(response.status, response.text).toBe(200)
    const options = (response.body as { options: Array<Record<string, unknown>> }).options
    const flatRate = options.find((option) => option.source === 'flat_rate')
    expect(flatRate).toEqual(expect.objectContaining({
      deliveryMethodCode: 'flat_rate',
      label,
      cost: { amount: '5', currencyCode: 'EUR' },
      costGross: { amount: '6.15', currencyCode: 'EUR' },
    }))
  })

  test('a link of another tenant behind this tenant\'s store host answers 404', async ({ request }) => {
    const link = await createSimpleCheckoutLink(request)
    tenantB = await createSecondTenantCartActor(request, superadminToken, uniqueStamp())
    storeB = await createCartStorefrontFixture(request, tenantB.token, {})

    const unknown = await openLinkSession(`qa-unknown-${uniqueStamp()}`, { hostname: storeB.hostname })
    const foreign = await openLinkSession(link.slug, { hostname: storeB.hostname })

    expect(unknown.status, unknown.text).toBe(404)
    expect(foreign.status, foreign.text).toBe(404)
    expect(foreign.text).toBe(unknown.text)
    expect(await readLinkCartIds(link.id)).toEqual([])
  })
})
