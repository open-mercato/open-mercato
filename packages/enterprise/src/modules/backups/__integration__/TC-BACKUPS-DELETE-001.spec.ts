import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { BackupRun } from '@open-mercato/enterprise/modules/backups/data/entities'
import { resolveBackupConfig } from '@open-mercato/enterprise/modules/backups/lib/config'
import { claimBackupDeletion, executeBackupDeletion } from '@open-mercato/enterprise/modules/backups/lib/deletionService'
import { generateX25519Identity, identityToRecipient } from '@open-mercato/enterprise/modules/backups/lib/engine/crypto'
import { acquireBackupLock } from '@open-mercato/enterprise/modules/backups/lib/engine/lock'
import { claimBackupResume } from '@open-mercato/enterprise/modules/backups/lib/runService'
import { withBackupRunUpdateLock } from '@open-mercato/enterprise/modules/backups/lib/archiveLock'
import { executeBackupRetention } from '@open-mercato/enterprise/modules/backups/lib/retentionService'
import { backupTargetFingerprint } from '@open-mercato/enterprise/modules/backups/lib/storageTarget'
import { reserveBackupVerification } from '@open-mercato/enterprise/modules/backups/lib/verifyAttempt'
import { asValue, createContainer } from 'awilix'
import { resolveBackupWorkspaceId } from '@open-mercato/enterprise/modules/backups/lib/workspace'

type WorkspaceMode = 'partial' | 'upload-only'

