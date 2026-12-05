import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { cancelIfActive, createDictionary, createRun, deleteDictionary, tokenOrganizationId, waitForTerminal } from './helpers/dataExit'

/**
 * TC-DATAEXIT-001: superadmin runs an organization-scope encrypted data exit and downloads a part.
 */
test.describe('TC-DATAEXIT-001: organization data exit end to end', () => {
  test.describe.configure({ timeout: 180_000 })

  test('creates an encrypted organization run, completes it and streams part 1', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const organizationId = tokenOrganizationId(token)
    let runId: string | null = null
    let dictionaryId: string | null = null
    try {
      dictionaryId = await createDictionary(request, token, 'TC-DATAEXIT-001')
      const created = await createRun(request, token, {
        organizationId,
        mode: 'encrypted',
        includeFiles: false,
        moduleIds: ['dictionaries'],
      })
      expect(created.status).toBe(202)
      expect(created.body?.status).toBe('queued')
      runId = created.body?.runId ?? null
      expect(runId).toBeTruthy()

      await drainIntegrationQueue('data-exit-run')
      const detail = await waitForTerminal(request, token, runId as string)
      expect(detail.run.status).toBe('completed')
      expect(detail.run.totals.records).toBeGreaterThan(0)
      expect(detail.parts.length).toBeGreaterThan(0)
      expect(JSON.stringify(detail)).not.toContain('storageKey')

      const download = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/parts/1`, { token })
      expect(download.status()).toBe(200)
      expect(download.headers()['content-type']).toContain('application/zip')
      expect(download.headers()['content-disposition']).toContain(`data-exit-${runId}-part-0001.zip`)
      const bytes = await download.body()
      expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK')
    } finally {
      await cancelIfActive(request, token, runId)
      await deleteDictionary(request, token, dictionaryId)
    }
  })
})
