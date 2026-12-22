import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getCapturedOmEvents, installOmEventCollector } from '@open-mercato/core/helpers/integration/sseEventCollector'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { resolveBackupConfig } from '../lib/config'
import { createBackupArtifactStorage } from '../lib/storage'

type StatusBody = { configured: boolean }

function tokenTenantId(token: string): string | null {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { tenantId?: string }
  return payload.tenantId ?? null
}

async function cleanupRun(storage: ReturnType<typeof createBackupArtifactStorage>, id: string) {
  const result = await withClient((client) =>
    client.query<{ storage_prefix: string | null }>('select storage_prefix from backup_runs where id = $1', [id]),
  )
  const prefix = result.rows[0]?.storage_prefix
  if (prefix) await storage.deleteArtifact(prefix)
  await withClient((client) => client.query('delete from backup_runs where id = $1', [id]))
}

test.describe('TC-BACKUPS-UI-001: superadmin encrypted backup run and completion', () => {
  test('completes and verifies an encrypted backup through the UI and queue', async ({ baseURL, browser, page, request }) => {
    test.skip(process.env.OM_BACKUPS_INTEGRATION_FIXTURE !== '1', 'Requires an isolated app, source database, directory target, and test age identity')
    test.setTimeout(60_000)
    const token = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    expect(tokenTenantId(token)).toEqual(expect.any(String))
    expect(tokenTenantId(adminToken)).toBe(tokenTenantId(token))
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
    const adminContext = await browser.newContext({ baseURL })
    const adminPage = await adminContext.newPage()
    const waitForCompletedRun = async (runId: string) => {
      await drainIntegrationQueue('backups-run')
      await expect.poll(async () => {
        const response = await apiRequest(request, 'GET', `/api/backups/runs/${runId}`, { token })
        const detail = await readJsonSafe<{ run?: { status?: string } }>(response)
        return detail?.run?.status ?? 'missing'
      }).toBe('completed')
    }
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
      const { runId, progressJobId } = (await response.json()) as { runId: string; progressJobId: string | null }
      runIds.push(runId)
      expect(progressJobId).toBeNull()
      await waitForCompletedRun(runId)
      return runId
    }

    try {
      await login(adminPage, 'admin')
      await adminPage.goto('/backend', { waitUntil: 'domcontentloaded' })
      await login(page, 'superadmin')
      await page.goto('/backend/config/backups', { waitUntil: 'domcontentloaded' })
      for (const staffPage of [page, adminPage]) {
        await installOmEventCollector(staffPage)
        await staffPage.waitForFunction(
          () => (window as Window & { __omEventBridgeReady?: boolean }).__omEventBridgeReady === true,
        )
      }
      const label = `QA UI Backup ${randomUUID().slice(0, 8)}`
      const runId = await enqueue(label)
      await expect.poll(async () => (await getCapturedOmEvents(page)).some((event) =>
        event.id === 'backups.run.completed' && event.payload?.runId === runId,
      )).toBe(true)
      const adminEvents = await getCapturedOmEvents(adminPage)
      expect(adminEvents.some((event) => {
        if (event.id.startsWith('backups.')) return event.payload?.runId === runId
        return event.id.startsWith('progress.') && JSON.stringify(event.payload ?? {}).includes(runId)
      })).toBe(false)
      const runPath = `/api/backups/runs/${runId}`
      const manifestResponse = await apiRequest(request, 'GET', `${runPath}/manifest?download=1`, { token })
      expect(manifestResponse.status()).toBe(200)
      expect(manifestResponse.headers()['content-disposition']).toContain(`backup-${runId}-manifest.json`)
      const manifest = await readJsonSafe<{ chunkCount: number }>(manifestResponse)
      expect(manifest).toMatchObject({
        state: 'complete',
        encryption: { mode: 'age-v1' },
        chunkCount: expect.any(Number),
      })
      expect(manifest?.chunkCount).toBeGreaterThan(2)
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
      const replacement = await apiRequest(request, 'POST', '/api/backups/runs', { token, data: {} })
      expect(replacement.status()).toBe(202)
      const { runId: replacementId } = await replacement.json() as { runId: string }
      runIds.push(replacementId)
      await waitForCompletedRun(replacementId)
      const deletion = await apiRequest(request, 'DELETE', runPath, { token })
      expect(deletion.status()).toBe(200)
      const missing = await apiRequest(request, 'GET', `${runPath}/manifest`, { token })
      expect(missing.status()).toBe(404)
    } finally {
      await adminContext.close()
      for (const id of runIds) await cleanupRun(storage, id)
    }
  })

  test('resumes a failed native dump from its persisted worker checkpoint', async ({ request }) => {
    test.skip(process.env.OM_BACKUPS_INTEGRATION_FIXTURE !== '1', 'Requires the isolated backup fixture with a fault-controlled pg_dump')
    const config = await resolveBackupConfig()
    if (config.target?.kind !== 'directory' || !config.workspaceDir) {
      throw new Error('[internal] Configure the same isolated directory target and worker workspace in the app and test runner')
    }
    const token = await getAuthToken(request, 'superadmin')
    const failNextDump = join(config.workspaceDir, 'fail-next-post-data')
    const storage = createBackupArtifactStorage(config.target)
    let runId: string | undefined
    try {
      await writeFile(failNextDump, '', { flag: 'wx', mode: 0o600 })
      const started = await apiRequest(request, 'POST', '/api/backups/runs', { token, data: {} })
      expect(started.status()).toBe(202)
      runId = (await started.json() as { runId: string }).runId
      const runPath = `/api/backups/runs/${runId}`
      await drainIntegrationQueue('backups-run')
      const readRun = async () => readJsonSafe<{ run: { engineBackupId: string } }>(
        await apiRequest(request, 'GET', runPath, { token }),
      )
      await expect.poll(readRun).toMatchObject({
        run: {
          status: 'failed',
          errorCode: 'backup_native_failed',
          resumable: true,
          canResume: true,
          engineBackupId: expect.any(String),
        },
      })
      const failed = await readRun()
      const backupId = failed?.run.engineBackupId
      const resumed = await apiRequest(request, 'POST', `${runPath}/resume`, { token })
      expect(resumed.status()).toBe(202)
      await drainIntegrationQueue('backups-run')
      await expect.poll(readRun).toMatchObject({
        run: { status: 'completed', engineBackupId: backupId, resumable: false },
      })
      const manifest = await apiRequest(request, 'GET', `${runPath}/manifest`, { token })
      expect(manifest.status()).toBe(200)
      expect(await readJsonSafe(manifest)).toMatchObject({
        state: 'complete',
        backupId,
        encryption: { mode: 'age-v1' },
      })
      const verification = await apiRequest(request, 'POST', `${runPath}/verify`, { token })
      expect(verification.status()).toBe(202)
      await drainIntegrationQueue('backups-verify')
      await expect.poll(readRun).toMatchObject({ run: { verifyStatus: 'passed' } })
    } finally {
      await rm(failNextDump, { force: true })
      if (runId) await cleanupRun(storage, runId)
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
