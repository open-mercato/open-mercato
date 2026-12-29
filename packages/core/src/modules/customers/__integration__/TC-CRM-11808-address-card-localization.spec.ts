import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'

/**
 * TC-CRM-11808: Person "Adresy" tab localizes unnamed address card heading ("Adres")
 * and primary badge ("Główny") in Polish UI (#11808 item 1).
 */
test.describe('TC-CRM-11808: Polish person address card localization', () => {
  test('shows Polish fallback heading and primary badge for an unnamed primary address', async ({
    page,
    request,
    baseURL,
  }) => {
    const stamp = Date.now()
    let adminToken: string | null = null
    let personId: string | null = null
    let addressId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'QA Adres',
        lastName: `Test ${stamp}`,
        displayName: `QA Adres Test ${stamp}`,
      })

      const addrResponse = await apiRequest(request, 'POST', '/api/customers/addresses', {
        token: adminToken,
        data: {
          entityId: personId,
          addressLine1: `ul. Testowa ${stamp}`,
          city: 'Warszawa',
          postalCode: '00-001',
          country: 'PL',
          isPrimary: true,
        },
      })
      expect(addrResponse.ok(), `Failed to create unnamed address fixture: ${addrResponse.status()}`).toBeTruthy()
      const addrBody = (await addrResponse.json()) as { id?: string }
      addressId = typeof addrBody.id === 'string' ? addrBody.id : null

      await setAuthSessionCookies(page, adminToken, { baseUrl: baseURL, locale: 'pl' })
      await page.goto(`/backend/customers/people-v2/${personId}?tab=addresses`, {
        waitUntil: 'domcontentloaded',
      })

      const tile = page.getByTestId('address-tile').first()
      await expect(tile).toBeVisible()
      await expect(tile.getByText(`ul. Testowa ${stamp}`)).toBeVisible()
      await expect(tile.getByText('Adres', { exact: true })).toBeVisible()
      await expect(tile.getByText('Główny', { exact: true })).toBeVisible()
      await expect(tile.getByText('Address', { exact: true })).toHaveCount(0)
      await expect(tile.getByText('Primary', { exact: true })).toHaveCount(0)
    } finally {
      if (addressId && adminToken) {
        await apiRequest(request, 'DELETE', '/api/customers/addresses', {
          token: adminToken,
          data: { id: addressId },
        }).catch(() => {})
      }
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    }
  })
})
