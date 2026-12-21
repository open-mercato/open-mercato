import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { deleteEntityByBody } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

test.describe('TC-CRM-9072: Dot-grouped deal amounts in decimal-comma locales', () => {
  test('saves 15.000 as 15000 (not 15) in German locale on deal create page', async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const title = `QA 9072 Deal ${stamp}`
    let createdDealId: string | null = null

    try {
      await login(page, 'admin')
      await page.context().addCookies([
        { name: 'locale', value: 'de', url: page.url() },
      ])

      await page.goto('/backend/customers/deals/create', { waitUntil: 'load' })
      await expect(page.locator('#valueAmount')).toBeVisible({ timeout: 20_000 })
      await page.locator('#title').fill(title)
      const valueInput = page.locator('#valueAmount')
      await expect(async () => {
        await valueInput.fill('15.000')
        await expect(valueInput).toHaveValue('15000')
      }).toPass({ timeout: 10_000 })

      const createResponsePromise = page.waitForResponse(
        (res) => res.url().includes('/api/customers/deals') && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: 'Deal erstellen', exact: true }).click()
      const createResponse = await createResponsePromise
      expect(createResponse.status()).toBe(201)
      const created = (await createResponse.json()) as { id?: string; dealId?: string }
      createdDealId = created?.dealId ?? created?.id ?? null
      expect(createdDealId).toBeTruthy()

      const verifyRes = await apiRequest(request, 'GET', `/api/customers/deals?id=${encodeURIComponent(createdDealId!)}`, { token })
      expect(verifyRes.status()).toBe(200)
      const verifyBody = await readJsonSafe<{ items?: Array<{ value_amount?: string | number; valueAmount?: string | number }> }>(verifyRes)
      const storedAmount = Number(verifyBody?.items?.[0]?.valueAmount ?? verifyBody?.items?.[0]?.value_amount)
      expect(storedAmount).toBe(15000)

      // Also verify DealForm (CrudForm decimal input) in German locale parses 25.000 as 25000 (not 25)
      await page.goto(`/backend/customers/deals/${encodeURIComponent(createdDealId!)}`, { waitUntil: 'load' })
      const expandPanel = page.getByRole('button', { name: /Formular einblenden|Expand form panel|Rozwiń panel formularza/i })
      await expect(expandPanel).toBeVisible({ timeout: 20_000 })
      await expandPanel.click()
      const editAmountInput = page.locator('[data-crud-field-id="valueAmount"] input').first()
      await expect(editAmountInput).toBeVisible({ timeout: 20_000 })
      await editAmountInput.fill('25.000')
      await editAmountInput.blur()
      const updateResponsePromise = page.waitForResponse(
        (res) => res.url().includes('/api/customers/deals') && res.request().method() === 'PUT',
      )
      await page.getByRole('button', { name: /^(Save|Speichern|Zapisz)$/i }).first().click()
      const updateResponse = await updateResponsePromise
      expect(updateResponse.status()).toBe(200)

      const verifyEditRes = await apiRequest(request, 'GET', `/api/customers/deals?id=${encodeURIComponent(createdDealId!)}`, { token })
      expect(verifyEditRes.status()).toBe(200)
      const verifyEditBody = await readJsonSafe<{ items?: Array<{ value_amount?: string | number; valueAmount?: string | number }> }>(verifyEditRes)
      const editedAmount = Number(verifyEditBody?.items?.[0]?.valueAmount ?? verifyEditBody?.items?.[0]?.value_amount)
      expect(editedAmount).toBe(25000)
    } finally {
      await deleteEntityByBody(request, token, '/api/customers/deals', createdDealId)
    }
  })
})
