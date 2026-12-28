import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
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
  sessionRequest,
} from './helpers/sessions'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'cart', 'ecommerce', 'sales'],
}

type StaffSession = Record<string, unknown> & { id: string; email: string | null }
type ListBody = { items: StaffSession[]; total: number; canViewPii: boolean }
type DetailBody = { session: StaffSession; events: Array<{ kind: string; actor: string }>; canViewPii: boolean }

/**
 * TC-CHKT-056: the staff session routes (§9.0 "Admin", §9.1). `GET /sessions` and
 * `GET /sessions/:id` need `checkout.sessions.view`; contact and addresses are shown only with
 * `checkout.viewPii`; a session of another tenant answers 404.
 */
test.describe('TC-CHKT-056: checkout session admin routes', () => {
  test.describe.configure({ mode: 'serial' })

  let adminToken = ''
  let superadminToken = ''
  let store: CartStorefrontFixture | null = null
  let tenantB: SecondTenantCartActor | null = null
  let storeB: CartStorefrontFixture | null = null
  const roleIds: string[] = []
  const userIds: string[] = []
  const cartIds: string[] = []
  let sessionId = ''
  let foreignSessionId = ''
  const email = `qa-session-admin-${randomUUID().slice(0, 8)}@example.test`

  async function staffToken(request: Parameters<typeof getAuthToken>[0], features: string[]): Promise<string> {
    const suffix = randomUUID().slice(0, 8)
    const roleId = await createRoleFixture(request, superadminToken, { name: `checkout-sessions-${suffix}` })
    roleIds.push(roleId)
    await setRoleAclFeatures(request, superadminToken, { roleId, features })
    const userEmail = `checkout-sessions-${suffix}@example.test`
    const password = `Test-${randomUUID()}!`
    const userId = await createUserFixture(request, superadminToken, {
      email: userEmail,
      password,
      organizationId: getTokenContext(adminToken).organizationId,
      roles: [roleId],
    })
    userIds.push(userId)
    return getAuthToken(request, userEmail, password)
  }

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin')
    superadminToken = await getAuthToken(request, 'superadmin')
    store = await createCartStorefrontFixture(request, adminToken, {})
    const cart = await createStorefrontCart(store.hostname)
    cartIds.push(cart.cartId)
    const created = await createCheckoutSession(store.hostname, cart.token)
    sessionId = created.session.id
    const patched = await sessionRequest(store.hostname, SESSION_CURRENT_PATH, {
      method: 'PATCH',
      sessionToken: created.token,
      body: { email },
    })
    expect(patched.status, patched.text).toBe(200)

    tenantB = await createSecondTenantCartActor(request, superadminToken, uniqueStamp())
    storeB = await createCartStorefrontFixture(request, tenantB.token, {})
    const foreignCart = await createStorefrontCart(storeB.hostname)
    cartIds.push(foreignCart.cartId)
    foreignSessionId = (await createCheckoutSession(storeB.hostname, foreignCart.token)).session.id
  })

  test.afterAll(async ({ request }) => {
    try {
      await deleteSessionsForCarts(cartIds)
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId)
    } finally {
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId)
      await cleanupCartStorefrontFixture(request, tenantB?.token ?? null, storeB)
      if (superadminToken) await cleanupSecondTenantCartActor(request, superadminToken, tenantB)
      await cleanupCartStorefrontFixture(request, adminToken, store)
    }
  })

  test('both staff routes require checkout.sessions.view', async ({ request }) => {
    const token = await staffToken(request, ['checkout.view'])
    const list = await apiRequest(request, 'GET', SESSIONS_PATH, { token })
    expect(list.status(), await list.text()).toBe(403)
    const detail = await apiRequest(request, 'GET', `${SESSIONS_PATH}/${sessionId}`, { token })
    expect(detail.status(), await detail.text()).toBe(403)
  })

  test('contact data is hidden without checkout.viewPii', async ({ request }) => {
    const token = await staffToken(request, ['checkout.view', 'checkout.sessions.view'])

    const list = await apiRequest(request, 'GET', `${SESSIONS_PATH}?pageSize=100&status=open`, { token })
    expect(list.status(), await list.text()).toBe(200)
    const listBody = (await readJsonSafe<ListBody>(list))!
    expect(listBody.canViewPii).toBe(false)
    const listed = listBody.items.find((item) => item.id === sessionId)
    expect(listed, 'the session is listed').toBeDefined()
    expect(listed!.email).toBeNull()
    expectNoForbiddenKeys(listBody)

    const detail = await apiRequest(request, 'GET', `${SESSIONS_PATH}/${sessionId}`, { token })
    expect(detail.status(), await detail.text()).toBe(200)
    const detailBody = (await readJsonSafe<DetailBody>(detail))!
    expect(detailBody.session.email).toBeNull()
    expect(JSON.stringify(detailBody)).not.toContain(email)
    expect(detailBody.events.map((event) => event.kind)).toEqual(expect.arrayContaining(['session_created', 'field_updated']))
    expect(detailBody).not.toHaveProperty('transactions')
  })

  test('contact data is shown with checkout.viewPii', async ({ request }) => {
    const detail = await apiRequest(request, 'GET', `${SESSIONS_PATH}/${sessionId}`, { token: adminToken })
    expect(detail.status(), await detail.text()).toBe(200)
    const detailBody = (await readJsonSafe<DetailBody>(detail))!
    expect(detailBody.canViewPii).toBe(true)
    expect(detailBody.session.email).toBe(email)
    expectNoForbiddenKeys(detailBody)
  })

  test('a session of another tenant answers 404 and is never listed', async ({ request }) => {
    const detail = await apiRequest(request, 'GET', `${SESSIONS_PATH}/${foreignSessionId}`, { token: adminToken })
    expect(detail.status(), await detail.text()).toBe(404)
    const unknown = await apiRequest(request, 'GET', `${SESSIONS_PATH}/${randomUUID()}`, { token: adminToken })
    expect(await detail.text()).toBe(await unknown.text())

    const list = await apiRequest(request, 'GET', `${SESSIONS_PATH}?pageSize=100`, { token: adminToken })
    const listBody = (await readJsonSafe<ListBody>(list))!
    expect(listBody.items.some((item) => item.id === foreignSessionId)).toBe(false)
  })
})
