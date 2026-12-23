import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createCustomEntity, deleteCustomEntityIfExists, listRecords, saveFieldDefinitions, uniqueEntityId } from './helpers/entitiesApi'

export const integrationMeta = { dependsOnModules: ['entities'] }

/**
 * TC-ENTITIES-13538-FORM: the custom entity record CrudForm (bare custom-field ids) rejects a
 * decimal in an integer field and sends an explicit null when the number is cleared, so the
 * stored value is removed and the reopened form shows an empty field.
 */
test('TC-ENTITIES-13538-FORM clears and validates an integer field on a custom entity record form', async ({ page, request, baseURL }) => {
  test.setTimeout(240_000)
  const token = await getAuthToken(request, 'admin')
  const entityId = uniqueEntityId('qa_numeric')
  const recordId = randomUUID()
  try {
    expect((await createCustomEntity(request, token, { entityId, label: 'QA 13538 numeric form' })).status()).toBe(200)
    expect((await saveFieldDefinitions(request, token, entityId, [
      { key: 'quantity', kind: 'integer', configJson: { label: 'Quantity', formEditable: true } },
    ])).status()).toBe(200)
    expect((await apiRequest(request, 'POST', '/api/entities/records', { token, data: { entityId, recordId, values: { quantity: 7 } } })).status()).toBe(200)
    const read = async () => {
      const body = await (await listRecords(request, token, entityId, `&id=${recordId}`)).json() as { items?: Array<Record<string, unknown>> }
      const item = body.items?.find((candidate) => candidate.id === recordId)
      return item?.quantity ?? item?.cf_quantity ?? null
    }

    await login(page, 'admin')
    await page.context().addCookies([{ name: 'locale', value: 'en', url: baseURL! }])
    await page.goto(`/backend/entities/user/${encodeURIComponent(entityId)}/records/${recordId}`)
    await page.getByRole('button', { name: 'Acknowledge' }).click({ timeout: 10_000 }).catch(() => undefined)
    const input = page.getByRole('textbox', { name: 'Quantity' }).first()
    await expect(input).toHaveValue('7', { timeout: 60_000 })
    await page.waitForTimeout(800)

    await input.fill('22.2')
    await page.getByRole('button', { name: 'Save', exact: true }).first().click()
    await expect(page.getByText('Enter a whole number.').first()).toBeVisible({ timeout: 30_000 })
    await page.waitForTimeout(500)
    expect(Number(await read())).toBe(7)

    await page.goto(`/backend/entities/user/${encodeURIComponent(entityId)}/records/${recordId}`)
    await expect(input).toHaveValue('7', { timeout: 60_000 })
    await page.waitForTimeout(800)
    await input.fill('')
    await expect(input).toHaveValue('')
    const saveResponse = page.waitForResponse((response) => response.url().includes('/api/entities/records') && response.request().method() === 'PUT')
    await page.getByRole('button', { name: 'Save', exact: true }).first().click()
    const saved = await saveResponse
    expect(saved.status()).toBe(200)
    const sentValues = (saved.request().postDataJSON() as { values?: Record<string, unknown> }).values ?? {}
    expect(Object.hasOwn(sentValues, 'quantity')).toBe(true)
    expect(sentValues.quantity).toBeNull()
    await expect.poll(read, { timeout: 15_000 }).toBeNull()

    await page.goto(`/backend/entities/user/${encodeURIComponent(entityId)}/records/${recordId}`)
    await page.waitForTimeout(1500)
    await expect(input).toHaveValue('', { timeout: 60_000 })
  } finally {
    await apiRequest(request, 'DELETE', `/api/entities/records?entityId=${encodeURIComponent(entityId)}&recordId=${recordId}`, { token }).catch(() => undefined)
    await apiRequest(request, 'DELETE', '/api/entities/definitions', { token, data: { entityId, key: 'quantity' } }).catch(() => undefined)
    await deleteCustomEntityIfExists(request, token, entityId)
  }
})