async function withDeleteFixture(
  mode: WorkspaceMode,
  exercise: (fixture: Awaited<ReturnType<typeof seedDeleteFixture>>) => Promise<void>,
) {
  const schema = `backup_delete_${randomUUID().replaceAll('-', '')}`
  const orm = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [BackupRun],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema} -c idle_in_transaction_session_timeout=1000` },
  })
  const tempDir = await mkdtemp(join(tmpdir(), 'om-backups-delete-'))
  try {
    await orm.schema.create()
    await exercise(await seedDeleteFixture(orm.em.fork(), tempDir, mode))
  } finally {
    try {
      await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
      await rm(tempDir, { recursive: true, force: true })
    }
  }
}

async function seedDeleteFixture(em: EntityManager, directory: string, mode: WorkspaceMode) {
  const engineBackupId = randomUUID()
  const workspace = join(directory, 'worker-volume')
  const webWorkspace = join(directory, 'web-unmounted')
  const staging = join(workspace, 'staging')
  const storageDir = join(staging, mode === 'partial' ? `.${engineBackupId}.partial` : engineBackupId)
  const otherBackup = join(staging, randomUUID())
  const identityPath = join(workspace, `${engineBackupId}.identity`)
  const recipients = join(directory, 'recipients')
  const workspaceId = await resolveBackupWorkspaceId(workspace, true)
  if (!workspaceId) throw new Error('[internal] Could not initialize backup deletion fixture workspace')
  const wrongWorkspace = join(directory, 'worker-wrong-volume')
  await resolveBackupWorkspaceId(wrongWorkspace, true)
  await mkdir(storageDir, { recursive: true, mode: 0o700 })
  await mkdir(otherBackup, { mode: 0o700 })
  await writeFile(join(storageDir, 'encrypted-fragment'), 'fixture', { mode: 0o600 })
  await writeFile(identityPath, 'fixture', { mode: 0o600 })
  await writeFile(recipients, await identityToRecipient(await generateX25519Identity()), { mode: 0o600 })
  const config = await resolveBackupConfig({
    OM_BACKUP_RECIPIENTS_FILE: recipients,
    OM_BACKUP_WORKSPACE: webWorkspace,
    OM_BACKUP_S3_BUCKET: 'fixture-backups',
    OM_BACKUP_S3_ACCESS_KEY_ID: randomUUID(),
    OM_BACKUP_S3_SECRET_ACCESS_KEY: randomUUID(),
    OM_BACKUP_SOURCE_SERVICE: 'fixture',
  })
  expect(config.configured).toBe(true)
  if (!config.target) throw new Error('[internal] Missing fixture backup target')
  const run = em.create(BackupRun, {
    status: 'failed',
    trigger: 'manual',
    resumable: true,
    recoveryWorkspace: { id: workspaceId, mode },
    engineBackupId,
    storagePrefix: engineBackupId,
    storageTargetFingerprint: backupTargetFingerprint(config.target),
  })
  em.persist(run)
  await em.flush()
  return {
    em, run, storageDir, otherBackup, identityPath, config,
    workerConfig: { ...config, workspaceDir: workspace },
    wrongWorkerConfig: { ...config, workspaceDir: wrongWorkspace },
  }
}

for (const mode of ['partial', 'upload-only'] as const) {
  test(`deletion fences resume and cleans only its ${mode} state on the owning volume`, async () => {
    await withDeleteFixture(mode, async ({ em, run, storageDir, otherBackup, identityPath, config, workerConfig, wrongWorkerConfig }) => {
      const admission = await claimBackupDeletion(em.fork(), run.id, config)
      if (admission.kind !== 'claimed') throw new Error('[internal] Failed to reserve fixture deletion')
      expect(admission.claim.workerOwned).toBe(true)
      const job = { runId: run.id, deletionId: admission.claim.id }
      const remoteDeletes: string[] = []
      const storage = {
        deleteArtifact: async (prefix: string) => {
          remoteDeletes.push(prefix)
        },
      }

      await expect(executeBackupDeletion(em, job, wrongWorkerConfig, { workerOwned: true, storage }))
        .rejects.toThrow('different recovery volume')
      expect(remoteDeletes).toEqual([])
      await expect(lstat(storageDir)).resolves.toBeDefined()

      const releaseLock = await acquireBackupLock(join(storageDir, 'lock'), randomUUID())
      try {
        await expect(executeBackupDeletion(em, job, workerConfig, { workerOwned: true, storage }))
          .rejects.toMatchObject({ code: 'BACKUP_LIVE_LOCK' })
        expect(remoteDeletes).toEqual([])
      } finally {
        await releaseLock()
      }

      await expect(executeBackupDeletion(em, job, workerConfig, {
        workerOwned: true,
        storage: { deleteArtifact: async () => { throw new Error('[internal] Injected remote deletion failure') } },
      })).rejects.toThrow('Injected remote deletion failure')
      await expect(lstat(storageDir)).resolves.toBeDefined()
      await expect(lstat(identityPath)).resolves.toBeDefined()
      await expect(claimBackupDeletion(em.fork(), run.id, config)).resolves.toEqual(admission)

      const { promise: enteredRemoteDelete, resolve: onRemoteDelete } = Promise.withResolvers<void>()
      const { promise: releaseRemoteDelete, resolve: resumeRemoteDelete } = Promise.withResolvers<void>()
      const deletion = executeBackupDeletion(em, job, workerConfig, {
        workerOwned: true,
        storage: {
          deleteArtifact: async (prefix) => {
            onRemoteDelete()
            await releaseRemoteDelete
            await storage.deleteArtifact(prefix)
          },
        },
      })
      try {
        await Promise.race([enteredRemoteDelete, deletion])
        await expect(claimBackupResume(em.fork(), run.id, config)).resolves.toEqual({ kind: 'not_resumable' })
        await expect(lstat(storageDir)).resolves.toBeDefined()
        await expect(lstat(identityPath)).resolves.toBeDefined()
        await new Promise<void>((resolve) => setTimeout(resolve, 1100))
      } finally {
        resumeRemoteDelete()
        await deletion
      }

      expect(remoteDeletes).toEqual([run.storagePrefix])
      await expect(lstat(storageDir)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(lstat(identityPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(lstat(otherBackup)).resolves.toBeDefined()
      expect(await em.fork().findOneOrFail(BackupRun, run.id)).toMatchObject({
        status: 'deleted', resumable: false, deletionClaim: null, recoveryWorkspace: null,
      })
      await executeBackupDeletion(em, job, workerConfig, { workerOwned: true, storage })
      expect(remoteDeletes).toEqual([run.storagePrefix])
    })
  })
}

test('if resume reserves the run first, deletion leaves all recovery files intact', async () => {
  await withDeleteFixture('partial', async ({ em, run, storageDir, identityPath, config }) => {
    const resumed = await claimBackupResume(em.fork(), run.id, config)
    expect(resumed).toMatchObject({ kind: 'claimed', runId: run.id })
    await expect(claimBackupDeletion(em.fork(), run.id, config)).resolves.toEqual({ kind: 'running' })
    expect(await em.fork().findOneOrFail(BackupRun, run.id)).toMatchObject({
      status: 'pending', resumable: true, deletionClaim: null,
    })
    await expect(lstat(storageDir)).resolves.toBeDefined()
    await expect(lstat(identityPath)).resolves.toBeDefined()
  })
})

test('retention expires a partial S3 backup after its live recovery lock is released', async () => {
  await withDeleteFixture('partial', async ({ em, run, storageDir, identityPath, otherBackup, workerConfig }) => {
    const target = workerConfig.target
    if (target?.kind !== 's3' || !workerConfig.workspaceDir) throw new Error('[internal] Missing S3 retention fixture')
    const now = new Date()
    run.finishedAt = new Date(now.getTime() - 40 * 24 * 60 * 60 * 1000)
    await em.flush()

    const env = {
      OM_BACKUP_WORKSPACE: workerConfig.workspaceDir,
      OM_BACKUP_S3_BUCKET: target.bucket,
      OM_BACKUP_S3_REGION: target.region,
      OM_BACKUP_S3_ACCESS_KEY_ID: target.accessKeyId,
      OM_BACKUP_S3_SECRET_ACCESS_KEY: target.secretAccessKey,
      OM_BACKUP_S3_PREFIX: target.prefix,
    }
    const deletedPrefixes: string[] = []
    const storage = {
      kind: 's3' as const,
      storagePrefixForBackup: (id: string) => id,
      uploadFile: async () => undefined,
      listUploadedPaths: async () => new Set<string>(),
      readManifest: async () => null,
      downloadArtifact: async () => '',
      deleteArtifact: async (prefix: string) => { deletedPrefixes.push(prefix) },
    }
    const container = createContainer().register('em', asValue(em.fork()))
    const sweep = () => executeBackupRetention(container, { now, env, storage })
    const release = await acquireBackupLock(join(storageDir, 'lock'), randomUUID())
    try {
      await expect(sweep()).resolves.toMatchObject({ inspected: 1, expired: 0, protectedRunId: null })
      expect(deletedPrefixes).toEqual([])
    } finally {
      await release()
    }

    await expect(sweep()).resolves.toMatchObject({ inspected: 1, expired: 1, protectedRunId: null })
    expect(deletedPrefixes).toEqual([run.storagePrefix])
    await expect(lstat(storageDir)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(identityPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(otherBackup)).resolves.toBeDefined()
    expect(await em.fork().findOneOrFail(BackupRun, run.id)).toMatchObject({
      status: 'expired', resumable: false, recoveryWorkspace: null,
    })
  })
})

test('retention waits for verification admission and keeps a live archive', async () => {
  await withDeleteFixture('partial', async ({ em }) => {
    const now = new Date()
    const older = em.create(BackupRun, {
      status: 'completed',
      trigger: 'manual',
      storagePrefix: 'backups/verification-in-progress',
      storageTargetFingerprint: backupTargetFingerprint({ kind: 'directory', outputDir: '/tmp/fixture', label: 'fixture' }),
      finishedAt: new Date(now.getTime() - 10_000),
      retentionExpiresAt: new Date(now.getTime() - 1_000),
    })
    const newer = em.create(BackupRun, {
      status: 'completed',
      trigger: 'manual',
      finishedAt: now,
    })
    em.persist([older, newer])
    await em.flush()

    const deletions: string[] = []
    const deleteArtifact = async (prefix: string) => { deletions.push(prefix) }
    const retention = () => executeBackupRetention(
      createContainer().register('em', asValue(em.fork())),
      {
        now,
        env: { OM_BACKUP_OUTPUT_DIR: '/tmp/fixture' },
        storage: {
          kind: 'directory',
          storagePrefixForBackup: (id) => id,
          uploadFile: async () => undefined,
          listUploadedPaths: async () => new Set(),
          readManifest: async () => null,
          downloadArtifact: async () => '',
          deleteArtifact,
        },
      },
    )

    let startRetention: (() => void) | undefined
    const verificationAdmitted = new Promise<void>((resolve) => { startRetention = resolve })
    let allowCommit: (() => void) | undefined
    const commitAllowed = new Promise<void>((resolve) => { allowCommit = resolve })
    const verify = withBackupRunUpdateLock(em, older.id, async (tx, row) => {
      if (!row) throw new Error('[internal] Backup retention fixture missing')
      await tx.execute("select set_config('idle_in_transaction_session_timeout', '5000ms', true)")
      reserveBackupVerification(row, now)
      await tx.flush()
      startRetention?.()
      await commitAllowed
    })

    let sweep: ReturnType<typeof retention> | undefined
    try {
      await verificationAdmitted
      sweep = retention()
      await expect.poll(async () => {
        const [result] = await em.fork().execute<{ waiting: boolean }[]>(
          "select exists (select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%backup_runs%') as waiting",
        )
        return result?.waiting
      }, { timeout: 3_000, intervals: [25, 100] }).toBe(true)
      allowCommit?.()
      await verify
      await expect(sweep).resolves.toMatchObject({ inspected: 1, expired: 0 })
      expect(deletions).toEqual([])
      const stored = await em.fork().findOneOrFail(BackupRun, older.id)
      expect(stored).toMatchObject({ status: 'completed', verifyStatus: 'running' })
    } finally {
      allowCommit?.()
      await Promise.allSettled([verify, sweep])
    }
  })
})

test('directory deletion preserves a partial archive while its engine lock is live', async () => {
  await withDeleteFixture('partial', async ({ em, run, storageDir, config }) => {
    const targetDir = join(storageDir, 'directory-target')
    const partial = join(targetDir, `.${run.engineBackupId}.partial`)
    await mkdir(partial, { recursive: true, mode: 0o700 })
    const directoryConfig = { ...config, target: { kind: 'directory' as const, outputDir: targetDir, label: 'fixture' } }
    run.storageTargetFingerprint = backupTargetFingerprint(directoryConfig.target)
    await em.flush()
    const admission = await claimBackupDeletion(em, run.id, directoryConfig)
    if (admission.kind !== 'claimed') throw new Error('[internal] Directory deletion fixture was not admitted')
    const job = { runId: run.id, deletionId: admission.claim.id }
    const unlock = await acquireBackupLock(join(partial, 'lock'), randomUUID())
    try {
      await expect(executeBackupDeletion(em, job, directoryConfig, { workerOwned: false }))
        .rejects.toMatchObject({ code: 'BACKUP_LIVE_LOCK' })
      await expect(lstat(partial)).resolves.toBeDefined()
    } finally {
      await unlock()
    }

    await executeBackupDeletion(em, job, directoryConfig, { workerOwned: false })
    await expect(lstat(partial)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await em.fork().findOneOrFail(BackupRun, run.id)).toMatchObject({ status: 'deleted' })
  })
})

const archiveTargets = [
  {
    label: 'S3 bucket',
    original: { OM_BACKUP_S3_BUCKET: 'original-archive' },
    changed: { OM_BACKUP_S3_BUCKET: 'different-archive' },
  },
  {
    label: 'S3 endpoint',
    original: { OM_BACKUP_S3_BUCKET: 'original-archive', OM_BACKUP_S3_ENDPOINT: 'https://storage-a.example' },
    changed: { OM_BACKUP_S3_BUCKET: 'original-archive', OM_BACKUP_S3_ENDPOINT: 'https://storage-b.example' },
  },
  {
    label: 'directory',
    original: { OM_BACKUP_OUTPUT_DIR: '/tmp/om-backup-original' },
    changed: { OM_BACKUP_OUTPUT_DIR: '/tmp/om-backup-different' },
  },
]

for (const { label, original, changed } of archiveTargets) {
  test(`retention and manual deletion require the original ${label}`, async () => {
    await withDeleteFixture('partial', async ({ em }) => {
      const now = new Date()
      const credentials = { OM_BACKUP_S3_ACCESS_KEY_ID: 'fixture', OM_BACKUP_S3_SECRET_ACCESS_KEY: 'fixture' }
      const originalEnv = { ...credentials, ...original }
      const changedEnv = { ...credentials, ...changed }
      const originalConfig = await resolveBackupConfig(originalEnv)
      const changedConfig = await resolveBackupConfig(changedEnv)
      if (!originalConfig.target) throw new Error('[internal] Missing fixture backup target')
      const fingerprint = backupTargetFingerprint(originalConfig.target)
      const archive = {
        status: 'completed' as const,
        trigger: 'manual' as const,
        finishedAt: new Date(now.getTime() - 10_000),
        retentionExpiresAt: new Date(now.getTime() - 1_000),
      }
      const expiring = em.create(BackupRun, { ...archive, storagePrefix: 'archive/expiring', storageTargetFingerprint: fingerprint })
      const manual = em.create(BackupRun, { ...archive, storagePrefix: 'archive/manual', storageTargetFingerprint: fingerprint })
      const legacy = em.create(BackupRun, { ...archive, storagePrefix: 'archive/legacy' })
      const newest = em.create(BackupRun, { ...archive, finishedAt: now })
      em.persist([expiring, manual, legacy, newest])
      await em.flush()

      const deletions: string[] = []
      const storage = {
        kind: originalConfig.target.kind,
        storagePrefixForBackup: (id: string) => id,
        uploadFile: async () => undefined,
        listUploadedPaths: async () => new Set<string>(),
        readManifest: async () => null,
        downloadArtifact: async () => '',
        deleteArtifact: async (prefix: string) => { deletions.push(prefix) },
      }
      const sweep = (env: NodeJS.ProcessEnv) => executeBackupRetention(
        createContainer().register('em', asValue(em.fork())),
        { now, env, storage },
      )

      await expect(claimBackupDeletion(em, manual.id, changedConfig)).resolves.toEqual({ kind: 'target_unavailable' })
      await expect(sweep(changedEnv)).resolves.toMatchObject({ expired: 0 })
      expect(deletions).toEqual([])
      expect(await em.fork().findOneOrFail(BackupRun, manual.id)).toMatchObject({ status: 'completed', deletionClaim: null })
      expect(await em.fork().findOneOrFail(BackupRun, expiring.id)).toMatchObject({ status: 'completed' })

      await expect(claimBackupDeletion(em, legacy.id, originalConfig)).resolves.toEqual({ kind: 'target_unavailable' })
      const admission = await claimBackupDeletion(em, manual.id, originalConfig)
      if (admission.kind !== 'claimed') throw new Error('[internal] Fixture deletion was not admitted')
      const job = { runId: manual.id, deletionId: admission.claim.id }
      await expect(executeBackupDeletion(em, job, changedConfig, { workerOwned: false, storage }))
        .rejects.toMatchObject({ code: 'delete_failed' })
      expect(deletions).toEqual([])
      await executeBackupDeletion(em, job, originalConfig, { workerOwned: false, storage })
      await expect(sweep(originalEnv)).resolves.toMatchObject({ expired: 1 })
      expect(deletions).toEqual(['archive/manual', 'archive/expiring'])
      expect(await em.fork().findOneOrFail(BackupRun, manual.id)).toMatchObject({ status: 'deleted' })
      expect(await em.fork().findOneOrFail(BackupRun, expiring.id)).toMatchObject({ status: 'expired' })
      expect(await em.fork().findOneOrFail(BackupRun, legacy.id)).toMatchObject({ status: 'completed' })
    })
  })
}
