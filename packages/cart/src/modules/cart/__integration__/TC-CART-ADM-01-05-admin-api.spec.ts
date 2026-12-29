import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartMergeLog,
  deleteCartRowIfExists,
  forceCartLocked,
  insertCartMergeLogReference,
  readCartRow,
  uniqueStamp,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from './helpers'

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'sales', 'customers'],
}

/**
 * TC-CART-ADM-01…05 (cart spec §10.2, slice CA4a): the admin list, detail and forced re-price
 * over real HTTP. Fixtures run in a fresh tenant so the list is deterministic. No API creates a
 * proposal cart before slices CA8/CA9b, so ADM-02's proposal row is a DB fixture (a storefront
 * cart switched to `kind = 'proposal'`). ADM-04's merge-log entry is a DB fixture too: a login
 * merge needs a customer account session this suite does not otherwise build.
 */

const CARTS_PATH = '/api/cart/carts'

type Json = Record<string, unknown>

async function call(request: APIRequestContext, method: string, path: string, token: string, headers?: Record<string, string>, data?: unknown) {
  const response = await apiRequest(request, method, path, { token, headers, data })
  return { status: response.status(), body: (await readJsonSafe<Json>(response)) ?? {}, text: await response.text() }
}

async function setCartColumns(cartId: string, columns: { totals?: Json; status?: string; lastActivityAt?: string; email?: string; note?: string; kind?: string; proposedToCartId?: string }) {
  await withClient(async (client) => {
    if (columns.totals) await client.query(`update carts set totals = $2::jsonb where id = $1`, [cartId, JSON.stringify(columns.totals)])
    if (columns.status) await client.query(`update carts set status = $2, resolved_at = now() where id = $1`, [cartId, columns.status])
    if (columns.lastActivityAt) await client.query(`update carts set last_activity_at = $2 where id = $1`, [cartId, columns.lastActivityAt])
    if (columns.email || columns.note) await client.query(`update carts set email = $2, note = $3 where id = $1`, [cartId, columns.email ?? null, columns.note ?? null])
    if (columns.kind) await client.query(`update carts set kind = $2, proposed_to_cart_id = $3 where id = $1`, [cartId, columns.kind, columns.proposedToCartId ?? null])
  })
}

async function createScopedActor(
  request: APIRequestContext,
  superadminToken: string,
  input: { tenantId: string; organizationId: string; features: string[]; stamp: string; label: string },
) {
  const roleId = await createRoleFixture(request, superadminToken, { name: `QA Cart ${input.label} ${input.stamp}`, tenantId: input.tenantId })
  await setRoleAclFeatures(request, superadminToken, { roleId, features: input.features, organizations: [input.organizationId] })
  const email = `qa-cart-${input.label.toLowerCase()}-${input.stamp}@test.invalid`
  const password = 'QaValid1!Pass'
  const userId = await createUserFixture(request, superadminToken, { email, password, organizationId: input.organizationId, roles: [roleId] })
  const token = await getAuthToken(request, email, password)
  return { roleId, userId, token }
}

