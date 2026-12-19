import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  BASE_URL,
  ENTITY_TYPE,
  INTEGRATION_ID,
  csvFilePart,
  previewUpload,
  readJson,
  startImport,
  syncExcelHeaders,
  uniqueSuffix,
  uploadMultipart,
  type JsonRecord,
} from './helpers/syncExcel'

const TEST_APP_ROOT = process.env.OM_TEST_APP_ROOT?.trim()
const APP_ROOT = TEST_APP_ROOT
  ? path.resolve(TEST_APP_ROOT)
  : path.resolve(process.cwd(), 'apps/mercato')
const DATA_SYNC_IMPORT_QUEUE = 'data-sync-import'
const EVENTS_QUEUE = 'events'

if (!TEST_APP_ROOT) {
  loadEnv({ path: path.resolve(APP_ROOT, '.env') })
  process.env.QUEUE_BASE_DIR = path.resolve(APP_ROOT, '.mercato/queue')
}

async function listSyncExcelMappings(
  request: APIRequestContext,
  token: string,
): Promise<Array<{ id: string; mapping: Record<string, unknown> }>> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/data_sync/mappings?integrationId=${encodeURIComponent(INTEGRATION_ID)}&entityType=${encodeURIComponent(ENTITY_TYPE)}&pageSize=20`,
    { token },
  )
  if (response.status() === 404) return []
  expect(response.status()).toBe(200)
  const body = await readJson(response)
  const items = Array.isArray(body.items) ? body.items as JsonRecord[] : []
  return items
    .map((item) => ({
      id: String(item.id ?? ''),
      mapping: item.mapping && typeof item.mapping === 'object' ? item.mapping as Record<string, unknown> : {},
    }))
    .filter((item) => item.id.length > 0)
}

async function restoreSyncExcelMapping(
  request: APIRequestContext,
  token: string,
  previous: { id: string; mapping: Record<string, unknown> } | null,
): Promise<void> {
  const current = await listSyncExcelMappings(request, token)
  const currentItem = current[0] ?? null
  if (previous) {
    if (currentItem?.id === previous.id) {
      await apiRequest(request, 'PUT', `/api/data_sync/mappings/${encodeURIComponent(previous.id)}`, {
        token,
        data: { mapping: previous.mapping },
      })
      return
    }
    await apiRequest(request, 'POST', '/api/data_sync/mappings', {
      token,
      data: { integrationId: INTEGRATION_ID, entityType: ENTITY_TYPE, mapping: previous.mapping },
    })
    return
  }
  if (currentItem) {
    await apiRequest(request, 'DELETE', `/api/data_sync/mappings/${encodeURIComponent(currentItem.id)}`, { token }).catch(() => undefined)
  }
}

async function waitForCompletedRun(request: APIRequestContext, token: string, runId: string): Promise<void> {
  const deadline = Date.now() + 90_000
  let lastBody: JsonRecord = {}
  while (Date.now() < deadline) {
    const response = await apiRequest(request, 'GET', `/api/data_sync/runs/${encodeURIComponent(runId)}`, { token })
    expect(response.status()).toBe(200)
    lastBody = await readJson(response)
    const status = String(lastBody.status ?? '')
    if (status === 'completed') {
      await drainIntegrationQueue(EVENTS_QUEUE, { appRoot: APP_ROOT })
      return
    }
    if (status === 'failed' || status === 'cancelled') {
      throw new Error(`Sync run ${runId} finished with ${status}: ${JSON.stringify(lastBody)}`)
    }
    await drainIntegrationQueue(DATA_SYNC_IMPORT_QUEUE, { appRoot: APP_ROOT })
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Timed out waiting for sync run ${runId}: ${JSON.stringify(lastBody)}`)
}

/**
 * TC-SX-010: Duplicate CSV headers resolve by column position across upload, preview, validation, and import.
 */
