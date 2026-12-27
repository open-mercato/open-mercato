import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['eudr'] }

const STATEMENTS_PATH = '/api/eudr/statements'
const PRODUCT_MAPPINGS_PATH = '/api/eudr/product-mappings'

test.describe('TC-EUDR-028: missing statements and product mappings report localized 404 errors', () => {
  test('update and delete of a missing record return a localized message', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const missingId = randomUUID()
    const headers = { 'accept-language': 'pl' }
    const cases = [
      { path: STATEMENTS_PATH, message: 'Nie znaleziono oświadczenia.', legacy: 'EUDR due diligence statement not found' },
      { path: PRODUCT_MAPPINGS_PATH, message: 'Nie znaleziono mapowania produktu.', legacy: 'EUDR product mapping not found' },
    ]
    for (const { path, message, legacy } of cases) {
      const update = await apiRequest(request, 'PUT', path, { token, headers, data: { id: missingId, notes: 'TC-EUDR-028' } })
      expect(update.status(), `PUT ${path}`).toBe(404)
      const updateError = (await readJsonSafe<{ error?: string }>(update))?.error
      expect(updateError).toBe(message)
      expect(updateError).not.toBe(legacy)

      const remove = await apiRequest(request, 'DELETE', `${path}?id=${encodeURIComponent(missingId)}`, { token, headers })
      expect(remove.status(), `DELETE ${path}`).toBe(404)
      expect((await readJsonSafe<{ error?: string }>(remove))?.error).toBe(message)
    }
  })

  test('saving a statement deleted in another session shows the translated message', async ({ page, request }) => {
    test.setTimeout(60_000)
    const token = await getAuthToken(request, 'admin')
    let statementId: string | null = null
    try {
      const create = await apiRequest(request, 'POST', STATEMENTS_PATH, {
        token,
        data: { title: `TC-EUDR-028 ${randomUUID()}`, commodity: 'cocoa', actorRole: 'operator', activityType: 'import', quantityKg: 3000 },
      })
      expect(create.status()).toBe(201)
      statementId = expectId((await readJsonSafe<{ id?: string }>(create))?.id, 'Statement fixture')

      await login(page, 'admin')
      await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
      await page.goto(`/backend/eudr/statements/${statementId}`, { waitUntil: 'domcontentloaded' })
      const save = page.getByRole('button', { name: 'Zapisz oświadczenie' }).first()
      await expect(save).toBeVisible({ timeout: 15_000 })

      const remove = await apiRequest(request, 'DELETE', `${STATEMENTS_PATH}?id=${encodeURIComponent(statementId)}`, { token })
      expect(remove.status()).toBe(200)

      await save.click()
      await expect(page.getByText('Nie znaleziono oświadczenia.').first()).toBeVisible({ timeout: 15_000 })
      await expect(page.getByText('EUDR due diligence statement not found')).toHaveCount(0)
    } finally {
      if (statementId) await apiRequest(request, 'DELETE', `${STATEMENTS_PATH}?id=${encodeURIComponent(statementId)}`, { token })
    }
  })
})
