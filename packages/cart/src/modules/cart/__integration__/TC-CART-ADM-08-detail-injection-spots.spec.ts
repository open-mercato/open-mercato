import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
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
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from './helpers'

export const integrationMeta = {
  dependsOnModules: ['cart', 'ecommerce', 'sales', 'customers'],
}

/**
 * TC-CART-ADM-08 (cart spec §10.2, #8421): cart detail page injection spots
 * (`detail:cart.cart:header-actions` and `detail:cart.cart:sections`).
 *
 * Registers browser-only probe widgets against both spots and verifies that:
 * - both render with the cart detail context and data after a successful read;
 * - a 404 cart response keeps both spots unmounted;
 * - a `cart.carts.view`-only operator (in a separate browser context) still sees
 *   view-gated injected widgets while manage-gated widgets and Re-price stay hidden.
 */

const DETAIL_PATH = '/backend/cart/carts'

async function registerDetailSpotProbes(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const moduleId = 'cart'
    const headerActionWidgetId = 'cart.injection.detail-header-action-probe'
    const manageActionWidgetId = 'cart.injection.detail-manage-action-probe'
    const sectionWidgetId = 'cart.injection.detail-section-probe'
    const appendFixtures = (name: string, fixtures: object[]) => {
      let registry: unknown[] | undefined
      Object.defineProperty(window, name, {
        configurable: true,
        get: () => registry,
        set: (entries: unknown[]) => {
          const next = [...entries]
          for (const fixture of fixtures) {
            if (!next.includes(fixture)) next.push(fixture)
          }
          registry = next
        },
      })
    }
    appendFixtures('__openMercatoCoreInjectionTables__', [
      {
        moduleId,
        table: {
          'detail:cart.cart:header-actions': [headerActionWidgetId, manageActionWidgetId],
          'detail:cart.cart:sections': [sectionWidgetId],
        },
      },
    ])
    appendFixtures('__openMercatoCoreInjectionWidgetEntries__', [
      {
        moduleId,
        key: headerActionWidgetId,
        widgetId: headerActionWidgetId,
        source: 'app',
        loader: async () => ({
          metadata: {
            id: headerActionWidgetId,
            title: 'Cart header action probe',
            features: ['cart.carts.view'],
          },
          Widget: ({ context }: { context: { cartId: string; cart: { kind: string } } }) =>
            `Cart header action for ${context.cartId} (${context.cart.kind})`,
        }),
      },
      {
        moduleId,
        key: manageActionWidgetId,
        widgetId: manageActionWidgetId,
        source: 'app',
        loader: async () => ({
          metadata: {
            id: manageActionWidgetId,
            title: 'Cart manage action probe',
            features: ['cart.carts.manage'],
          },
          Widget: ({ context }: { context: { cartId: string } }) =>
            `Cart manage action for ${context.cartId}`,
        }),
      },
      {
        moduleId,
        key: sectionWidgetId,
        widgetId: sectionWidgetId,
        source: 'app',
        loader: async () => ({
          metadata: {
            id: sectionWidgetId,
            title: 'Cart section probe',
            features: ['cart.carts.view'],
          },
          Widget: ({
            context,
            data,
          }: {
            context: { cartId: string; resourceKind: string }
            data?: { cart?: { lines?: unknown[] } }
          }) =>
            `Cart section for ${context.resourceKind}:${context.cartId} (${data?.cart?.lines?.length ?? 0} lines)`,
        }),
      },
    ])
  })
}

async function provisionViewOnlyActor(
  request: APIRequestContext,
  superadminToken: string,
  actor: SecondTenantCartActor,
  stamp: string,
  tracked: { roleId: string | null; userId: string | null },
): Promise<string> {
  tracked.roleId = await createRoleFixture(request, superadminToken, {
    name: `QA Cart Spot Viewer ${stamp}`,
    tenantId: actor.tenantId,
  })
  await setRoleAclFeatures(request, superadminToken, {
    roleId: tracked.roleId,
    features: ['cart.carts.view'],
    organizations: [actor.organizationId],
  })
  const email = `qa-cart-spot-viewer-${stamp}@test.invalid`
  const password = 'QaValid1!Pass'
  tracked.userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: actor.organizationId,
    roles: [tracked.roleId],
  })
  return getAuthToken(request, email, password)
}

