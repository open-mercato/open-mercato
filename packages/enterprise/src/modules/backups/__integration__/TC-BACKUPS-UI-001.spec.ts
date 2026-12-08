import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { resolveBackupConfig } from '../lib/config'
import { createBackupArtifactStorage } from '../lib/storage'

type StatusBody = { configured: boolean }

test.describe('TC-BACKUPS-UI-001: superadmin encrypted backup run and completion', () => {
  test('completes and verifies an encrypted backup through the UI and queue', async ({ page, request }) => {
    test.skip(process.env.OM_BACKUPS_INTEGRATION_FIXTURE !== '1', 'Requires an isolated app, source database, directory target, and test age identity')
    const token = await getAuthToken(request, 'superadmin')
    const statusRes = await apiRequest(request, 'GET', '/api/backups/status', { token })
    expect(statusRes.status()).toBe(200)
    const status = await readJsonSafe<StatusBody>(statusRes)
    expect(status?.configured).toBe(true)

    const config = await resolveBackupConfig()
    if (!config.target || config.target.kind !== 'directory' || !config.identityFile) {
      throw new Error('[internal] Configure the same isolated directory target and test identity in the app and test runner')
    }
    const storage = createBackupArtifactStorage(config.target)
    const runIds: string[] = []
    const enqueue = async (label: string) => {
      await page.getByTestId('backups-run-now-button').click()
      await expect(page.getByTestId('backups-run-now-dialog')).toBeVisible()
      await page.locator('#backup-run-label').fill(label)
      const pendingResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/backups/runs' && response.request().method() === 'POST',
      )
      await page.getByTestId('backups-run-now-confirm').click()
      const response = await pendingResponse
      expect(response.status()).toBe(202)
      const { runId } = (await response.json()) as { runId: string }
      runIds.push(runId)
      await drainIntegrationQueue('backups-run')
      await expect.poll(async () => {
        const response = await apiRequest(request, 'GET', `/api/backups/runs/${runId}`, { token })
        const detail = await readJsonSafe<{ run?: { status?: string } }>(response)
        return detail?.run?.status ?? 'missing'
      }).toBe('completed')
      return runId
    }

    try {
      await login(page, 'superadmin')
      await page.goto('/backend/config/backups', { waitUntil: 'domcontentloaded' })
      const label = `QA UI Backup ${randomUUID().slice(0, 8)}`
      const runId = await enqueue(label)
      const runPath = `/api/backups/runs/${runId}`
      const manifestResponse = await apiRequest(request, 'GET', `${runPath}/manifest?download=1`, { token })
      expect(manifestResponse.status()).toBe(200)
      expect(manifestResponse.headers()['content-disposition']).toContain(`backup-${runId}-manifest.json`)
      expect(await readJsonSafe(manifestResponse)).toMatchObject({
        state: 'complete',
        encryption: { mode: 'age-v1' },
        chunkCount: expect.any(Number),
      })
      const verification = await apiRequest(request, 'POST', `${runPath}/verify`, { token })
      expect(verification.status()).toBe(202)
      await drainIntegrationQueue('backups-verify')
      await expect.poll(async () => {
        const response = await apiRequest(request, 'GET', runPath, { token })
        const detail = await readJsonSafe<{ run?: { verifyStatus?: string } }>(response)
        return detail?.run?.verifyStatus
      }).toBe('passed')
      const resume = await apiRequest(request, 'POST', `${runPath}/resume`, { token })
      expect(resume.status()).toBe(409)
      expect(await readJsonSafe(resume)).toMatchObject({ code: 'not_resumable' })
      await expect(page.getByTestId('backups-history-section')).toContainText(label)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await enqueue(`QA Newer Backup ${randomUUID().slice(0, 8)}`)
      const deletion = await apiRequest(request, 'DELETE', runPath, { token })
      expect(deletion.status()).toBe(200)
      const missing = await apiRequest(request, 'GET', `${runPath}/manifest`, { token })
      expect(missing.status()).toBe(404)
    } finally {
      for (const id of runIds) {
        const result = await withClient((client) =>
          client.query<{ storage_prefix: string | null }>('select storage_prefix from backup_runs where id = $1', [id]),
        )
        const prefix = result.rows[0]?.storage_prefix
        if (prefix) await storage.deleteArtifact(prefix)
        await withClient((client) => client.query('delete from backup_runs where id = $1', [id]))
      }
    }
  })

  test('renders running and completed states from isolated ledger fixtures', async ({ page, request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const statusRes = await apiRequest(request, 'GET', '/api/backups/status', { token })
    expect(statusRes.status()).toBe(200)
    const status = await readJsonSafe<StatusBody>(statusRes)
    test.skip(Boolean(status?.configured), 'Ledger-only UI fixtures run on an unconfigured server')

    const createdRunIds: string[] = []
    try {
      await login(page, 'superadmin')
      await page.goto('/backend/config/backups', { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('backups-page')).toBeVisible()
      await expect(page.getByTestId('backups-kpi-row')).toBeVisible()

      const runId = randomUUID()
      const engineBackupId = randomUUID()
      createdRunIds.push(runId)
      const label = `QA Fixture Backup ${runId.slice(0, 8)}`

      await withClient((client) =>
        client.query(
          `insert into backup_runs
            (id, status, trigger, label, engine_backup_id, started_at, last_heartbeat_at, recipient_set_fingerprint, consistency, engine_version, progress, resumable, verify_status, created_at, updated_at)
           values ($1, 'running', 'manual', $2, $3, now(), now(), $4, 'single-snapshot', '1', $5::jsonb, false, 'none', now(), now())`,
          [
            runId,
            label,
            engineBackupId,
            'a'.repeat(64),
            JSON.stringify({
              phase: 'encrypted',
              percent: 45,
              entitiesTotal: 4,
              entitiesDone: 1,
              entitiesQueued: 2,
              overallRowsDone: '3',
              overallRowsTotal: '10',
              overallRowsTotalExact: false,
              bytesDone: '1024',
              chunksDone: 2,
              runningEntities: [
                {
                  entityKey: 'e0002',
                  label: 'catalog · Product (catalog_products)',
                  status: 'running',
                  rowsDone: '2',
                  rowsTotal: '5',
                  rowsTotalExact: false,
                  bytesDone: '512',
                  chunksDone: 1,
                  percent: 40,
                  updatedAt: new Date().toISOString(),
                },
              ],
              recentCompleted: [
                {
                  entityKey: 'e0001',
                  label: 'core · Setting (settings)',
                  status: 'done',
                  rowsDone: '3',
                  rowsTotal: '3',
                  rowsTotalExact: true,
                  bytesDone: '512',
                  chunksDone: 1,
                  percent: 100,
                  updatedAt: new Date().toISOString(),
                },
              ],
              failedEntities: [],
              updatedAt: new Date().toISOString(),
            }),
          ],
        ),
      )

      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('backups-current-run-card')).toContainText(label)
      await expect(page.getByTestId('backups-current-run-card')).toContainText('catalog · Product')
      await expect(page.getByTestId('backups-current-run-card')).toContainText('2 queued')

      // 2. Transition run to completed + verified and verify Freshness KPI + History table + DELETE protection
      await withClient((client) =>
        client.query(
          `update backup_runs
             set status = 'completed',
                 finished_at = now(),
                 size_bytes = $2,
                 chunk_count = $3,
                 manifest_sha256 = $4,
                 storage_prefix = $5,
                 verify_status = 'passed',
                 verified_at = now(),
                 retention_expires_at = now() + interval '35 days',
                 updated_at = now()
           where id = $1`,
          [
            runId,
            '1024',
            2,
            'b'.repeat(64),
            engineBackupId,
          ],
        ),
      )

      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('backups-kpi-row')).toContainText('Fresh')
      await expect(page.getByTestId('backups-history-section')).toContainText(label)
      await expect(page.getByTestId('backups-history-section')).toContainText('single-snapshot')
      await expect(page.getByTestId('backups-history-section')).toContainText('Passed')

      // Newest completed backup cannot be deleted via API (409)
      const deleteNewest = await apiRequest(request, 'DELETE', `/api/backups/runs/${runId}`, { token })
      expect(deleteNewest.status()).toBe(409)
    } finally {
      for (const id of createdRunIds) {
        await withClient((client) => client.query('delete from backup_runs where id = $1', [id]))
      }
    }
  })
})
