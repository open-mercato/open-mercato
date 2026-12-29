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
import { ALL_ORGANIZATIONS_COOKIE_VALUE, SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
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
} from './helpers'

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'sales', 'customers'],
}

const CARTS_PATH = '/api/cart/carts'

type Json = Record<string, unknown>

async function callWithOrgCookie(
  request: APIRequestContext,
  path: string,
  token: string,
  selectedOrgCookie: string,
) {
  const response = await apiRequest(request, 'GET', path, {
    token,
    headers: { Cookie: `${SELECTED_ORGANIZATION_COOKIE}=${selectedOrgCookie}` },
  })
  return {
    status: response.status(),
    body: (await readJsonSafe<Json>(response)) ?? {},
    text: await response.text(),
  }
}

async function markProposal(cartId: string, proposedToCartId: string) {
  await withClient(async (client) => {
    await client.query(`update carts set kind = 'proposal', proposed_to_cart_id = $2 where id = $1`, [
      cartId,
      proposedToCartId,
    ])
  })
}

async function createOrgFixtureStore(
  request: APIRequestContext,
  superadminToken: string,
  input: { tenantId: string; organizationId: string; stamp: string; label: string },
) {
  const roleId = await createRoleFixture(request, superadminToken, {
    name: `QA Cart Seed ${input.label} ${input.stamp}`,
    tenantId: input.tenantId,
  })
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: ['*'],
    organizations: [input.organizationId],
  })
  const email = `qa-cart-seed-${input.label.toLowerCase()}-${input.stamp}@test.invalid`
  const password = 'QaValid1!Pass'
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.organizationId,
    roles: [roleId],
  })
  const token = await getAuthToken(request, email, password)
  const store = await createCartStorefrontFixture(request, token)
  return { roleId, userId, token, store }
}