test.describe.serial('TC-CART-ADM-08: cart detail page injection spots', () => {
  let superadminToken = ''
  let actor: SecondTenantCartActor | null = null
  let store: CartStorefrontFixture | null = null
  let product: CartProductFixture | null = null
  let cartId: string | null = null
  let viewerToken = ''
  const viewerIds: { roleId: string | null; userId: string | null } = { roleId: null, userId: null }

  test.beforeAll(async ({ request }) => {
    superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    actor = await createSecondTenantCartActor(request, superadminToken, stamp)
    store = await createCartStorefrontFixture(request, actor.token)
    product = await createCartProductFixture(request, actor.token, {
      stamp,
      label: 'adm08',
      salesChannelId: store.salesChannelId,
      unitPriceNet: 15,
      unitPriceGross: 18,
    })
    const basket = await createStorefrontCart(store.hostname)
    cartId = basket.cartId
    const addRes = await cartStorefrontRequest(store.hostname, CART_LINES_PATH, {
      method: 'POST',
      cartToken: basket.token,
      body: { productId: product.productId, quantity: '2' },
    })
    expect([200, 201], addRes.text).toContain(addRes.status)
    viewerToken = await provisionViewOnlyActor(request, superadminToken, actor, stamp, viewerIds)
  })

  test.afterAll(async ({ request }) => {
    if (cartId) await deleteCartRowIfExists(cartId)
    await cleanupCartProductFixture(request, actor?.token ?? null, product)
    await cleanupCartStorefrontFixture(request, actor?.token ?? null, store)
    if (superadminToken) {
      if (viewerIds.userId) await deleteUserIfExists(request, superadminToken, viewerIds.userId)
      if (viewerIds.roleId) await deleteRoleIfExists(request, superadminToken, viewerIds.roleId)
      await cleanupSecondTenantCartActor(request, superadminToken, actor)
    }
  })

  test('renders registered header-actions and sections widgets with cart context and detail data', async ({
    page,
  }, testInfo) => {
    await registerDetailSpotProbes(page)
    await setAuthSessionCookies(page, actor!.token, { locale: 'en' })
    await page.goto(`${DETAIL_PATH}/${cartId!}`)
    await expect(page.getByTestId('cart-admin-lines').locator('tbody tr')).toHaveCount(1, { timeout: 15_000 })

    const headerActions = page.locator('[data-slot="page-header-actions"]')
    await expect(headerActions).toContainText(`Cart header action for ${cartId!} (basket)`)
    await expect(headerActions).toContainText(`Cart manage action for ${cartId!}`)
    await expect(headerActions.getByRole('button', { name: 'Re-price' })).toBeEnabled()
    await expect(page.getByText(`Cart section for cart.cart:${cartId!} (1 lines)`)).toBeVisible()
    await testInfo.attach('cart-detail-injection-desktop', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    })
  })

  test('keeps both injection spots unmounted on a 404 cart response', async ({ page }) => {
    await registerDetailSpotProbes(page)
    await setAuthSessionCookies(page, actor!.token, { locale: 'en' })
    await page.goto(`${DETAIL_PATH}/${randomUUID()}`)
    await expect(page.getByText('Cart not found')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Cart header action for')).toHaveCount(0)
    await expect(page.getByText('Cart section for')).toHaveCount(0)
  })

  test('keeps view-gated spots visible for cart.carts.view-only operators while hiding manage-gated widgets and Re-price', async ({
    browser,
  }) => {
    const viewerContext = await browser.newContext()
    try {
      const viewerPage = await viewerContext.newPage()
      await registerDetailSpotProbes(viewerPage)
      await setAuthSessionCookies(viewerPage, viewerToken, { locale: 'en' })
      const chromeLoaded = viewerPage.waitForResponse(
        (response) => response.url().includes('/api/auth/admin/nav') && response.ok(),
        { timeout: 15_000 },
      )
      await viewerPage.goto(`${DETAIL_PATH}/${cartId!}`)
      await chromeLoaded
      await expect(viewerPage.getByTestId('cart-admin-lines').locator('tbody tr')).toHaveCount(1, { timeout: 15_000 })

      const headerActions = viewerPage.locator('[data-slot="page-header-actions"]')
      await expect(headerActions).toContainText(`Cart header action for ${cartId!} (basket)`)
      await expect(headerActions).not.toContainText(`Cart manage action for ${cartId!}`)
      await expect(viewerPage.getByRole('button', { name: 'Re-price' })).toHaveCount(0)
      await expect(viewerPage.getByText(`Cart section for cart.cart:${cartId!} (1 lines)`)).toBeVisible()
    } finally {
      await viewerContext.close()
    }
  })
})
