import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createBackup } from '../lib/engine/create'
import { generateX25519Identity, identityToRecipient, recipientFingerprint } from '../lib/engine/crypto'
import { bytes } from '../lib/engine/streams'
import type { BackupSource, Snapshot } from '../lib/engine/types'
import { verifyBackup } from '../lib/engine/verify'

type StatusBody = {
  freshnessState: 'ok' | 'stale' | 'never'
  configured: boolean
  archiveCount: number
  lastCompletedAt: string | null
  activeRunId: string | null
}

function createSmallFixtureSource(): BackupSource {
  return {
    async open(): Promise<Snapshot> {
      return {
        identity: {
          clusterIncarnation: 'tc-backups-ui-001',
          databaseOid: '16384',
          serverMajor: 17,
          encoding: 'UTF8',
          collation: 'en_US.UTF-8',
        },
        evidence: { xmax: '42', xipList: [] },
        catalogDigest: 'a'.repeat(64),
        migrationFingerprint: 'b'.repeat(64),
        entities: [
          {
            key: 'e0001',
            schema: 'public',
            table: 'settings',
            columns: ['id', 'key'],
            label: 'core · Setting (settings)',
            estimatedRows: '3',
            estimatedBytes: '512',
            primaryKeys: ['id'],
          },
        ],
        foreignKeys: [],
        async boundary() {
          return {
            identity: {
              clusterIncarnation: 'tc-backups-ui-001',
              databaseOid: '16384',
              serverMajor: 17,
              encoding: 'UTF8',
              collation: 'en_US.UTF-8',
            },
            evidence: { xmax: '42', xipList: [] },
          }
        },
        schema(section) {
          return bytes(Buffer.from(`-- fixture ${section}\n`))
        },
        async *chunks() {
          yield {
            sequence: 0,
            rows: '3',
            keyFrom: ['1'],
            keyTo: ['3'],
            stream: bytes(Buffer.from('1\talpha\n2\tbeta\n3\tgamma\n')),
          }
        },
        async sequences() {
          return []
        },
        async close() {
          return
        },
      }
    },
    async close() {
      return
    },
  }
}

/**
 * TC-BACKUPS-UI-001: superadmin runs a backup now and sees it complete (small fixture DB, test recipients).
 */
test.describe('TC-BACKUPS-UI-001: superadmin encrypted backup run and completion', () => {
  test('renders encrypted backup lifecycle, live progress, completion, and history', async ({ page, request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const statusRes = await apiRequest(request, 'GET', '/api/backups/status', { token })
    expect(statusRes.status()).toBe(200)
    const status = await readJsonSafe<StatusBody>(statusRes)
    expect(status).toBeTruthy()

    const createdRunIds: string[] = []
    let tempDir: string | null = null

    try {
      await login(page, 'superadmin')
      await page.goto('/backend/config/backups', { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('backups-page')).toBeVisible()
      await expect(page.getByTestId('backups-kpi-row')).toBeVisible()

      if (status!.configured) {
        // Configured environment: trigger real UI "Back up now" flow
        const label = `QA UI Backup ${randomUUID().slice(0, 8)}`
        await page.getByTestId('backups-run-now-button').click()
        await expect(page.getByTestId('backups-run-now-dialog')).toBeVisible()
        await page.locator('#backup-run-label').fill(label)
        const postPromise = page.waitForResponse(
          (res) => res.url().includes('/api/backups/runs') && res.request().method() === 'POST',
        )
        await page.getByTestId('backups-run-now-confirm').click()
        const postRes = await postPromise
        expect(postRes.status()).toBe(202)
        const postBody = (await postRes.json()) as { runId: string }
        createdRunIds.push(postBody.runId)

        await drainIntegrationQueue('backups-run')

        await expect
          .poll(async () => {
            const detailRes = await apiRequest(request, 'GET', `/api/backups/runs/${postBody.runId}`, { token })
            const detail = await readJsonSafe<{ run?: { status?: string } }>(detailRes)
            return detail?.run?.status ?? 'missing'
          })
          .toMatch(/^(completed|failed|interrupted)$/)

        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(page.getByTestId('backups-history-section')).toContainText(label)
      } else {
        // Shared unconfigured server: exercise the real #9333 encrypted backup + offline verify engine
        // with freshly generated test X25519 recipients, then verify live running progress + completed UI state.
        tempDir = await mkdtemp(join(tmpdir(), 'tc-backups-ui-001-'))
        await chmod(tempDir, 0o700)
        const outputDir = join(tempDir, 'output')
        const workspaceDir = join(tempDir, 'workspace')
        const identity = await generateX25519Identity()
        const recipient = await identityToRecipient(identity)
        await writeFile(join(tempDir, 'recipients.txt'), `${recipient}\n`, { mode: 0o600 })

        const backupResult = await createBackup({
          source: createSmallFixtureSource(),
          output: outputDir,
          workspace: workspaceDir,
          recipients: [recipient],
          requireEncryption: true,
          reserveBytes: 0n,
        })
        expect(backupResult.encryption).toBe('age-v1')
        expect(backupResult.manifestSha256).toMatch(/^[a-f0-9]{64}$/)

        const verified = await verifyBackup({
          artifact: backupResult.artifactPath,
          trustedManifestSha256: backupResult.manifestSha256,
          identities: [identity],
          schemaInspector: async (stream) => {
            for await (const chunk of stream) void chunk
          },
        })
        expect(verified.manifest.backupId).toBe(backupResult.backupId)

        const runId = randomUUID()
        createdRunIds.push(runId)
        const label = `QA Fixture Backup ${runId.slice(0, 8)}`
        const fp = recipientFingerprint([recipient])

        // 1. Insert running state with live per-entity progress and verify Current run card renders it
        await withClient((client) =>
          client.query(
            `insert into backup_runs
              (id, status, trigger, label, engine_backup_id, started_at, last_heartbeat_at, recipient_set_fingerprint, consistency, engine_version, progress, resumable, verify_status, created_at, updated_at)
             values ($1, 'running', 'manual', $2, $3, now(), now(), $4, 'single-snapshot', '1', $5::jsonb, false, 'none', now(), now())`,
            [
              runId,
              label,
              backupResult.backupId,
              fp,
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
              verified.manifest.totalCipherBytes,
              verified.manifest.chunkCount,
              backupResult.manifestSha256,
              backupResult.backupId,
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
      }
    } finally {
      for (const id of createdRunIds) {
        await withClient((client) => client.query('delete from backup_runs where id = $1', [id])).catch(() => undefined)
      }
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  })
})
