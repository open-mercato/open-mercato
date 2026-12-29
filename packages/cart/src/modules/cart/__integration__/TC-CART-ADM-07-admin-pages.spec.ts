import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectConflictBanner } from '@open-mercato/core/helpers/integration/optimisticLockUi'
import {
  CART_LINES_PATH,
  cartStorefrontRequest,
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartProductFixture,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  forceCartResolved,
  readCartRow,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from './helpers'

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'sales', 'customers'],
}

/**
 * TC-CART-ADM-07 (cart spec §10.2 / §14, slice CA4b): the backend cart list and detail pages.
 * Every fixture lives in a fresh tenant, so the list holds exactly this test's carts. The browser
 * signs in as that tenant's wildcard actor; a second role holding only `cart.carts.view` checks
 * that the Re-price action is not rendered. The channel of one basket is switched to `pos` in the
 * database: the public cart API only creates storefront carts.
 */

const LIST_PATH = '/backend/cart/carts'

async function addLine(store: CartStorefrontFixture, cartToken: string, productId: string, quantity: string) {
  const response = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
    method: 'POST',
    cartToken,
    body: { productId, quantity },
  })
  expect([200, 201], response.text).toContain(response.status)
}

async function setCartChannel(cartId: string, channel: string) {
  await withClient(async (client) => {
    await client.query(`update carts set channel = $2, updated_at = now() where id = $1`, [cartId, channel])
  })
}

async function applySelectFilter(page: Page, filterLabel: string, optionLabel: string) {
  await page.getByRole('button', { name: /filters/i }).first().click()
  await page.getByRole('combobox', { name: filterLabel }).click()
  await page.getByRole('option', { name: optionLabel, exact: true }).click()
  await page.getByRole('button', { name: /^apply$/i }).first().click()
}

type ViewOnlyActor = { roleId: string; userId: string; token: string }

async function createViewOnlyActor(
  request: APIRequestContext,
  superadminToken: string,
  actor: SecondTenantCartActor,
  stamp: string,
): Promise<ViewOnlyActor> {
  const roleId = await createRoleFixture(request, superadminToken, { name: `QA Cart Viewer ${stamp}`, tenantId: actor.tenantId })
  await setRoleAclFeatures(request, superadminToken, { roleId, features: ['cart.carts.view'], organizations: [actor.organizationId] })
  const email = `qa-cart-viewer-${stamp}@test.invalid`
  const password = 'QaValid1!Pass'
  const userId = await createUserFixture(request, superadminToken, { email, password, organizationId: actor.organizationId, roles: [roleId] })
  const token = await getAuthToken(request, email, password)
  return { roleId, userId, token }
}

