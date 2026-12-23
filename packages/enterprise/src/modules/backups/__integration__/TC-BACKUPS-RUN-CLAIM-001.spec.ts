import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { asValue, createContainer } from 'awilix'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createQueue } from '@open-mercato/queue'
import { BackupRun } from '@open-mercato/enterprise/modules/backups/data/entities'
import { resolveBackupConfig } from '@open-mercato/enterprise/modules/backups/lib/config'
import { generateX25519Identity, identityToRecipient } from '@open-mercato/enterprise/modules/backups/lib/engine/crypto'
import { bytes } from '@open-mercato/enterprise/modules/backups/lib/engine/streams'
import type { BackupSource, Snapshot } from '@open-mercato/enterprise/modules/backups/lib/engine/types'
import {
  allocateBackupEnqueueSequence,
  BackupQueueDeferredError,
  executeBackupRun,
  reconcileStaleAndFindActiveRun,
  type BackupRunJobPayload,
  withBackupSingleFlightLock,
} from '@open-mercato/enterprise/modules/backups/lib/runService'
import { findDestinationById } from '@open-mercato/enterprise/modules/backups/lib/storageTarget'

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

test('PostgreSQL enforces persisted FIFO claim order across independent workers, busy retries, and out-of-order deliveries', async () => {
  const schema = `backup_fifo_${randomUUID().replaceAll('-', '')}`
  const ormA = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [BackupRun],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema}` },
  })
  const ormB = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [BackupRun],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema}` },
  })
  const fixtureDir = await mkdtemp(join(tmpdir(), 'om-backups-fifo-claim-'))
  const openQueue = () => createQueue<BackupRunJobPayload>('backup-fifo-test', 'local', { baseDir: fixtureDir })
  let queue = openQueue()
  try {
    await ormA.schema.create()
    await ormA.em.getConnection().execute('create sequence if not exists "backup_runs_enqueue_sequence_seq" start with 1 increment by 1')

    const recipients = join(fixtureDir, 'recipients')
    const identity = await generateX25519Identity()
    await writeFile(recipients, await identityToRecipient(identity), { mode: 0o600 })
    const workspaceDir = join(fixtureDir, 'workspace')
    const dirA = join(fixtureDir, 'dest-a')
    const dirB = join(fixtureDir, 'dest-b')
    const dirC = join(fixtureDir, 'dest-c')
    await Promise.all([
      mkdir(workspaceDir, { mode: 0o700 }),
      mkdir(dirA, { mode: 0o700 }),
      mkdir(dirB, { mode: 0o700 }),
      mkdir(dirC, { mode: 0o700 }),
    ])

    const env: NodeJS.ProcessEnv = {
      OM_BACKUP_RECIPIENTS_FILE: recipients,
      OM_BACKUP_WORKSPACE: workspaceDir,
      OM_BACKUP_SOURCE_SERVICE: 'fixture',
      OM_BACKUP_RESERVE_BYTES: '0',
      OM_BACKUP_DESTINATIONS: 'dest-a,dest-b,dest-c',
      OM_BACKUP_DEST_DEST_A_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_DEST_A_OUTPUT_DIR: dirA,
      OM_BACKUP_DEST_DEST_B_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_DEST_B_OUTPUT_DIR: dirB,
      OM_BACKUP_DEST_DEST_C_PROVIDER: 'open-mercato/directory',
      OM_BACKUP_DEST_DEST_C_OUTPUT_DIR: dirC,
    }
    const config = await resolveBackupConfig(env)
    const destA = findDestinationById(config, 'dest-a')!
    const destB = findDestinationById(config, 'dest-b')!
    const destC = findDestinationById(config, 'dest-c')!

    const createPending = async (dest: typeof destA) =>
      withBackupSingleFlightLock(ormA.em.fork(), async (tx) => {
        const seq = await allocateBackupEnqueueSequence(tx)
        const row = tx.create(BackupRun, {
          status: 'pending',
          trigger: 'manual',
          storageDestinationId: dest.id,
          storageTargetFingerprint: dest.fingerprint,
          storageProviderId: dest.providerId,
          enqueueSequence: seq,
          resumable: false,
          verifyStatus: 'none',
        })
        tx.persist(row)
        await tx.flush()
        return row.id
      })

    const runAId = await createPending(destA)
    const runBId = await createPending(destB)

    const claimedOrder: string[] = []
    let concurrentActive = 0
    let maxConcurrent = 0
    let releaseA!: () => void
    const aStarted = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    let allowAFinish!: () => void
    const waitAFinish = new Promise<void>((resolve) => {
      allowAFinish = resolve
    })

    const makeSource = (tag: string, gate?: { onOpen: () => void; waitBeforeFinish: Promise<void> }): BackupSource => ({
      async open(): Promise<Snapshot> {
        concurrentActive += 1
        maxConcurrent = Math.max(maxConcurrent, concurrentActive)
        claimedOrder.push(tag)
        gate?.onOpen()
        if (gate) await gate.waitBeforeFinish
        return {
          identity: {
            clusterIncarnation: 'cluster-fifo-1',
            databaseOid: '16384',
            serverMajor: 17,
            encoding: 'UTF8',
            collation: 'en_US.UTF-8',
          },
          evidence: { xmax: '10', xipList: [] },
          catalogDigest: 'a'.repeat(64),
          migrationFingerprint: 'b'.repeat(64),
          entities: [
            {
              key: 'e0001',
              schema: 'public',
              table: 'settings',
              columns: ['id'],
              label: 'core · Setting (settings)',
              estimatedRows: '1',
              estimatedBytes: '64',
              primaryKeys: ['id'],
            },
          ],
          foreignKeys: [],
          async boundary() {
            return {
              identity: {
                clusterIncarnation: 'cluster-fifo-1',
                databaseOid: '16384',
                serverMajor: 17,
                encoding: 'UTF8',
                collation: 'en_US.UTF-8',
              },
              evidence: { xmax: '10', xipList: [] },
            }
          },
          schema(section: string) {
            return bytes(Buffer.from(`-- ${section}\n`))
          },
          async *chunks() {
            yield {
              sequence: 0,
              rows: '1',
              keyFrom: ['1'],
              keyTo: ['1'],
              stream: bytes(Buffer.from('1\n')),
            }
          },
          async sequences() {
            return []
          },
          async close() {
            concurrentActive -= 1
          },
        }
      },
      async close() {},
    })

    // Worker A starts runA and holds it open
    const execA = executeBackupRun(
      createContainer().register('em', asValue(ormA.em.fork())),
      { runId: runAId, trigger: 'manual' },
      {
        env,
        throwOnDeferred: true,
        sourceFactory: () => makeSource('dest-a', { onOpen: () => releaseA(), waitBeforeFinish: waitAFinish }),
        enqueueRun: async () => undefined,
      },
    )
    await aStarted

    await queue.enqueue({ runId: runBId, trigger: 'manual' })
    const processB = (payload: BackupRunJobPayload, jobId: string) => executeBackupRun(
      createContainer().register('em', asValue(ormB.em.fork())),
      payload,
      {
        env,
        deliveryJobId: jobId,
        throwOnDeferred: true,
        sourceFactory: () => makeSource('dest-b'),
        enqueueRun: async () => undefined,
      },
    )
    await queue.process(async (job, context) => {
      try {
        await processB(job.payload, context.jobId)
      } catch (error) {
        expect(error).toBeInstanceOf(BackupQueueDeferredError)
        throw error
      }
    }, { limit: 1 })
    await queue.close()
    const runBAfterBusy = await ormB.em.fork().findOneOrFail(BackupRun, runBId)
    expect(runBAfterBusy.status).toBe('pending')
    expect(String(runBAfterBusy.enqueueSequence)).toBe('2')

    // While runB is in delivery backoff, dest-c is submitted as enqueue_sequence=3
    const runCId = await createPending(destC)

    // Finish runA
    allowAFinish()
    expect((await execA).status).toBe('completed')

    // Restarted worker receives dest-c delivery BEFORE dest-b is redelivered -> MUST defer behind dest-b!
    await expect(
      executeBackupRun(
        createContainer().register('em', asValue(ormB.em.fork())),
        { runId: runCId, trigger: 'manual' },
        {
          env,
          now: new Date(Date.now() + 2 * config.heartbeatStaleMs),
          throwOnDeferred: true,
          sourceFactory: () => makeSource('dest-c'),
          enqueueRun: async () => undefined,
        },
      ),
    ).rejects.toMatchObject({ name: 'BackupQueueDeferredError', reason: 'fifo' })

    queue = openQueue()
    await expect.poll(async () => {
      await queue.process(async (job, context) => {
        expect(context.attemptNumber).toBe(2)
        expect(await processB(job.payload, context.jobId)).toMatchObject({ status: 'completed', runId: runBId })
      }, { limit: 1 })
      return (await ormB.em.fork().findOneOrFail(BackupRun, runBId)).status
    }).toBe('completed')

    const resC = await executeBackupRun(
      createContainer().register('em', asValue(ormA.em.fork())),
      { runId: runCId, trigger: 'manual' },
      { env, throwOnDeferred: true, sourceFactory: () => makeSource('dest-c') },
    )
    expect(resC.status).toBe('completed')

    expect(claimedOrder).toEqual(['dest-a', 'dest-b', 'dest-c'])
    expect(maxConcurrent).toBe(1)
  } finally {
    await queue.close()
    await rm(fixtureDir, { recursive: true, force: true })
    try {
      await ormA.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await Promise.all([ormA.close(true), ormB.close(true)])
    }
  }
})
