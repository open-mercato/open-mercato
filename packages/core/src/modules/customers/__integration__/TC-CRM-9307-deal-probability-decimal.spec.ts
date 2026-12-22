import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { deleteEntityByBody } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const POLISH_PROBABILITY_ERROR = 'Prawdopodobieństwo musi być liczbą całkowitą od 0 do 100'

test.describe('TC-CRM-9307: Deal probability rejects decimals without mutating input', () => {
  test('preserves decimal inputs, shows validation error on blur and submit, and saves valid whole numbers in Polish locale', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const title = `QA 9307 Deal ${Date.now()}`
    let createdDealId: string | null = null
    let unexpectedCreateCalls = 0

    try {
      await login(page, 'admin')
      await page.context().addCookies([
        { name: 'locale', value: 'pl', url: page.url() },
      ])

      await page.goto('/backend/customers/deals/create', { waitUntil: 'load' })
      await expect(page.locator('#title')).toBeVisible({ timeout: 20_000 })
      await page.locator('#title').fill(title)

      const moreDetailsButton = page.getByRole('button', { name: /Więcej szczegółów|More details/i })
      await expect(moreDetailsButton).toBeVisible({ timeout: 20_000 })
      if ((await moreDetailsButton.getAttribute('aria-expanded')) !== 'true') {
        await moreDetailsButton.click()
      }

      const probabilityField = page.locator('[data-crud-field-id="probability"]')
      const probabilityInput = probabilityField.locator('input').first()
      await expect(probabilityInput).toBeVisible({ timeout: 10_000 })

      for (const invalidValue of ['7.5', '7,5', '0.5', '33.5']) {
        await probabilityInput.fill(invalidValue)
        await probabilityInput.blur()
        await expect(probabilityInput).toHaveValue(invalidValue)
        await expect(probabilityInput).toHaveAttribute('aria-invalid', 'true')
        await expect(probabilityField).toContainText(POLISH_PROBABILITY_ERROR)
      }

      const countUnexpectedCreate = (req: { url: () => string; method: () => string }) => {
        if (req.url().includes('/api/customers/deals') && req.method() === 'POST') {
          unexpectedCreateCalls += 1
        }
      }
      page.on('request', countUnexpectedCreate)
      await page.locator('button[type="submit"]').click()
      await expect(probabilityField).toContainText(POLISH_PROBABILITY_ERROR)
      await expect(probabilityInput).toHaveValue('33.5')
      await expect(page).toHaveURL(/\/backend\/customers\/deals\/create/)
      await page.waitForTimeout(300)
      expect(unexpectedCreateCalls).toBe(0)
      page.off('request', countUnexpectedCreate)

      await probabilityInput.fill('33')
      await probabilityInput.blur()
      await expect(probabilityInput).toHaveValue('33')
      await expect(probabilityField).not.toContainText(POLISH_PROBABILITY_ERROR)

      const createResponsePromise = page.waitForResponse(
        (res) => res.url().includes('/api/customers/deals') && res.request().method() === 'POST',
      )
      await page.locator('button[type="submit"]').click()
      const createResponse = await createResponsePromise
      expect(createResponse.status()).toBe(201)
      const created = (await createResponse.json()) as { id?: string; dealId?: string }
      createdDealId = created?.dealId ?? created?.id ?? null
      expect(createdDealId).toBeTruthy()

      const verifyRes = await apiRequest(request, 'GET', `/api/customers/deals?id=${encodeURIComponent(createdDealId!)}`, { token })
      expect(verifyRes.status()).toBe(200)
      const verifyBody = await readJsonSafe<{ items?: Array<{ probability?: number | null }> }>(verifyRes)
      expect(verifyBody?.items?.[0]?.probability).toBe(33)

      // Also verify the deal edit form rejects decimal, trailing-zero, and float-rounded probabilities without mutating or saving
      await page.goto(`/backend/customers/deals/${encodeURIComponent(createdDealId!)}`, { waitUntil: 'load' })
      const expandPanel = page.getByRole('button', { name: /Expand form panel|Rozwiń panel formularza/i })
      await expect(expandPanel).toBeVisible({ timeout: 20_000 })
      await expandPanel.click()

      const editProbabilityField = page.locator('[data-crud-field-id="probability"]').first()
      const editProbabilityInput = editProbabilityField.locator('input').first()
      await expect(editProbabilityInput).toBeVisible({ timeout: 20_000 })
      for (const invalidEditValue of ['7,0', '12.0000000000000001', '7,5']) {
        await editProbabilityInput.fill(invalidEditValue)
        await editProbabilityInput.blur()
        await expect(editProbabilityInput).toHaveValue(invalidEditValue)
        await expect(editProbabilityField).toContainText(POLISH_PROBABILITY_ERROR)
      }

      let unexpectedUpdateCalls = 0
      const countUnexpectedUpdate = (req: { url: () => string; method: () => string }) => {
        if (req.url().includes('/api/customers/deals') && req.method() === 'PUT') {
          unexpectedUpdateCalls += 1
        }
      }
      page.on('request', countUnexpectedUpdate)
      await page.getByRole('button', { name: /^(Save|Update deal|Zapisz|Zaktualizuj szansę)/i }).first().click()
      await expect(editProbabilityField).toContainText(POLISH_PROBABILITY_ERROR)
      await expect(editProbabilityInput).toHaveValue('7,5')
      await page.waitForTimeout(300)
      expect(unexpectedUpdateCalls).toBe(0)
      page.off('request', countUnexpectedUpdate)

      const verifyAfterEdit = await apiRequest(request, 'GET', `/api/customers/deals?id=${encodeURIComponent(createdDealId!)}`, { token })
      expect(verifyAfterEdit.status()).toBe(200)
      const verifyAfterEditBody = await readJsonSafe<{ items?: Array<{ probability?: number | null }> }>(verifyAfterEdit)
      expect(verifyAfterEditBody?.items?.[0]?.probability).toBe(33)
    } finally {
      await deleteEntityByBody(request, token, '/api/customers/deals', createdDealId)
    }
  })
})
