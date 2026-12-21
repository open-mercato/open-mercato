import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCustomEntity,
  deleteCustomEntityIfExists,
  deleteRecordIfExists,
  saveFieldDefinitions,
  uniqueEntityId,
} from './helpers/entitiesApi'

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
    try {
      expect((await createCustomEntity(request, token, { entityId, label: 'QA multi-text filter' })).status()).toBe(200)
      const fields = await saveFieldDefinitions(request, token, entityId, [
        { key: 'title', kind: 'text', configJson: { label: 'Title', formEditable: true, listVisible: true } },
        {
          key: 'labels',
          kind: 'text',
          configJson: { label: 'Labels', multi: true, input: 'tags', formEditable: true, filterable: true, listVisible: true },
        },
      ])
      expect(fields.status()).toBe(200)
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
      await Promise.allSettled([
        ...records.map(({ recordId }) => deleteRecordIfExists(request, token, entityId, recordId)),
        ...['title', 'labels'].map((key) =>
          apiRequest(request, 'DELETE', '/api/entities/definitions', { token, data: { entityId, key } }),
        ),
      ])
      await deleteCustomEntityIfExists(request, token, entityId)
    }
  })
})
