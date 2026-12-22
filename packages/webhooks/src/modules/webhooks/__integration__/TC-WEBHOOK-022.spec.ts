import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createWebhookFixture, deleteWebhookIfExists, getWebhookDetail } from './helpers/fixtures'

test('TC-WEBHOOK-022: custom headers keep string values through raw and builder edits', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const original = { 'X-Source': 'initial' }
  const webhook = await createWebhookFixture(request, token, {
    url: 'https://example.com/header-editor',
    subscribedEvents: ['sales.quote.created'],
    customHeaders: original,
  })

  try {
    await login(page, 'admin')
    await page.goto(`/backend/webhooks/${webhook.id}`)
    await page.getByRole('button', { name: 'Actions', exact: true }).press('Enter')
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).press('Enter')

    const field = page.locator('[data-crud-field-id="customHeaders"]')
    const raw = field.locator('textarea')
    const builder = field.getByRole('button', { name: 'Builder', exact: true })
    await expect(raw).toHaveValue(JSON.stringify(original, null, 2))

    for (const invalid of ['{"X":123}', '{"X":true}', '{"X":{}}', '{"X":[]}', '[]', '{']) {
      await raw.fill(invalid)
      await raw.blur()
      await expect(raw).toHaveValue(invalid)
      await expect(builder).toBeDisabled()
      await expect(field.getByText('Custom headers must be a valid JSON object with string values.').first()).toBeVisible()
    }

    const save = page.getByRole('button', { name: 'Save', exact: true }).first()
    await save.click()
    await expect(raw).toHaveValue('{')
    expect((await getWebhookDetail(request, token, webhook.id)).customHeaders).toEqual(original)

    await raw.fill('{"X-Source":"corrected"}')
    await builder.click()
    await expect(field.getByRole('combobox')).toHaveCount(0)
    const value = field.getByRole('textbox').last()
    await expect(value).toHaveValue('corrected')
    await value.fill('edited')
    await field.getByRole('button', { name: 'Raw JSON' }).click()
    const edited = { 'X-Source': 'edited' }
    await expect(raw).toHaveValue(JSON.stringify(edited, null, 2))

    const update = page.waitForResponse(response =>
      response.request().method() === 'PUT' && new URL(response.url()).pathname === `/api/webhooks/${webhook.id}`,
    )
    await save.click()
    expect((await update).ok()).toBe(true)
    expect((await getWebhookDetail(request, token, webhook.id)).customHeaders).toEqual(edited)
  } finally {
    await deleteWebhookIfExists(request, token, webhook.id)
  }
})
