import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers'],
}

test.describe('TC-SALES-11808: Seeded payment method names localization', () => {
  test('localizes default seeded payment methods in Polish and English while preserving custom names verbatim', async ({ page, request }) => {
    const bootstrap = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(bootstrap)
    const marker = `qa11808-sales-${randomUUID().slice(0, 8)}`
    const password = `QaSales1!${marker}`
    const customMethodName = `BLIK ${marker}`
    const customMethodCode = `blik-${marker}`

    let organizationId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let orderId: string | null = null
    let channelId: string | null = null
    const createdPaymentMethodIds: string[] = []
    let actorToken: string | null = null

    try {
      organizationId = await createOrganizationFixture(request, bootstrap, {
        tenantId,
        name: `${marker} Org`,
      })
      roleId = await createRoleFixture(request, bootstrap, {
        tenantId,
        name: `${marker}-role`,
      })
      await setRoleAclFeatures(request, bootstrap, {
        roleId,
        organizations: [organizationId],
        features: [
          'sales.orders.view',
          'sales.orders.manage',
          'sales.payments.manage',
          'sales.channels.view',
          'sales.settings.view',
          'sales.settings.manage',
          'customers.people.view',
          'catalog.products.view',
          'currencies.view',
        ],
      })

      const email = `${marker}@example.com`
      userId = await createUserFixture(request, bootstrap, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })

      const createMethod = async (name: string, code: string) => {
        const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/payment-methods', {
          token: bootstrap,
          selectedOrgId: organizationId!,
          data: { name, code, isActive: true },
        })
        expect(res.status(), `POST /api/sales/payment-methods (${code})`).toBe(201)
        const id = expectId((await readJsonSafe<{ id?: string }>(res))?.id, `Payment method ${code} ID`)
        createdPaymentMethodIds.push(id)
        return id
      }

      await createMethod('Credit Card', 'card')
      await createMethod('Bank Transfer', 'bank-transfer')
      await createMethod('Cash on Delivery', 'cod')
      await createMethod(customMethodName, customMethodCode)

      const channelRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/channels', {
        token: bootstrap,
        selectedOrgId: organizationId,
        data: { name: `${marker} Channel`, code: marker },
      })
      expect(channelRes.status(), 'POST /api/sales/channels').toBe(201)
      channelId = expectId((await readJsonSafe<{ id?: string }>(channelRes))?.id, 'Channel ID')

      actorToken = await getAuthToken(request, email, password)
      const orderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: actorToken,
        data: {
          channelId,
          currencyCode: 'PLN',
          lines: [
            {
              name: `${marker} Line`,
              currencyCode: 'PLN',
              quantity: 1,
              unitPriceNet: 100,
              unitPriceGross: 123,
              taxRate: 23,
            },
          ],
        },
      })
      expect(orderRes.status(), 'POST /api/sales/orders').toBe(201)
      orderId = expectId((await readJsonSafe<{ id?: string }>(orderRes))?.id, 'Order ID')

      // 1. Verify Polish UI in Add Payment dialog
      await setAuthSessionCookies(page, actorToken, { locale: 'pl' })
      await page.goto(`/backend/sales/orders/${orderId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('html')).toHaveAttribute('lang', 'pl')

      await page.getByRole('button', { name: 'Płatności', exact: true }).click()
      await page.getByRole('button', { name: 'Dodaj płatność', exact: true }).click()

      const plDialog = page.getByRole('dialog')
      await expect(plDialog).toBeVisible()
      await expect(plDialog.getByText('Karta kredytowa', { exact: true })).toBeVisible()
      await expect(plDialog.getByText('Przelew bankowy', { exact: true })).toBeVisible()
      await expect(plDialog.getByText('Płatność przy odbiorze', { exact: true })).toBeVisible()
      await expect(plDialog.getByText(customMethodName, { exact: true })).toBeVisible()

      await expect(plDialog.getByText('Credit Card', { exact: true })).toHaveCount(0)
      await expect(plDialog.getByText('Bank Transfer', { exact: true })).toHaveCount(0)
      await expect(plDialog.getByText('Cash on Delivery', { exact: true })).toHaveCount(0)

      // Verify searching in Polish matches the localized payment method label
      const plSearch = plDialog.getByPlaceholder('Szukaj metody płatności')
      await plSearch.fill('Przelew')
      await expect(plDialog.getByText('Przelew bankowy', { exact: true })).toBeVisible()

      await page.keyboard.press('Escape')

      // 2. Verify English UI in Add Payment dialog
      await setAuthSessionCookies(page, actorToken, { locale: 'en' })
      await page.goto(`/backend/sales/orders/${orderId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('html')).toHaveAttribute('lang', 'en')

      await page.getByRole('button', { name: 'Payments', exact: true }).click()
      await page.getByRole('button', { name: 'Add payment', exact: true }).click()

      const enDialog = page.getByRole('dialog')
      await expect(enDialog).toBeVisible()
      await expect(enDialog.getByText('Credit Card', { exact: true })).toBeVisible()
      await expect(enDialog.getByText('Bank Transfer', { exact: true })).toBeVisible()
      await expect(enDialog.getByText('Cash on Delivery', { exact: true })).toBeVisible()
      await expect(enDialog.getByText(customMethodName, { exact: true })).toBeVisible()
    } finally {
      if (orderId && actorToken) {
        await apiRequest(request, 'DELETE', '/api/sales/orders', {
          token: actorToken,
          data: { id: orderId },
        }).catch(() => {})
      }
      if (organizationId) {
        for (const methodId of createdPaymentMethodIds) {
          await apiRequestWithSelectedOrg(request, 'DELETE', `/api/sales/payment-methods?id=${methodId}`, {
            token: bootstrap,
            selectedOrgId: organizationId,
          }).catch(() => {})
        }
        if (channelId) {
          await apiRequestWithSelectedOrg(request, 'DELETE', `/api/sales/channels?id=${channelId}`, {
            token: bootstrap,
            selectedOrgId: organizationId,
          }).catch(() => {})
        }
      }
      if (userId) {
        await apiRequest(request, 'DELETE', `/api/auth/users?id=${userId}`, { token: bootstrap }).catch(() => {})
      }
      if (roleId) {
        await apiRequest(request, 'DELETE', `/api/auth/roles?id=${roleId}`, { token: bootstrap }).catch(() => {})
      }
      if (organizationId) {
        await apiRequest(request, 'DELETE', '/api/directory/organizations', {
          token: bootstrap,
          data: { id: organizationId },
        }).catch(() => {})
      }
    }
  })
})