test.describe('TC-SX-010: sync_excel duplicate CSV headers', () => {
  test('preserves positional sample values, rejects ambiguous legacy mappings before writing, and imports the selected duplicate column', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = uniqueSuffix()
    const firstEmail = `first-${suffix}@example.test`
    const secondEmail = `second-${suffix}@example.test`
    const displayName = `Ada Duplicate ${suffix}`
    const csv = [
      'Id,Lead Name,Email,Email',
      `sx-dup-${suffix},${displayName},${firstEmail},${secondEmail}`,
    ].join('\n')

    const previousMapping = (await listSyncExcelMappings(request, token))[0] ?? null
    let runId: string | null = null
    let createdPersonId: string | null = null

    try {
      const uploadResponse = await uploadMultipart(request, token, {
        entityType: ENTITY_TYPE,
        file: csvFilePart({ name: `dup-${suffix}.csv`, content: csv }),
      })
      expect(uploadResponse.status()).toBe(200)
      const uploadBody = await readJson(uploadResponse)
      const uploadId = String(uploadBody.uploadId ?? '')
      expect(uploadId).toBeTruthy()
      expect(uploadBody.headers).toEqual(['Id', 'Lead Name', 'Email', 'Email'])
      expect(uploadBody.sampleRowValues).toEqual([
        [`sx-dup-${suffix}`, displayName, firstEmail, secondEmail],
      ])
      expect(uploadBody.sampleRows).toEqual([{ Id: `sx-dup-${suffix}`, 'Lead Name': displayName }])

      const previewResponse = await previewUpload(request, token, { uploadId, entityType: ENTITY_TYPE })
      expect(previewResponse.status()).toBe(200)
      const previewBody = await readJson(previewResponse)
      expect(previewBody.sampleRowValues).toEqual([
        [`sx-dup-${suffix}`, displayName, firstEmail, secondEmail],
      ])

      const ambiguousImportResponse = await startImport(request, token, {
        uploadId,
        entityType: ENTITY_TYPE,
        mapping: {
          entityType: ENTITY_TYPE,
          matchStrategy: 'email',
          matchField: 'person.primaryEmail',
          fields: [
            { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
            { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          ],
          unmappedColumns: ['Id'],
        },
      })
      expect(ambiguousImportResponse.status()).toBe(422)
      const errorBody = await readJson(ambiguousImportResponse)
      expect(String(errorBody.error ?? '')).toContain('columns 3, 4')
      expect(errorBody.conflicts).toEqual([
        expect.objectContaining({
          externalField: 'Email',
          positions: [3, 4],
          columnIndices: [2, 3],
          reason: 'ambiguous_header',
        }),
      ])

      // Select the FIRST duplicate Email column (index 2) and leave the second (index 3) unmapped.
      const importResponse = await startImport(request, token, {
        uploadId,
        entityType: ENTITY_TYPE,
        mapping: {
          entityType: ENTITY_TYPE,
          matchStrategy: 'externalId',
          matchField: 'person.externalId',
          fields: [
            { externalField: 'Id', externalColumnIndex: 0, localField: 'person.externalId', mappingKind: 'external_id', dedupeRole: 'primary' },
            { externalField: 'Lead Name', externalColumnIndex: 1, localField: 'person.displayName', mappingKind: 'core' },
            { externalField: 'Email', externalColumnIndex: 2, localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          ],
          unmappedColumns: ['Email'],
          unmappedColumnIndices: [3],
        },
      })
      expect(importResponse.status()).toBe(201)
      runId = String((await readJson(importResponse)).runId ?? '')
      expect(runId).toBeTruthy()
      await waitForCompletedRun(request, token, runId)

      const listResponse = await request.get(
        `${BASE_URL}/api/customers/people?search=${encodeURIComponent(displayName)}&pageSize=20`,
        { headers: syncExcelHeaders(token) },
      )
      expect(listResponse.status()).toBe(200)
      const listBody = await readJson(listResponse)
      const items = Array.isArray(listBody.items) ? listBody.items as JsonRecord[] : []
      const created = items.find((item) => item.display_name === displayName || item.displayName === displayName)
      expect(created).toBeTruthy()
      createdPersonId = String(created?.id ?? '')
      expect(createdPersonId).toMatch(/^[0-9a-f-]{36}$/i)

      const detailResponse = await request.get(
        `${BASE_URL}/api/customers/people/${encodeURIComponent(createdPersonId)}`,
        { headers: syncExcelHeaders(token) },
      )
      expect(detailResponse.status()).toBe(200)
      const detailBody = await readJson(detailResponse)
      const person = (detailBody.person ?? {}) as JsonRecord
      expect(person.primaryEmail).toBe(firstEmail)
      expect(person.primaryEmail).not.toBe(secondEmail)
    } finally {
      if (runId) {
        await apiRequest(request, 'POST', `/api/data_sync/runs/${encodeURIComponent(runId)}/cancel`, { token }).catch(() => undefined)
      }
      if (!createdPersonId && runId) {
        const fallbackList = await request.get(
          `${BASE_URL}/api/customers/people?search=${encodeURIComponent(displayName)}&pageSize=20`,
          { headers: syncExcelHeaders(token) },
        ).catch(() => null)
        if (fallbackList?.ok()) {
          const fallbackBody = await readJson(fallbackList).catch(() => ({} as JsonRecord))
          const fallbackItems = Array.isArray(fallbackBody.items) ? fallbackBody.items as JsonRecord[] : []
          const match = fallbackItems.find((item) => item.display_name === displayName || item.displayName === displayName)
          if (match?.id) createdPersonId = String(match.id)
        }
      }
      if (createdPersonId) {
        await deleteEntityIfExists(request, token, '/api/customers/people', createdPersonId)
      }
      await restoreSyncExcelMapping(request, token, previousMapping).catch(() => undefined)
    }
  })
})