test('TC-CART-ADM-09: per-organization cart.proposals.view isolation under All-organizations and selected-org scopes', async ({ request }) => {
  test.setTimeout(240_000)
  const superadminToken = await getAuthToken(request, 'superadmin')
  const stamp = uniqueStamp()
  let actor: SecondTenantCartActor | null = null
  let orgB: string | null = null
  let orgC: string | null = null
  let storeA: CartStorefrontFixture | null = null
  let storeB: CartStorefrontFixture | null = null
  let storeC: CartStorefrontFixture | null = null
  let tokenB: string | null = null
  let tokenC: string | null = null
  const roleIds: string[] = []
  const userIds: string[] = []
  const cartIds: string[] = []

  try {
    actor = await createSecondTenantCartActor(request, superadminToken, stamp)
    const orgA = actor.organizationId
    const tenantId = actor.tenantId

    const orgBId = await createOrganizationFixture(request, superadminToken, { name: `QA Cart Prop Org B ${stamp}`, tenantId })
    const orgCId = await createOrganizationFixture(request, superadminToken, { name: `QA Cart Prop Org C ${stamp}`, tenantId })
    orgB = orgBId
    orgC = orgCId

    storeA = await createCartStorefrontFixture(request, actor.token)
    const seedB = await createOrgFixtureStore(request, superadminToken, { tenantId, organizationId: orgBId, stamp, label: 'OrgB' })
    roleIds.push(seedB.roleId)
    userIds.push(seedB.userId)
    tokenB = seedB.token
    storeB = seedB.store

    const seedC = await createOrgFixtureStore(request, superadminToken, { tenantId, organizationId: orgCId, stamp, label: 'OrgC' })
    roleIds.push(seedC.roleId)
    userIds.push(seedC.userId)
    tokenC = seedC.token
    storeC = seedC.store

    const basketA = await createStorefrontCart(storeA.hostname)
    const proposalA = await createStorefrontCart(storeA.hostname)
    const basketB = await createStorefrontCart(storeB.hostname)
    const proposalB = await createStorefrontCart(storeB.hostname)
    const basketC = await createStorefrontCart(storeC.hostname)
    const proposalC = await createStorefrontCart(storeC.hostname)
    cartIds.push(proposalA.cartId, basketA.cartId, proposalB.cartId, basketB.cartId, proposalC.cartId, basketC.cartId)

    await markProposal(proposalA.cartId, basketA.cartId)
    await markProposal(proposalB.cartId, basketB.cartId)
    await markProposal(proposalC.cartId, basketC.cartId)

    const cartsViewAllRole = await createRoleFixture(request, superadminToken, { name: `QA Carts View All ${stamp}`, tenantId })
    const cartsViewABRole = await createRoleFixture(request, superadminToken, { name: `QA Carts View AB ${stamp}`, tenantId })
    const cartsViewBCRole = await createRoleFixture(request, superadminToken, { name: `QA Carts View BC ${stamp}`, tenantId })
    const proposalsViewARole = await createRoleFixture(request, superadminToken, { name: `QA Proposals View A ${stamp}`, tenantId })
    const proposalsViewBRole = await createRoleFixture(request, superadminToken, { name: `QA Proposals View B ${stamp}`, tenantId })
    const proposalsViewCRole = await createRoleFixture(request, superadminToken, { name: `QA Proposals View C ${stamp}`, tenantId })
    const proposalsViewAllRole = await createRoleFixture(request, superadminToken, { name: `QA Proposals View All ${stamp}`, tenantId })
    roleIds.push(
      cartsViewAllRole,
      cartsViewABRole,
      cartsViewBCRole,
      proposalsViewARole,
      proposalsViewBRole,
      proposalsViewCRole,
      proposalsViewAllRole,
    )

    await setRoleAclFeatures(request, superadminToken, {
      roleId: cartsViewAllRole,
      features: ['cart.carts.view'],
      organizations: null,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: cartsViewABRole,
      features: ['cart.carts.view'],
      organizations: [orgA, orgBId],
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: cartsViewBCRole,
      features: ['cart.carts.view'],
      organizations: [orgBId, orgCId],
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: proposalsViewARole,
      features: ['cart.proposals.view'],
      organizations: [orgA],
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: proposalsViewBRole,
      features: ['cart.proposals.view'],
      organizations: [orgBId],
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: proposalsViewCRole,
      features: ['cart.proposals.view'],
      organizations: [orgCId],
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: proposalsViewAllRole,
      features: ['cart.proposals.view'],
      organizations: null,
    })

    const password = 'QaValid1!Pass'
    const emailHomeA = `qa-cart-prop-home-a-${stamp}@test.invalid`
    const userHomeA = await createUserFixture(request, superadminToken, {
      email: emailHomeA,
      password,
      organizationId: orgA,
      roles: [cartsViewAllRole, proposalsViewARole],
    })
    userIds.push(userHomeA)
    const tokenHomeA = await getAuthToken(request, emailHomeA, password)

    const emailNonHomeB = `qa-cart-prop-nonhome-b-${stamp}@test.invalid`
    const userNonHomeB = await createUserFixture(request, superadminToken, {
      email: emailNonHomeB,
      password,
      organizationId: orgA,
      roles: [cartsViewAllRole, proposalsViewBRole],
    })
    userIds.push(userNonHomeB)
    const tokenNonHomeB = await getAuthToken(request, emailNonHomeB, password)

    const emailMultiOrgBC = `qa-cart-prop-multi-bc-${stamp}@test.invalid`
    const userMultiOrgBC = await createUserFixture(request, superadminToken, {
      email: emailMultiOrgBC,
      password,
      organizationId: orgA,
      roles: [cartsViewBCRole, proposalsViewBRole],
    })
    userIds.push(userMultiOrgBC)
    const tokenMultiOrgBC = await getAuthToken(request, emailMultiOrgBC, password)

    const emailDisjointC = `qa-cart-prop-disjoint-c-${stamp}@test.invalid`
    const userDisjointC = await createUserFixture(request, superadminToken, {
      email: emailDisjointC,
      password,
      organizationId: orgA,
      roles: [cartsViewABRole, proposalsViewCRole],
    })
    userIds.push(userDisjointC)
    const tokenDisjointC = await getAuthToken(request, emailDisjointC, password)

    const emailUnrestricted = `qa-cart-prop-all-${stamp}@test.invalid`
    const userUnrestricted = await createUserFixture(request, superadminToken, {
      email: emailUnrestricted,
      password,
      organizationId: orgA,
      roles: [cartsViewAllRole, proposalsViewAllRole],
    })
    userIds.push(userUnrestricted)
    const tokenUnrestricted = await getAuthToken(request, emailUnrestricted, password)

    await test.step('All-organizations proposal list does not leak org B/C proposals when cart.proposals.view is only in home org A', async () => {
      const basketsAll = await callWithOrgCookie(request, `${CARTS_PATH}?pageSize=100`, tokenHomeA, ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(basketsAll.status, basketsAll.text).toBe(200)
      const basketIds = (basketsAll.body.items as Json[]).map((row) => row.id)
      expect(basketIds).toContain(basketA.cartId)
      expect(basketIds).toContain(basketB.cartId)
      expect(basketIds).toContain(basketC.cartId)

      const proposalsAll = await callWithOrgCookie(
        request,
        `${CARTS_PATH}?kind=proposal&pageSize=100`,
        tokenHomeA,
        ALL_ORGANIZATIONS_COOKIE_VALUE,
      )
      expect(proposalsAll.status, proposalsAll.text).toBe(200)
      const proposalIds = (proposalsAll.body.items as Json[]).map((row) => row.id)
      expect(proposalIds).toEqual([proposalA.cartId])
      expect(proposalIds).not.toContain(proposalB.cartId)
      expect(proposalIds).not.toContain(proposalC.cartId)

      const detailA = await callWithOrgCookie(request, `${CARTS_PATH}/${proposalA.cartId}`, tokenHomeA, ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(detailA.status, detailA.text).toBe(200)
      const detailB = await callWithOrgCookie(request, `${CARTS_PATH}/${proposalB.cartId}`, tokenHomeA, ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(detailB.status, detailB.text).toBe(403)

      const proposalsSelectedA = await callWithOrgCookie(request, `${CARTS_PATH}?kind=proposal&pageSize=100`, tokenHomeA, orgA)
      expect(proposalsSelectedA.status, proposalsSelectedA.text).toBe(200)
      expect((proposalsSelectedA.body.items as Json[]).map((row) => row.id)).toEqual([proposalA.cartId])

      const proposalsSelectedB = await callWithOrgCookie(request, `${CARTS_PATH}?kind=proposal&pageSize=100`, tokenHomeA, orgBId)
      expect(proposalsSelectedB.status, proposalsSelectedB.text).toBe(403)
    })

    await test.step('All-organizations proposal list allows org B proposals when cart.proposals.view is only in non-home org B', async () => {
      const proposalsAll = await callWithOrgCookie(
        request,
        `${CARTS_PATH}?kind=proposal&pageSize=100`,
        tokenNonHomeB,
        ALL_ORGANIZATIONS_COOKIE_VALUE,
      )
      expect(proposalsAll.status, proposalsAll.text).toBe(200)
      const proposalIds = (proposalsAll.body.items as Json[]).map((row) => row.id)
      expect(proposalIds).toEqual([proposalB.cartId])
      expect(proposalIds).not.toContain(proposalA.cartId)
      expect(proposalIds).not.toContain(proposalC.cartId)

      const detailB = await callWithOrgCookie(request, `${CARTS_PATH}/${proposalB.cartId}`, tokenNonHomeB, ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(detailB.status, detailB.text).toBe(200)
      const detailA = await callWithOrgCookie(request, `${CARTS_PATH}/${proposalA.cartId}`, tokenNonHomeB, ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(detailA.status, detailA.text).toBe(403)

      const proposalsSelectedA = await callWithOrgCookie(request, `${CARTS_PATH}?kind=proposal&pageSize=100`, tokenNonHomeB, orgA)
      expect(proposalsSelectedA.status, proposalsSelectedA.text).toBe(403)

      const proposalsSelectedB = await callWithOrgCookie(request, `${CARTS_PATH}?kind=proposal&pageSize=100`, tokenNonHomeB, orgBId)
      expect(proposalsSelectedB.status, proposalsSelectedB.text).toBe(200)
      expect((proposalsSelectedB.body.items as Json[]).map((row) => row.id)).toEqual([proposalB.cartId])
    })

    await test.step('Explicit multi-organization filterIds [orgB, orgC] narrows to [orgB] when cart.proposals.view is only in org B', async () => {
      const basketsBC = await callWithOrgCookie(request, `${CARTS_PATH}?pageSize=100`, tokenMultiOrgBC, ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(basketsBC.status, basketsBC.text).toBe(200)
      const basketIds = (basketsBC.body.items as Json[]).map((row) => row.id)
      expect(basketIds).toContain(basketB.cartId)
      expect(basketIds).toContain(basketC.cartId)
      expect(basketIds).not.toContain(basketA.cartId)

      const proposalsBC = await callWithOrgCookie(
        request,
        `${CARTS_PATH}?kind=proposal&pageSize=100`,
        tokenMultiOrgBC,
        ALL_ORGANIZATIONS_COOKIE_VALUE,
      )
      expect(proposalsBC.status, proposalsBC.text).toBe(200)
      const proposalIds = (proposalsBC.body.items as Json[]).map((row) => row.id)
      expect(proposalIds).toEqual([proposalB.cartId])
      expect(proposalIds).not.toContain(proposalC.cartId)
    })

    await test.step('Disjoint cart.carts.view and cart.proposals.view organization scopes return 403 and never widen to org C', async () => {
      const proposalsAll = await callWithOrgCookie(
        request,
        `${CARTS_PATH}?kind=proposal&pageSize=100`,
        tokenDisjointC,
        ALL_ORGANIZATIONS_COOKIE_VALUE,
      )
      expect(proposalsAll.status, proposalsAll.text).toBe(403)

      const detailC = await callWithOrgCookie(request, `${CARTS_PATH}/${proposalC.cartId}`, tokenDisjointC, ALL_ORGANIZATIONS_COOKIE_VALUE)
      expect(detailC.status, detailC.text).toBe(404)
    })

    await test.step('Unrestricted tenant-wide cart.proposals.view sees proposals across all organizations under All-organizations scope', async () => {
      const proposalsAll = await callWithOrgCookie(
        request,
        `${CARTS_PATH}?kind=proposal&pageSize=100`,
        tokenUnrestricted,
        ALL_ORGANIZATIONS_COOKIE_VALUE,
      )
      expect(proposalsAll.status, proposalsAll.text).toBe(200)
      const proposalIds = (proposalsAll.body.items as Json[]).map((row) => row.id)
      expect(proposalIds).toContain(proposalA.cartId)
      expect(proposalIds).toContain(proposalB.cartId)
      expect(proposalIds).toContain(proposalC.cartId)
    })

    await test.step('Rejected organization selection on detail route does not fall back to home org A', async () => {
      const rejectedDetail = await callWithOrgCookie(request, `${CARTS_PATH}/${proposalA.cartId}`, tokenDisjointC, orgCId)
      expect([403, 404]).toContain(rejectedDetail.status)
    })
  } finally {
    for (const id of cartIds) await deleteCartRowIfExists(id)
    await cleanupCartStorefrontFixture(request, tokenC, storeC)
    await cleanupCartStorefrontFixture(request, tokenB, storeB)
    await cleanupCartStorefrontFixture(request, actor?.token ?? null, storeA)
    for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
    for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId)
    await deleteOrganizationIfExists(request, superadminToken, orgC)
    await deleteOrganizationIfExists(request, superadminToken, orgB)
    await cleanupSecondTenantCartActor(request, superadminToken, actor)
  }
})
