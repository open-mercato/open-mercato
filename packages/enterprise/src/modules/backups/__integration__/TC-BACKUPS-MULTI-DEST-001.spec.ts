import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { asValue, createContainer } from 'awilix'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { resolveIntegrationDatabaseUrl, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { ScheduledJob, SchedulerService } from '@open-mercato/scheduler'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { BackupRun } from '@open-mercato/enterprise/modules/backups/data/entities'
import {
  closeBackupConfigDrivers,
  computeAggregateFreshnessState,
  resolveBackupConfig,
} from '@open-mercato/enterprise/modules/backups/lib/config'
import { generateX25519Identity, identityToRecipient } from '@open-mercato/enterprise/modules/backups/lib/engine/crypto'
import { executeBackupRetention } from '@open-mercato/enterprise/modules/backups/lib/retentionService'
import {
  listBackupSchedules,
  readBackupScheduleBindings,
  saveBackupSchedules,
} from '@open-mercato/enterprise/modules/backups/lib/scheduleService'

type MultiDestStatusBody = {
  configured: boolean
  multiDestination?: boolean
  defaultDestinationId?: string | null
  freshnessState: string
  destinations?: Array<{
    id: string
    label: string
    providerId: string | null
    mode: 'local' | 'remote' | null
    configured: boolean
    missing: string[]
    freshnessState: string
    isDefault: boolean
    activeRunId: string | null
    pendingRunId: string | null
    scheduleCount: number
  }>
  queuedRuns?: Array<{ id: string; storageDestinationId: string | null }>
}

type ScheduleListBody = {
  schedulerAvailable: boolean
  schedules: Array<{
    id: string
    label: string | null
    destinationId: string | null
    enabled: boolean
    preset: 'daily' | 'twice_daily' | 'weekly' | 'custom'
    cron: string
    timezone: string
    verifyAfter: boolean
    updatedAt: string | null
    destinationMissing?: boolean
    destinationConfigured?: boolean
  }>
}

test.describe('TC-BACKUPS-MULTI-DEST-001: multi-destination backups & per-destination scheduling', () => {
  test('persists per-destination schedules, fail-closed aggregate freshness, and independent retention protection in PostgreSQL', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'om-multi-dest-pg-'))
    const schema = `backup_multi_dest_${randomUUID().replaceAll('-', '')}`
    let orm: MikroORM | null = null
    let config: Awaited<ReturnType<typeof resolveBackupConfig>> | null = null
    try {
      const localDir = join(workDir, 'local-disk')
      const archiveDir = join(workDir, 'archive-disk')
      const workspaceDir = join(workDir, 'workspace')
      const recipientsPath = join(workDir, 'recipients.txt')
      const identity = await generateX25519Identity()
      await chmod(workDir, 0o700)
      await mkdir(localDir, { recursive: true, mode: 0o700 })
      await mkdir(archiveDir, { recursive: true, mode: 0o700 })
      await mkdir(workspaceDir, { recursive: true, mode: 0o700 })
      await writeFile(recipientsPath, `${await identityToRecipient(identity)}\n`, { mode: 0o600 })
      await chmod(recipientsPath, 0o600)

      const initializedOrm = await MikroORM.init({
        clientUrl: resolveIntegrationDatabaseUrl(),
        entities: [BackupRun, ScheduledJob],
        metadataProvider: ReflectMetadataProvider,
        schema,
        driverOptions: { options: `-c search_path=${schema}` },
      })
      orm = initializedOrm

      const env: NodeJS.ProcessEnv = {
        DATABASE_URL: resolveIntegrationDatabaseUrl(),
        OM_BACKUP_SOURCE_SERVICE: 'mercato',
        OM_BACKUP_DESTINATIONS: 'local-disk,archive-disk,offsite-broken',
        OM_BACKUP_DEFAULT_DESTINATION: 'local-disk',
        OM_BACKUP_RECIPIENTS_FILE: recipientsPath,
        OM_BACKUP_WORKSPACE: workspaceDir,
        OM_BACKUP_DEST_LOCAL_DISK_PROVIDER: 'open-mercato/directory',
        OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR: localDir,
        OM_BACKUP_DEST_LOCAL_DISK_LABEL: 'Local Disk',
        OM_BACKUP_DEST_LOCAL_DISK_RETENTION_DAYS: '7',
        OM_BACKUP_DEST_ARCHIVE_DISK_PROVIDER: 'open-mercato/directory',
        OM_BACKUP_DEST_ARCHIVE_DISK_OUTPUT_DIR: archiveDir,
        OM_BACKUP_DEST_ARCHIVE_DISK_LABEL: 'Archive Disk',
        OM_BACKUP_DEST_ARCHIVE_DISK_RETENTION_DAYS: '30',
        OM_BACKUP_DEST_OFFSITE_BROKEN_PROVIDER: 'open-mercato/directory',
        OM_BACKUP_DEST_OFFSITE_BROKEN_LABEL: 'Offsite Broken',
        // Intentionally omit OM_BACKUP_DEST_OFFSITE_BROKEN_OUTPUT_DIR to simulate broken/incomplete destination
      }

      config = await resolveBackupConfig(env)
      await initializedOrm.schema.create()

      // 1. Multi-destination config isolation: valid destinations remain configured while broken one is isolated
      expect(config.multiDestination).toBe(true)
      expect(config.configured).toBe(true)
      expect(config.destinations).toHaveLength(3)
      const localDest = config.destinations.find((d) => d.id === 'local-disk')
      const archiveDest = config.destinations.find((d) => d.id === 'archive-disk')
      const brokenDest = config.destinations.find((d) => d.id === 'offsite-broken')
      expect(localDest?.configured).toBe(true)
      expect(archiveDest?.configured).toBe(true)
      expect(brokenDest?.configured).toBe(false)
      expect(brokenDest?.missing).toContain('OM_BACKUP_DEST_OFFSITE_BROKEN_OUTPUT_DIR')
      expect(localDest?.fingerprint).not.toBe(archiveDest?.fingerprint)

      // 2. Real PostgreSQL SchedulerService: save two independent per-destination schedules
      const scheduler = new SchedulerService(() => initializedOrm.em.fork())
      const container = createContainer().register({
        em: asValue(orm.em.fork()),
        schedulerService: asValue(scheduler),
      })

      // 2a. Enabling a schedule targeting an unconfigured destination is rejected
      const rejectedSave = await saveBackupSchedules(
        container,
        [
          {
            label: 'Broken Target',
            destinationId: 'offsite-broken',
            enabled: true,
            preset: 'daily',
            cron: '0 2 * * *',
            timezone: 'UTC',
            verifyAfter: true,
          },
        ],
        config,
        [],
      )
      expect(rejectedSave.ok).toBe(false)

      // 2b. Saving two independent enabled schedules for configured destinations succeeds
      const saveResult = await saveBackupSchedules(
        container,
        [
          {
            label: 'Twice-Daily Local',
            destinationId: 'local-disk',
            enabled: true,
            preset: 'twice_daily',
            cron: '0 2,14 * * *',
            timezone: 'UTC',
            verifyAfter: false,
          },
          {
            label: 'Nightly Archive',
            destinationId: 'archive-disk',
            enabled: true,
            preset: 'daily',
            cron: '0 2 * * *',
            timezone: 'UTC',
            verifyAfter: true,
          },
        ],
        config,
        [],
      )
      expect(saveResult.ok).toBe(true)
      const listed = await listBackupSchedules(container, config)
      expect(listed.schedules).toHaveLength(2)
      expect(listed.schedules.find((s) => s.destinationId === 'local-disk')).toMatchObject({
        enabled: true,
        destinationConfigured: true,
        destinationMissing: false,
      })
      expect(listed.schedules.find((s) => s.destinationId === 'archive-disk')).toMatchObject({
        enabled: true,
        destinationConfigured: true,
        destinationMissing: false,
      })

      // 3. Aggregate freshness MUST be stale (never ok) when local is ok but an enabled schedule targets a broken or removed destination
      const { schedulerAvailable, bindings } = await readBackupScheduleBindings(container)
      expect(schedulerAvailable).toBe(true)
      const monitoredDestinationIds = bindings
        .filter((b) => b.enabled && b.explicitDestinationId)
        .map((b) => b.explicitDestinationId!)
      expect(monitoredDestinationIds).toEqual(expect.arrayContaining(['local-disk', 'archive-disk']))

      const aggregateWithBrokenScheduled = computeAggregateFreshnessState({
        multiDestination: true,
        monitoredDestinationIds,
        destinationsById: new Map([
          ['local-disk', { configured: true, freshnessState: 'ok', hasCompleted: true }],
          ['archive-disk', { configured: false, freshnessState: 'never', hasCompleted: false }],
        ]),
      })
      expect(aggregateWithBrokenScheduled).toBe('stale')

      // Simulate archive-disk being removed from OM_BACKUP_DESTINATIONS while its enabled schedule still exists
      const aggregateWithRemovedScheduled = computeAggregateFreshnessState({
        multiDestination: true,
        monitoredDestinationIds,
        destinationsById: new Map([
          ['local-disk', { configured: true, freshnessState: 'ok', hasCompleted: true }],
        ]),
      })
      expect(aggregateWithRemovedScheduled).toBe('stale')

      // 4. Independent per-destination retention safety floor
      const em = orm.em.fork()
      const now = Date.now()
      const oldMs = now - 60 * 24 * 60 * 60 * 1000 // 60 days old (exceeds both 7d and 30d retention)
      const localNewestId = randomUUID()
      const localExpiredId = randomUUID()
      const archiveNewestId = randomUUID()

      await mkdir(join(localDir, 'local-newest'), { recursive: true })
      await mkdir(join(localDir, 'local-expired'), { recursive: true })
      await mkdir(join(archiveDir, 'archive-newest'), { recursive: true })
      await writeFile(join(localDir, 'local-newest', 'manifest.json'), '{"state":"complete"}')
      await writeFile(join(localDir, 'local-expired', 'manifest.json'), '{"state":"complete"}')
      await writeFile(join(archiveDir, 'archive-newest', 'manifest.json'), '{"state":"complete"}')

      for (const seed of [
        {
          id: localNewestId,
          dest: localDest!,
          prefix: 'local-newest',
          finishedAt: new Date(oldMs + 10_000),
        },
        {
          id: localExpiredId,
          dest: localDest!,
          prefix: 'local-expired',
          finishedAt: new Date(oldMs),
        },
        {
          id: archiveNewestId,
          dest: archiveDest!,
          prefix: 'archive-newest',
          finishedAt: new Date(oldMs),
        },
      ]) {
        const row = em.create(BackupRun, {
          id: seed.id,
          status: 'completed',
          trigger: 'manual',
          storageProviderId: seed.dest.providerId,
          storageDestinationId: seed.dest.id,
          storageTargetFingerprint: seed.dest.fingerprint,
          storagePrefix: seed.prefix,
          finishedAt: seed.finishedAt,
          retentionExpiresAt: new Date(seed.finishedAt.getTime() + 7 * 24 * 60 * 60 * 1000),
          createdAt: seed.finishedAt,
          updatedAt: seed.finishedAt,
          resumable: false,
          verifyStatus: 'none',
        })
        em.persist(row)
      }
      await em.flush()

      const retention = await executeBackupRetention(container, { env, now: new Date(now) })
      expect(retention.skippedUnconfigured).toBe(false)
      expect(retention.expired).toBe(1)
      expect(retention.protectedRunIds).toMatchObject({
        'local-disk': localNewestId,
        'archive-disk': archiveNewestId,
      })
      const expiredRow = await orm.em.fork().findOne(BackupRun, { id: localExpiredId })
      expect(expiredRow?.status).toBe('expired')
      const pathExists = async (targetPath: string) => {
        try {
          await access(targetPath)
          return true
        } catch {
          return false
        }
      }
      expect(await pathExists(join(localDir, 'local-newest', 'manifest.json'))).toBe(true)
      expect(await pathExists(join(localDir, 'local-expired'))).toBe(false)
      expect(await pathExists(join(archiveDir, 'archive-newest', 'manifest.json'))).toBe(true)
    } finally {
      await closeBackupConfigDrivers(config)
      if (orm) {
        try {
          await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
        } finally {
          await orm.close(true)
        }
      }
      await rm(workDir, { recursive: true, force: true })
    }
  })

  test('renders multi-destination UI, manages per-destination schedules, queues multi-destination runs, and filters history', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'superadmin')
    const statusRes = await apiRequest(request, 'GET', '/api/backups/status', { token })
    expect(statusRes.status()).toBe(200)
    const status = await readJsonSafe<MultiDestStatusBody>(statusRes)
    const destinations = status?.destinations ?? []
    test.skip(
      process.env.OM_BACKUPS_INTEGRATION_FIXTURE !== '1' && !status?.multiDestination,
      'Run run-configured-fixture.sh --multi-destination for the isolated two-directory server',
    )
    expect(status?.multiDestination).toBe(true)
    const configuredDestinations = destinations.filter((d) => d.configured)
    expect(configuredDestinations.length).toBeGreaterThanOrEqual(2)

    // Snapshot original schedules so teardown always restores clean state
    const originalSchedulesRes = await apiRequest(request, 'GET', '/api/backups/schedules', { token })
    expect(originalSchedulesRes.status()).toBe(200)
    const originalSchedulesBody = await readJsonSafe<ScheduleListBody>(originalSchedulesRes)
    const originalSchedules = originalSchedulesBody?.schedules ?? []

    const createdRunIds: string[] = []
    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })

    try {
      await login(page, 'superadmin')
      await page.goto('/backend/config/backups', { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('backups-page')).toBeVisible()
      await expect(page.getByTestId('backups-kpi-row')).toBeVisible()
      await expect(page.getByTestId('backups-destinations-grid')).toBeVisible()
      await expect(page.getByTestId('backups-custody-bar')).toBeVisible()
      await expect(page.getByTestId('backups-schedules-panel')).toBeVisible()

      for (const dest of destinations) {
        await expect(page.getByTestId(`backups-destination-card-${dest.id}`)).toBeVisible()
      }

      // Create two independent per-destination schedules via BackupScheduleDialog
      const [firstDest, secondDest] = configuredDestinations
      if (process.env.OM_BACKUPS_INTEGRATION_FIXTURE === '1') expect(originalSchedulesBody?.schedulerAvailable).toBe(true)
      if (originalSchedulesBody?.schedulerAvailable) {
        for (const [dest, label] of [
          [firstDest, `QA Hourly ${firstDest.id}`],
          [secondDest, `QA Daily ${secondDest.id}`],
        ] as const) {
          await page.getByTestId('backups-add-schedule-button').click()
          await expect(page.getByTestId('backups-schedule-dialog')).toBeVisible()
          await page.getByTestId('backups-schedule-destination-select').click()
          await page.getByTestId(`backups-schedule-destination-option-${dest.id}`).click()
          await page.getByTestId('backups-schedule-label-input').fill(label)
          const savePromise = page.waitForResponse(
            (res) => new URL(res.url()).pathname === '/api/backups/schedules' && res.request().method() === 'PUT',
          )
          await page.getByTestId('backups-schedule-dialog-save').click()
          const saveRes = await savePromise
          expect(saveRes.status()).toBe(200)
          await expect(page.getByTestId('backups-schedule-dialog')).toBeHidden()
        }

        await expect(page.getByTestId('backups-schedules-panel')).toContainText(`QA Hourly ${firstDest.id}`)
        await expect(page.getByTestId('backups-schedules-panel')).toContainText(`QA Daily ${secondDest.id}`)
      }

      // Open Run Now dialog, select both configured destinations, verify FIFO alert renders, and queue
      await page.getByTestId('backups-run-now-button').click()
      await expect(page.getByTestId('backups-run-now-dialog')).toBeVisible()
      const firstCheckbox = page.getByTestId(`backups-run-now-dest-${firstDest.id}`)
      const secondCheckbox = page.getByTestId(`backups-run-now-dest-${secondDest.id}`)
      if (!(await firstCheckbox.isChecked())) await firstCheckbox.click()
      if (!(await secondCheckbox.isChecked())) await secondCheckbox.click()
      await expect(page.getByTestId('backups-run-now-fifo-alert')).toBeVisible()

      const runLabel = `QA Multi-Dest ${randomUUID().slice(0, 8)}`
      await page.locator('#backup-run-label').fill(runLabel)
      const postPromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/backups/runs' && res.request().method() === 'POST',
      )
      await page.getByTestId('backups-run-now-confirm').click()
      const postRes = await postPromise
      expect(postRes.status()).toBe(202)
      const postBody = (await postRes.json()) as { runs?: Array<{ runId: string; destinationId: string }> }
      expect(postBody.runs?.length).toBe(2)
      for (const item of postBody.runs ?? []) createdRunIds.push(item.runId)

      // Filter history by destination and verify --destination <id> CLI restore snippet
      await page.getByTestId(`backups-history-filter-${secondDest.id}`).click()
      await expect(page.getByTestId('backups-restore-hint')).toContainText(`--destination ${secondDest.id}`)
      await page.getByTestId('backups-history-filter-all').click()

      // Verify zero secret material appears in the rendered DOM
      const bodyText = await page.locator('body').innerText()
      expect(bodyText).not.toContain('AGE-SECRET-KEY-')
      expect(bodyText).not.toContain('BEGIN OPENSSH PRIVATE KEY')
      expect(bodyText).not.toContain('SECRET_ACCESS_KEY=')
      expect(pageErrors).toEqual([])
      expect(consoleErrors).toEqual([])
    } finally {
      // Restore schedules to pre-test snapshot
      if (originalSchedulesBody?.schedulerAvailable) {
        const currentRes = await apiRequest(request, 'GET', '/api/backups/schedules', { token })
        const currentBody = await readJsonSafe<ScheduleListBody>(currentRes)
        const expectedVersions = (currentBody?.schedules ?? []).map((s) => ({
          id: s.id,
          updatedAt: s.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        }))
        await apiRequest(request, 'PUT', '/api/backups/schedules', {
          token,
          data: {
            schedules: originalSchedules.map((s) => ({
              id: s.id,
              label: s.label,
              ...(s.destinationId ? { destinationId: s.destinationId } : {}),
              enabled: s.enabled,
              preset: s.preset,
              cron: s.cron,
              timezone: s.timezone,
              verifyAfter: s.verifyAfter,
            })),
            expectedVersions,
          },
        })
      }
      // Clean up test runs created in DB
      if (createdRunIds.length > 0) {
        await withClient((client) =>
          client.query('delete from backup_runs where id = any($1::uuid[])', [createdRunIds]),
        )
      }
    }
  })
})
