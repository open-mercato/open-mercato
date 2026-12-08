import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { asValue, createContainer } from 'awilix'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { BackupRun } from '@open-mercato/enterprise/modules/backups/data/entities'
import { generateX25519Identity, identityToRecipient } from '@open-mercato/enterprise/modules/backups/lib/engine/crypto'
import { executeBackupRun, reconcileStaleAndFindActiveRun } from '@open-mercato/enterprise/modules/backups/lib/runService'

test('PostgreSQL serializes duplicate claims and leaves terminal deliveries untouched', async () => {
  const schema = `backup_claim_${randomUUID().replaceAll('-', '')}`
  const orm = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [BackupRun],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema}` },
  })
  try {
    await orm.schema.create()
    const seeding = orm.em.fork()
    const pending = seeding.create(BackupRun, { status: 'pending', trigger: 'manual' })
    seeding.persist(pending)
    await seeding.flush()

    const executeDelivery = () =>
      executeBackupRun(
        createContainer().register('em', asValue(orm.em.fork())),
        { runId: pending.id },
        { env: {} },
      )

    const outcomes = await Promise.all([executeDelivery(), executeDelivery()])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['failed', 'skipped'])

    for (const status of ['completed', 'deleted'] as const) {
      const fixtureManager = orm.em.fork()
      const fixture = await fixtureManager.findOneOrFail(BackupRun, pending.id)
      fixture.status = status
      fixture.engineBackupId = randomUUID()
      fixture.storagePrefix = fixture.engineBackupId
      await fixtureManager.flush()

      expect(await executeDelivery()).toEqual({ runId: pending.id, status: 'skipped' })
      const stored = await orm.em.fork().findOneOrFail(BackupRun, pending.id)
      expect(stored).toMatchObject({
        status,
        engineBackupId: fixture.engineBackupId,
        storagePrefix: fixture.storagePrefix,
      })
    }

    const fixtureDir = await mkdtemp(join(tmpdir(), 'om-backups-scheduled-claim-'))
    try {
      const recipients = join(fixtureDir, 'recipients')
      const identity = await generateX25519Identity()
      await writeFile(recipients, await identityToRecipient(identity), { mode: 0o600 })
      let executions = 0
      const scheduleId = randomUUID()
      const scheduledPayload = { scheduleId, _idempotencyKey: `scheduler-${scheduleId}-firing` }
      const executeScheduled = (deliveryJobId: string) => executeBackupRun(
        createContainer().register('em', asValue(orm.em.fork())),
        scheduledPayload,
        {
          deliveryJobId,
          env: {
            OM_BACKUP_RECIPIENTS_FILE: recipients,
            OM_BACKUP_WORKSPACE: join(fixtureDir, 'workspace'),
            OM_BACKUP_OUTPUT_DIR: join(fixtureDir, 'output'),
            OM_BACKUP_SOURCE_SERVICE: 'fixture',
          },
          sourceFactory: () => {
            executions += 1
            throw new Error('[internal] Scheduled claim fixture stops before opening the source')
          },
        },
      )
      const contenders = await Promise.all([executeScheduled('original'), executeScheduled('scheduler-retry')])
      const [scheduledRun] = await orm.em.fork().find(BackupRun, { scheduleId })
      expect(scheduledRun.status).toBe('failed')
      expect(contenders.map(({ runId }) => runId)).toEqual([scheduledRun.id, scheduledRun.id])
      await expect(executeScheduled('late-redelivery')).resolves.toEqual({ status: 'failed', runId: scheduledRun.id })
      expect(await orm.em.fork().count(BackupRun, { scheduleId })).toBe(1)
      expect(executions).toBe(1)

      const stalled = seeding.create(BackupRun, { status: 'pending', trigger: 'manual' })
      seeding.persist(stalled)
      await seeding.flush()
      const stopSource = new AbortController()
      let sourceOpened: (() => void) | undefined
      const opened = new Promise<void>((resolve) => { sourceOpened = resolve })
      const execution = executeBackupRun(
        createContainer().register('em', asValue(orm.em.fork())),
        { runId: stalled.id },
        {
          signal: stopSource.signal,
          env: {
            OM_BACKUP_RECIPIENTS_FILE: recipients,
            OM_BACKUP_WORKSPACE: join(fixtureDir, 'workspace'),
            OM_BACKUP_OUTPUT_DIR: join(fixtureDir, 'output'),
            OM_BACKUP_SOURCE_SERVICE: 'fixture',
            OM_BACKUP_HEARTBEAT_INTERVAL_MS: '250',
          },
          sourceFactory: ({ signal }) => ({
            open: async () => {
              sourceOpened?.()
              await new Promise<void>((_resolve, reject) => {
                if (signal?.aborted) reject(signal.reason)
                else signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
              })
              throw new Error('[internal] Stalled source unexpectedly resumed')
            },
            close: async () => undefined,
          }),
        },
      )
      try {
        await Promise.race([opened, execution.then(() => {
          throw new Error('[internal] Stalled backup exited before claiming the source')
        })])
        await reconcileStaleAndFindActiveRun(orm.em.fork(), 1_000, new Date(Date.now() + 60_000))
        await expect(execution).resolves.toEqual({ status: 'skipped', runId: stalled.id })
        expect(await orm.em.fork().findOneOrFail(BackupRun, stalled.id)).toMatchObject({
          status: 'interrupted', errorCode: 'heartbeat_timeout',
        })
      } finally {
        stopSource.abort()
        await execution.catch(() => undefined)
      }
    } finally {
      await rm(fixtureDir, { recursive: true, force: true })
    }
  } finally {
    try {
      await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  }
})
