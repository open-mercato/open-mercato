import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

/**
 * TC-SHIP-12085: Localized contact placeholders on carrier shipment create form
 *
 * Verifies that sender and receiver phone/email placeholders on
 * /backend/shipping-carriers/create render in Polish when the UI locale is `pl`
 * (no hardcoded English "e.g." placeholders) and render in English when the UI
 * locale is `en`.
 */
test.describe('TC-SHIP-12085: Carrier shipment form contact placeholders localization', () => {
  test('renders Polish contact placeholders on /backend/shipping-carriers/create and English placeholders in en locale', async ({ page }) => {
    test.slow()

    await login(page, 'admin')
    const baseOrigin = new URL(page.url()).origin

    // 1. Polish locale
    await page.context().addCookies([{ name: 'locale', value: 'pl', url: baseOrigin }])
    await page.goto('/backend/shipping-carriers/create')

    await expect(page.getByRole('heading', { name: 'Utwórz przesyłkę u przewoźnika' })).toBeVisible({ timeout: 30_000 })
    const mockCarrierButtonPl = page.getByRole('button', { name: /mock carrier/i })
    await expect(mockCarrierButtonPl).toBeVisible({ timeout: 30_000 })
    await mockCarrierButtonPl.click()

    await expect(page.getByText('Dane kontaktowe nadawcy')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('Dane kontaktowe odbiorcy')).toBeVisible({ timeout: 15_000 })

    await expect(page.locator('#sender-phone')).toHaveAttribute('placeholder', 'np. 500000000')
    await expect(page.locator('#sender-email')).toHaveAttribute('placeholder', 'np. nadawca@example.com')
    await expect(page.locator('#receiver-phone')).toHaveAttribute('placeholder', 'np. 500000000')
    await expect(page.locator('#receiver-email')).toHaveAttribute('placeholder', 'np. odbiorca@example.com')

    const polishPlaceholders = await page.locator('input[placeholder]').evaluateAll((elements) =>
      elements.map((el) => el.getAttribute('placeholder') ?? ''),
    )
    for (const placeholder of polishPlaceholders) {
      expect(placeholder).not.toContain('e.g.')
    }

    // 2. English locale regression check
    await page.context().addCookies([{ name: 'locale', value: 'en', url: baseOrigin }])
    await page.goto('/backend/shipping-carriers/create')

    await expect(page.getByRole('heading', { name: 'Create carrier shipment' })).toBeVisible({ timeout: 30_000 })
    const mockCarrierButtonEn = page.getByRole('button', { name: /mock carrier/i })
    await expect(mockCarrierButtonEn).toBeVisible({ timeout: 30_000 })
    await mockCarrierButtonEn.click()

    await expect(page.locator('#sender-phone')).toHaveAttribute('placeholder', 'e.g. 500000000')
    await expect(page.locator('#sender-email')).toHaveAttribute('placeholder', 'e.g. sender@example.com')
    await expect(page.locator('#receiver-phone')).toHaveAttribute('placeholder', 'e.g. 500000000')
    await expect(page.locator('#receiver-email')).toHaveAttribute('placeholder', 'e.g. receiver@example.com')
  })
})