test('TC-CART-ADM-01…05: admin cart list, detail and forced re-price', async ({ request }) => {
  test.setTimeout(240_000)
  const superadminToken = await getAuthToken(request, 'superadmin')
  const stamp = uniqueStamp()
  let actor: SecondTenantCartActor | null = null
  let store: CartStorefrontFixture | null = null
  let otherStore: CartStorefrontFixture | null = null
  let otherOrganizationId: string | null = null
  let otherToken: string | null = null
  const scopedActors: Array<{ roleId: string; userId: string }> = []
  const cartIds: string[] = []
  const mergeLogIds: string[] = []

  try {
    actor = await createSecondTenantCartActor(request, superadminToken, stamp)
    store = await createCartStorefrontFixture(request, actor.token)
    const large = await createStorefrontCart(store.hostname)
    const small = await createStorefrontCart(store.hostname)
    const proposal = await createStorefrontCart(store.hostname)
    cartIds.push(proposal.cartId, large.cartId, small.cartId)
    await setCartColumns(large.cartId, { totals: { grandTotalGrossAmountExact: '1234567890123.4567', grandTotalGrossAmount: '1234567890123.46' } })
    await setCartColumns(small.cartId, { totals: { grandTotalGrossAmountExact: '9.99', grandTotalGrossAmount: '9.99' }, email: 'buyer@test.invalid', note: 'leave at the door' })
    await setCartColumns(proposal.cartId, { kind: 'proposal', proposedToCartId: small.cartId })

    await test.step('TC-CART-ADM-01: default baskets, filters, both sorts, the page cap, no token', async () => {
      const list = await call(request, 'GET', `${CARTS_PATH}?pageSize=100`, actor!.token)
      expect(list.status, list.text).toBe(200)
      const items = list.body.items as Json[]
      expect(items.map((row) => row.id).sort()).toEqual([large.cartId, small.cartId].sort())
      for (const row of items) {
        expect(row.kind).toBe('basket')
        expect(row).not.toHaveProperty('token')
        expect(row).not.toHaveProperty('tokenHash')
        expect(row).not.toHaveProperty('token_hash')
        expect(row.lineCount).toBe(0)
      }

      const byStore = await call(request, 'GET', `${CARTS_PATH}?storeId=${store!.storeId}&status=active&channel=storefront`, actor!.token)
      expect((byStore.body.items as Json[]).length).toBe(2)
      const byIds = await call(request, 'GET', `${CARTS_PATH}?ids=${small.cartId}`, actor!.token)
      expect((byIds.body.items as Json[]).map((row) => row.id)).toEqual([small.cartId])
      const byApproval = await call(request, 'GET', `${CARTS_PATH}?requiresApproval=true`, actor!.token)
      expect(byApproval.body.items).toEqual([])
      const byActivity = await call(request, 'GET', `${CARTS_PATH}?lastActivityFrom=${encodeURIComponent('2000-01-01T00:00:00.000Z')}`, actor!.token)
      expect((byActivity.body.items as Json[]).length).toBe(2)

      const byTotal = await call(request, 'GET', `${CARTS_PATH}?sortField=grandTotalGrossAmount&sortDir=desc`, actor!.token)
      expect((byTotal.body.items as Json[]).map((row) => row.id)).toEqual([large.cartId, small.cartId])
      expect((byTotal.body.items as Json[])[0].grandTotalGrossAmount).toBe('1234567890123.4567')
      const byActivitySort = await call(request, 'GET', `${CARTS_PATH}?sortField=lastActivityAt&sortDir=asc`, actor!.token)
      expect(byActivitySort.status).toBe(200)

      expect((await call(request, 'GET', `${CARTS_PATH}?pageSize=101`, actor!.token)).status).toBe(400)
      expect((await call(request, 'GET', `${CARTS_PATH}?proposedToCartId=${small.cartId}`, actor!.token)).status).toBe(400)
    })

    await test.step('TC-CART-ADM-02: proposals need cart.proposals.view', async () => {
      const proposals = await call(request, 'GET', `${CARTS_PATH}?kind=proposal&proposedToCartId=${small.cartId}`, actor!.token)
      expect(proposals.status, proposals.text).toBe(200)
      expect((proposals.body.items as Json[]).map((row) => row.id)).toEqual([proposal.cartId])
      const detail = await call(request, 'GET', `${CARTS_PATH}/${proposal.cartId}`, actor!.token)
      expect(detail.status, detail.text).toBe(200)
      expect((detail.body.cart as Json).proposedToCartId).toBe(small.cartId)

      const viewer = await createScopedActor(request, superadminToken, {
        tenantId: actor!.tenantId,
        organizationId: actor!.organizationId,
        features: ['cart.carts.view', 'cart.carts.manage'],
        stamp,
        label: 'Viewer',
      })
      scopedActors.push(viewer)
      expect((await call(request, 'GET', `${CARTS_PATH}?kind=proposal`, viewer.token)).status).toBe(403)
      expect((await call(request, 'GET', `${CARTS_PATH}/${proposal.cartId}`, viewer.token)).status).toBe(403)
      expect((await call(request, 'GET', CARTS_PATH, viewer.token)).status).toBe(200)
    })

    await test.step('TC-CART-ADM-03: another organization is invisible', async () => {
      otherOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `QA Cart Org C ${stamp}`, tenantId: actor!.tenantId })
      const otherActor = await createScopedActor(request, superadminToken, {
        tenantId: actor!.tenantId,
        organizationId: otherOrganizationId,
        features: ['*'],
        stamp,
        label: 'Other',
      })
      scopedActors.push(otherActor)
      otherToken = otherActor.token
      otherStore = await createCartStorefrontFixture(request, otherActor.token)
      const otherCart = await createStorefrontCart(otherStore.hostname)
      cartIds.push(otherCart.cartId)

      const list = await call(request, 'GET', `${CARTS_PATH}?pageSize=100`, actor!.token)
      expect((list.body.items as Json[]).map((row) => row.id)).not.toContain(otherCart.cartId)
      expect((await call(request, 'GET', `${CARTS_PATH}/${otherCart.cartId}`, actor!.token)).status).toBe(404)
      const reprice = await call(request, 'POST', `${CARTS_PATH}/${otherCart.cartId}/reprice`, actor!.token, { [OPTIMISTIC_LOCK_HEADER_NAME]: new Date().toISOString() }, {})
      expect(reprice.status).toBe(404)
    })

    await test.step('TC-CART-ADM-04: detail with decrypted email and note, merge log and approval null', async () => {
      mergeLogIds.push(await insertCartMergeLogReference({
        tenantId: actor!.tenantId,
        organizationId: actor!.organizationId,
        sourceCartId: large.cartId,
        targetCartId: small.cartId,
      }))
      const detail = await call(request, 'GET', `${CARTS_PATH}/${small.cartId}`, actor!.token)
      expect(detail.status, detail.text).toBe(200)
      const cart = detail.body.cart as Json
      expect(cart).toMatchObject({ kind: 'basket', channel: 'storefront', storeId: store!.storeId, email: 'buyer@test.invalid', note: 'leave at the door' })
      expect(cart).not.toHaveProperty('token')
      expect(Array.isArray(cart.lines)).toBe(true)
      expect(detail.body.approval).toBeNull()
      expect(detail.body.mergeLogEntries).toEqual([expect.objectContaining({ id: mergeLogIds[0], strategy: 'sum', mergedByActorType: 'system' })])
    })

    await test.step('TC-CART-ADM-05: re-price needs the version header and keeps an abandoned basket abandoned', async () => {
      const path = `${CARTS_PATH}/${large.cartId}/reprice`
      expect((await call(request, 'POST', path, actor!.token, undefined, {})).status).toBe(400)

      const stale = await call(request, 'POST', path, actor!.token, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' }, {})
      expect(stale.status, stale.text).toBe(409)
      expect(stale.body.cart).toBeDefined()

      const before = await readCartRow(large.cartId)
      const current = await call(request, 'POST', path, actor!.token, { [OPTIMISTIC_LOCK_HEADER_NAME]: new Date(before!.updatedAt).toISOString() }, {})
      expect(current.status, current.text).toBe(200)
      expect(current.body.versionBumpReason).toBe('repricing')

      const lastActivityAt = '2026-01-01T00:00:00.000Z'
      await setCartColumns(small.cartId, { status: 'abandoned', lastActivityAt })
      const abandoned = await readCartRow(small.cartId)
      const repriced = await call(request, 'POST', `${CARTS_PATH}/${small.cartId}/reprice`, actor!.token, { [OPTIMISTIC_LOCK_HEADER_NAME]: new Date(abandoned!.updatedAt).toISOString() }, {})
      expect(repriced.status, repriced.text).toBe(200)
      const after = await readCartRow(small.cartId)
      expect(after!.status).toBe('abandoned')
      expect(new Date(after!.lastActivityAt!).toISOString()).toBe(lastActivityAt)

      await forceCartLocked(large.cartId, new Date(Date.now() + 600_000).toISOString())
      const locked = await readCartRow(large.cartId)
      expect((await call(request, 'POST', path, actor!.token, { [OPTIMISTIC_LOCK_HEADER_NAME]: new Date(locked!.updatedAt).toISOString() }, {})).status).toBe(423)

      const proposalReprice = await call(request, 'POST', `${CARTS_PATH}/${proposal.cartId}/reprice`, actor!.token, { [OPTIMISTIC_LOCK_HEADER_NAME]: new Date().toISOString() }, {})
      expect(proposalReprice.status).toBe(404)
    })
  } finally {
    for (const id of mergeLogIds) await deleteCartMergeLog(id)
    for (const id of cartIds) await deleteCartRowIfExists(id)
    await cleanupCartStorefrontFixture(request, otherToken, otherStore)
    await cleanupCartStorefrontFixture(request, actor?.token ?? null, store)
    for (const scoped of scopedActors) {
      await deleteUserIfExists(request, superadminToken, scoped.userId)
      await deleteRoleIfExists(request, superadminToken, scoped.roleId)
    }
    await deleteOrganizationIfExists(request, superadminToken, otherOrganizationId)
    await cleanupSecondTenantCartActor(request, superadminToken, actor)
  }
})
