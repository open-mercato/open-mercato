import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createCustomEntity, saveFieldDefinitions, uniqueEntityId } from './helpers/entitiesApi'

/**
 * TC-ENTITIES-11871: the records list filter for a multi-value text custom field
 * without options keeps a typed value and sends it as `cf_<key>In` (#11871).
 */
test.describe('TC-ENTITIES-11871: multi-text custom field filter accepts typed values', () => {
  test('a typed value becomes a tag and is applied as cf_labelsIn', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const entityId = uniqueEntityId('multi_text_filter')
    const records = [
      { recordId: randomUUID(), title: 'Alpha record', labels: ['alpha'] },
      { recordId: randomUUID(), title: 'Beta record', labels: ['beta'] },
    ]
    let entityCreated = false
    let fieldsCreated = false
    try {
      expect((await createCustomEntity(request, token, { entityId, label: 'QA multi-text filter' })).status()).toBe(200)
      entityCreated = true
      const fields = await saveFieldDefinitions(request, token, entityId, [
        { key: 'title', kind: 'text', configJson: { label: 'Title', formEditable: true, listVisible: true } },
        {
          key: 'labels',
          kind: 'text',
          configJson: { label: 'Labels', multi: true, input: 'tags', formEditable: true, filterable: true, listVisible: true },
        },
      ])
      expect(fields.status()).toBe(200)
      fieldsCreated = true
      for (const { recordId, title, labels } of records) {
        const record = await apiRequest(request, 'POST', '/api/entities/records', {
          token,
          data: { entityId, recordId, values: { title, labels } },
        })
        expect(record.ok()).toBe(true)
      }

      await login(page, 'admin')
      await page.goto(`/backend/entities/user/${encodeURIComponent(entityId)}/records`, { waitUntil: 'load' })
      await expect(page.getByText('Alpha record')).toBeVisible()
      await expect(page.getByText('Beta record')).toBeVisible()
      await page.getByRole('button', { name: 'Filters' }).first().click()

      const labelsFilter = page.getByRole('group', { name: 'Labels' })
      const input = labelsFilter.getByRole('textbox')
      await input.fill('alpha')
      await input.press('Enter')
      await expect(labelsFilter.getByText('alpha', { exact: true })).toBeVisible()
      await expect(input).toHaveValue('')

      const filteredRequest = page.waitForRequest((req) => {
        const url = new URL(req.url())
        return url.pathname === '/api/entities/records' && url.searchParams.get('cf_labelsIn') === 'alpha'
      })
      await page.getByRole('button', { name: 'Apply' }).first().click()
      await filteredRequest
      await expect(page.getByText('Beta record')).toHaveCount(0)
    } finally {
      if (entityCreated) {
        for (const { recordId } of records) {
          await apiRequest(request, 'DELETE', '/api/entities/records', { token, data: { entityId, recordId } })
        }
        if (fieldsCreated) {
          for (const key of ['title', 'labels']) {
            await apiRequest(request, 'DELETE', '/api/entities/definitions', { token, data: { entityId, key } })
          }
        }
        await apiRequest(request, 'DELETE', '/api/entities/entities', { token, data: { entityId } })
      }
    }
  })
})
