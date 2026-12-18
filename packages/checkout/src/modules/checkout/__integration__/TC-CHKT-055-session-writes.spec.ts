import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  cleanupCartStorefrontFixture,
  createCartStorefrontFixture,
  createStorefrontCart,
  deleteCartRowIfExists,
  type CartStorefrontFixture,
} from '@open-mercato/cart/modules/cart/__integration__/helpers'
import {
  SESSION_CANCEL_PATH,
  SESSION_CURRENT_PATH,
  SESSION_STEP_PATH,
  createCheckoutSession,
  deleteSessionsForCarts,
  readSessionEventKinds,
  readSessionRow,
  sessionRequest,
  type SessionView,
} from './helpers/sessions'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'cart', 'ecommerce', 'sales'],
}

const OPTIMISTIC_LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

const shippingAddress = {
  name: 'QA Buyer',
  addressLine1: 'Marszałkowska 1',
  city: 'Warszawa',
  postalCode: '00-001',
  country: 'PL',
}

/**
 * TC-CHKT-055: the buyer writes on `/api/checkout/sessions/current` (§5.2, §9.0, §9.3). PATCH
 * stores contact and addresses encrypted at rest; a stale `updatedAt` answers 409; a forward
 * `/step` over an incomplete step answers `422 steps_incomplete`, a backward one always works;
 * `/cancel` ends an open session.
 */
test.describe('TC-CHKT-055: checkout session writes', () => {
  test.describe.configure({ mode: 'serial' })

  let adminToken = ''
  let store: CartStorefrontFixture | null = null
  const cartIds: string[] = []

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin')
    store = await createCartStorefrontFixture(request, adminToken, {})
  })

  test.afterAll(async ({ request }) => {
    try {
      await deleteSessionsForCarts(cartIds)
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId)
    } finally {
      await cleanupCartStorefrontFixture(request, adminToken, store)
    }
  })

  async function guestSession() {
    const cart = await createStorefrontCart(store!.hostname)
    cartIds.push(cart.cartId)
    return createCheckoutSession(store!.hostname, cart.token)
  }

  function sessionOf(body: unknown): SessionView {
    return (body as { session: SessionView }).session
  }

  test('PATCH saves contact and addresses, encrypted at rest', async () => {
    const created = await guestSession()
    const email = `qa-session-${Date.now()}@example.test`

    const patched = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
      method: 'PATCH',
      sessionToken: created.token,
      body: { email, phone: '+48600100200', shippingAddress, billingSameAsShipping: true },
    })

    expect(patched.status, patched.text).toBe(200)
    expect(sessionOf(patched.body)).toEqual(expect.objectContaining({
      email,
      phone: '+48600100200',
      shippingAddress: expect.objectContaining({ city: 'Warszawa', country: 'PL' }),
      billingSameAsShipping: true,
      completedSteps: ['contact', 'addresses'],
    }))
    const row = await readSessionRow(created.session.id)
    expect(row?.email).toBeTruthy()
    expect(String(row?.email)).not.toContain(email)
    expect(String(row?.phone)).not.toContain('600100200')
    expect(JSON.stringify(row?.shipping_address)).not.toContain('Marszałkowska')
    expect(await readSessionEventKinds(created.session.id)).toContain('field_updated')

    const invalid = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
      method: 'PATCH',
      sessionToken: created.token,
      body: { email: 'not-an-email', tokenHash: 'x' },
    })
    expect(invalid.status, invalid.text).toBe(400)
    expect((invalid.body as { error: string }).error).toBe('invalid_request')
  })

  test('a stale updatedAt answers 409 and writes nothing', async () => {
    const created = await guestSession()

    const stale = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
      method: 'PATCH',
      sessionToken: created.token,
      body: { email: 'stale@example.test' },
      headers: { [OPTIMISTIC_LOCK_HEADER]: '2000-01-01T00:00:00.000Z' },
    })
    expect(stale.status, stale.text).toBe(409)
    expect((await readSessionRow(created.session.id))?.email ?? null).toBeNull()

    const fresh = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
      method: 'PATCH',
      sessionToken: created.token,
      body: { email: 'fresh@example.test' },
      headers: { [OPTIMISTIC_LOCK_HEADER]: created.session.updatedAt },
    })
    expect(fresh.status, fresh.text).toBe(200)
  })

  test('/step refuses a forward move over an incomplete step and always allows a backward one', async () => {
    const created = await guestSession()

    const blocked = await sessionRequest(store!.hostname, SESSION_STEP_PATH, {
      sessionToken: created.token,
      body: { to: 'delivery' },
    })
    expect(blocked.status, blocked.text).toBe(422)
    expect(blocked.body).toEqual(expect.objectContaining({
      error: 'steps_incomplete',
      details: { steps: ['contact', 'addresses'] },
    }))
    expect((await readSessionRow(created.session.id))?.step).toBe('contact')

    const patched = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
      method: 'PATCH',
      sessionToken: created.token,
      body: { email: 'steps@example.test', shippingAddress, billingSameAsShipping: true },
    })
    expect(patched.status, patched.text).toBe(200)

    const forward = await sessionRequest(store!.hostname, SESSION_STEP_PATH, { sessionToken: created.token, body: { to: 'delivery' } })
    expect(forward.status, forward.text).toBe(200)
    expect(sessionOf(forward.body).step).toBe('delivery')

    const pastDelivery = await sessionRequest(store!.hostname, SESSION_STEP_PATH, { sessionToken: created.token, body: { to: 'payment' } })
    expect(pastDelivery.status, pastDelivery.text).toBe(422)
    expect(pastDelivery.body).toEqual(expect.objectContaining({ details: { steps: ['delivery'] } }))

    const backward = await sessionRequest(store!.hostname, SESSION_STEP_PATH, { sessionToken: created.token, body: { to: 'contact' } })
    expect(backward.status, backward.text).toBe(200)
    expect(sessionOf(backward.body).step).toBe('contact')
    expect((await readSessionEventKinds(created.session.id)).filter((kind) => kind === 'step_entered')).toHaveLength(2)
  })

  test('/cancel ends an open session; later writes answer 409 session_not_open', async () => {
    const created = await guestSession()

    const canceled = await sessionRequest(store!.hostname, SESSION_CANCEL_PATH, { sessionToken: created.token, body: {} })
    expect(canceled.status, canceled.text).toBe(200)
    expect(sessionOf(canceled.body).status).toBe('canceled')
    expect((await readSessionRow(created.session.id))?.status).toBe('canceled')
    expect(await readSessionEventKinds(created.session.id)).toContain('session_canceled')

    const afterCancel = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
      method: 'PATCH',
      sessionToken: created.token,
      body: { email: 'late@example.test' },
    })
    expect(afterCancel.status, afterCancel.text).toBe(409)
    expect((afterCancel.body as { error: string }).error).toBe('session_not_open')
  })
})