test('TC-CART-ADM-07: admin cart list, detail, Re-price conflict bar and the view-only role', async ({ page, request }) => {
  test.setTimeout(240_000)
  const superadminToken = await getAuthToken(request, 'superadmin')
  const stamp = uniqueStamp()
  let actor: SecondTenantCartActor | null = null
  let store: CartStorefrontFixture | null = null
  let product: CartProductFixture | null = null
  const created: { viewer: ViewOnlyActor | null } = { viewer: null }
  const cartIds: string[] = []

  try {
    actor = await createSecondTenantCartActor(request, superadminToken, stamp)
    store = await createCartStorefrontFixture(request, actor.token)
    product = await createCartProductFixture(request, actor.token, {
      stamp,
      label: 'adm07',
      salesChannelId: store.salesChannelId,
      unitPriceNet: 10,
      unitPriceGross: 12,
    })
    const basket = await createStorefrontCart(store.hostname)
    cartIds.push(basket.cartId)
    await addLine(store, basket.token, product.productId, '2')
    const abandoned = await createStorefrontCart(store.hostname)
    cartIds.push(abandoned.cartId)
    await forceCartResolved(abandoned.cartId, 'abandoned', new Date().toISOString())
    const posCart = await createStorefrontCart(store.hostname)
    cartIds.push(posCart.cartId)
    await setCartChannel(posCart.cartId, 'pos')

    await setAuthSessionCookies(page, actor.token)

    await test.step('list opens with the baskets; the status and channel filters narrow it; a row opens the detail', async () => {
      await page.goto(LIST_PATH)
      const rows = page.locator('tbody tr')
      await expect(rows).toHaveCount(3, { timeout: 30_000 })

      await applySelectFilter(page, 'Status', 'Abandoned')
      await expect(rows).toHaveCount(1, { timeout: 15_000 })
      await expect(rows.first()).toContainText('Abandoned')
      await applySelectFilter(page, 'Status', 'Expired')
      await expect(page.getByText('No carts match these filters.')).toBeVisible({ timeout: 15_000 })

      await page.goto(LIST_PATH)
      await expect(rows).toHaveCount(3, { timeout: 30_000 })
      await applySelectFilter(page, 'Channel', 'POS')
      await expect(rows).toHaveCount(1, { timeout: 15_000 })
      await expect(rows.first()).toContainText('POS')

      await page.goto(LIST_PATH)
      await expect(rows).toHaveCount(3, { timeout: 30_000 })
      await rows.filter({ hasText: 'Active' }).filter({ hasText: 'Storefront' }).first().click()
      await expect(page).toHaveURL(new RegExp(`/backend/cart/carts/${basket.cartId}$`), { timeout: 15_000 })
      await expect(page.getByTestId('cart-admin-lines').locator('tbody tr')).toHaveCount(1, { timeout: 15_000 })
      await expect(page.getByTestId('cart-admin-lines').locator('tbody tr').first()).toContainText(`QA Cart Product adm07 ${stamp}`)
      await expect(page.getByText('Storefront', { exact: true })).toBeVisible()
      await expect(page.getByText('storefront', { exact: true })).toHaveCount(0)
      await page.screenshot({ path: test.info().outputPath('cart-detail-desktop.png'), fullPage: true })
    })

    await test.step('a failed detail request shows an error instead of leaving the loading state', async () => {
      const detailUrl = `**/api/cart/carts/${basket.cartId}`
      await page.route(detailUrl, (route) => route.abort('failed'))
      try {
        await page.goto(`${LIST_PATH}/${basket.cartId}`)
        await expect(page.getByText('Failed to load the cart.')).toBeVisible({ timeout: 15_000 })
        await expect(page.getByText('Loading cart...')).toHaveCount(0)
        await page.screenshot({ path: test.info().outputPath('cart-detail-error.png'), fullPage: true })
      } finally {
        await page.unroute(detailUrl)
      }
    })

    await test.step('Re-price on a stale version shows the conflict bar and no success; after a refresh it succeeds', async () => {
      await page.goto(`${LIST_PATH}/${basket.cartId}`)
      const reprice = page.getByRole('button', { name: 'Re-price' })
      await expect(reprice).toBeEnabled({ timeout: 30_000 })
      const before = await readCartRow(basket.cartId)
      await addLine(store!, basket.token, product!.productId, '1')
      const after = await readCartRow(basket.cartId)
      expect(new Date(after!.updatedAt).getTime()).toBeGreaterThan(new Date(before!.updatedAt).getTime())

      await reprice.click()
      await expectConflictBanner(page)
      await expect(page.getByText('Cart re-priced.')).toHaveCount(0)

      await page.reload()
      await expect(reprice).toBeEnabled({ timeout: 30_000 })
      await reprice.click()
      await expect(page.getByText('Cart re-priced.')).toBeVisible({ timeout: 15_000 })
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(page.getByTestId('cart-admin-lines').locator('tbody tr')).toHaveCount(1)
      await expect(reprice).toBeVisible()
      await page.screenshot({ path: test.info().outputPath('cart-detail-mobile.png'), fullPage: true })
      await page.setViewportSize({ width: 1280, height: 900 })
    })

    await test.step('a cart.carts.view-only role sees the detail without the Re-price action', async () => {
      const viewer = await createViewOnlyActor(request, superadminToken, actor!, stamp)
      created.viewer = viewer
      await page.context().clearCookies()
      await setAuthSessionCookies(page, viewer.token)
      const chromeLoaded = page.waitForResponse(
        (response) => response.url().includes('/api/auth/admin/nav') && response.ok(),
        { timeout: 30_000 },
      )
      await page.goto(`${LIST_PATH}/${basket.cartId}`)
      await chromeLoaded
      await expect(page.getByTestId('cart-admin-lines').locator('tbody tr').first()).toBeVisible({ timeout: 30_000 })
      await expect(page.getByRole('button', { name: 'Re-price' })).toHaveCount(0)
    })
  } finally {
    for (const id of cartIds) await deleteCartRowIfExists(id)
    await cleanupCartProductFixture(request, actor?.token ?? null, product)
    await cleanupCartStorefrontFixture(request, actor?.token ?? null, store)
    if (created.viewer) {
      await deleteUserIfExists(request, superadminToken, created.viewer.userId)
      await deleteRoleIfExists(request, superadminToken, created.viewer.roleId)
    }
    await cleanupSecondTenantCartActor(request, superadminToken, actor)
  }
})
