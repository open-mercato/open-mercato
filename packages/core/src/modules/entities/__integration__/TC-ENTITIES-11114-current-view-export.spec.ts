import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomEntity, createRecord, deleteCustomEntityIfExists, deleteRecordIfExists,
  expectUuid, saveFieldDefinitions, uniqueEntityId,
} from './helpers/entitiesApi'

export const integrationMeta = { dependsOnModules: ['perspectives'] }

test('TC-ENTITIES-11114: current-view CSV matches the saved record table', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const entityId = uniqueEntityId('view_export')
  const perspectivePath = `/api/perspectives/${encodeURIComponent(`data-table:entities.user.records.${entityId}`)}`
  let recordId: string | null = null
  let perspectiveId: string | null = null

  try {
    expect((await createCustomEntity(request, token, { entityId, label: 'Export inventory' })).ok()).toBe(true)
    expect((await saveFieldDefinitions(request, token, entityId, [
      { key: 'note', kind: 'text', configJson: { label: 'Note' } },
      { key: 'status', kind: 'text', configJson: { label: 'Status' } },
    ])).ok()).toBe(true)
    const record = await createRecord(request, token, entityId, { note: 'Hidden note', status: 'Ready' })
    expect(record.ok()).toBe(true)
    recordId = expectUuid((await readJsonSafe<{ item?: { recordId?: string } }>(record))?.item?.recordId, 'record ID')
    const view = await apiRequest(request, 'POST', perspectivePath, {
      token,
      data: {
        name: 'Export status', isDefault: true,
        settings: { columnVisibility: { id: true, note: false }, columnOrder: ['status', 'id', 'note'] },
      },
    })
    expect(view.ok()).toBe(true)
    perspectiveId = expectUuid((await readJsonSafe<{ perspective?: { id?: string } }>(view))?.perspective?.id, 'view ID')

    await login(page, 'admin')
    await page.goto(`/backend/entities/user/${encodeURIComponent(entityId)}/records`)
    const table = page.getByRole('table')
    const headers = table.getByRole('columnheader')
    const cells = table.getByRole('row').filter({ hasText: recordId }).getByRole('cell')
    await expect(table.getByRole('cell', { name: 'Ready', exact: true })).toBeVisible()
    await expect(table.getByRole('cell', { name: recordId, exact: true })).toBeVisible()
    await expect(table.getByRole('columnheader', { name: 'Note', exact: true })).toHaveCount(0)

    const expectCsvMatchesTable = async () => {
      const expectedHeader = (await headers.allInnerTexts()).slice(0, -1).join(',')
      const expectedRow = (await cells.allInnerTexts()).slice(0, -1).join(',')
      await page.getByRole('button', { name: 'Export', exact: true }).click()
      const downloadPromise = page.waitForEvent('download')
      await page.getByRole('menu').getByRole('button', { name: 'CSV', exact: true }).first().click()
      const download = await downloadPromise
      const downloadPath = await download.path()
      if (!downloadPath) throw new Error('[internal] CSV download has no local path')
      const csv = await readFile(downloadPath, 'utf8')
      expect(csv.trimEnd().split(/\r?\n/)).toEqual([expectedHeader, expectedRow])
    }
    await expectCsvMatchesTable()

    await page.getByRole('button', { name: 'Export status', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Export status', exact: true }).click()
    await expect(headers).toHaveText(['Status', 'ID', 'Actions'])
    await expect(cells.nth(0)).toHaveText('Ready')
    await expect(cells.nth(1)).toHaveText(recordId)
    await expectCsvMatchesTable()
  } finally {
    if (perspectiveId) await apiRequest(request, 'DELETE', `${perspectivePath}/${perspectiveId}`, { token })
    await deleteRecordIfExists(request, token, entityId, recordId)
    await deleteCustomEntityIfExists(request, token, entityId)
  }
})
