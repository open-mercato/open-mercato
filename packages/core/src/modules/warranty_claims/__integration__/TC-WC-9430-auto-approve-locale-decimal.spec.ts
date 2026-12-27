import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  readWarrantyClaimSettings,
  restoreWarrantyClaimSettings,
  type WarrantyClaimSettingsResult,
} from './helpers'

test.describe('TC-WC-9430: warranty auto-approve max amount locale decimal input', () => {
  test('accepts Polish decimal comma and dot without corrupting saved amounts', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin')
    let settingsBefore: WarrantyClaimSettingsResult | null = null

    try {
      settingsBefore = await readWarrantyClaimSettings(request, token)
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' })
      await page.goto('/backend/warranty_claims/settings')

      const autoApproveSwitch = page.locator('#warranty-claims-auto-approve-enabled')
      await autoApproveSwitch.waitFor({ state: 'visible' })
      if ((await autoApproveSwitch.getAttribute('aria-checked')) !== 'true') {
        await autoApproveSwitch.click()
      }

      const amountInput = page.locator('#warranty-claims-auto-approve-max-amount')
      const currencyInput = page.locator('#warranty-claims-auto-approve-currency')
      await expect(amountInput).toHaveAttribute('type', 'text')
      await expect(amountInput).toHaveAttribute('inputmode', 'decimal')
      await currencyInput.fill('PLN')

      const saveButton = page.locator('#warranty-claims-general-settings button[type="submit"]')

      for (const [typed, expectedExact, expectedReloaded] of [
        ['150,5', '150.5', '150,5'],
        ['15,99', '15.99', '15,99'],
        ['1234,56', '1234.56', '1234,56'],
        ['15.99', '15.99', '15,99'],
      ] as const) {
        await amountInput.fill('')
        await amountInput.pressSequentially(typed)
        await expect(amountInput).toHaveValue(typed)
        const putPromise = page.waitForResponse(
          (res) => res.url().includes('/api/warranty_claims/settings-general') && res.request().method() === 'PUT',
        )
        await saveButton.click()
        const putResponse = await putPromise
        expect(putResponse.status(), `PUT should succeed for input "${typed}"`).toBe(200)
        const persisted = await readWarrantyClaimSettings(request, token)
        expect(persisted.autoApproveMaxAmountExact, `saved amount for "${typed}"`).toBe(expectedExact)
        expect(persisted.autoApproveMaxAmount, `numeric copy for "${typed}"`).toBe(Number(expectedExact))

        await page.reload()
        await expect(amountInput).toHaveValue(expectedReloaded, { timeout: 15000 })
      }

      let putFiredForInvalid = false
      const trackInvalidPut = (req: import('@playwright/test').Request) => {
        if (req.url().includes('/api/warranty_claims/settings-general') && req.method() === 'PUT') {
          putFiredForInvalid = true
        }
      }
      page.on('request', trackInvalidPut)
      try {
        await amountInput.fill('15,99abc')
        await saveButton.click()
        await expect(page.locator('#warranty-claims-general-settings')).toContainText(
          'Sprawdź wyróżnione limity liczbowe i walutowe.',
        )
        expect(putFiredForInvalid, 'invalid amount should be rejected client-side without PUT').toBe(false)
      } finally {
        page.off('request', trackInvalidPut)
      }
    } finally {
      await restoreWarrantyClaimSettings(request, token, settingsBefore)
    }
  })
})
