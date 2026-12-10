import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

test('catalog settings show Polish AI category controls and data disclosure', async ({ page }, testInfo) => {
  await login(page, 'admin')
  await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
  await page.route('**/api/catalog/ai-categorization/settings', async (route) => {
    const response = await route.fetch()
    expect(response.ok()).toBeTruthy()
    const payload = await response.json()
    await route.fulfill({ response, json: { ...payload, available: false, reason: 'not_configured' } })
  })
  await page.goto('/backend/config/catalog')
  const heading = page.getByRole('heading', { name: 'Sugestie kategorii AI', exact: true })
  await expect(heading).toBeVisible()
  await expect(page.getByText('Model decyzyjny jest niedostępny', { exact: true })).toBeVisible()
  await expect(page.getByText('Włącz sugestie kategorii AI', { exact: true })).toBeVisible()
  await expect(page.getByText('Dane wysyłane do dostawcy modelu decyzyjnego', { exact: true })).toBeVisible()
  await testInfo.attach('polish-catalog-ai-settings', {
    body: await heading.locator('xpath=ancestor::section[1]').screenshot(),
    contentType: 'image/png',
  })
})
