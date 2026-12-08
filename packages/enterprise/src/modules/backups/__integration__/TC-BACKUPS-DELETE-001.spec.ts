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
  const run = em.create(BackupRun, {
    status: 'failed',
    trigger: 'manual',
    resumable: true,
    recoveryWorkspace: { id: workspaceId, mode },
    engineBackupId,
    storagePrefix: engineBackupId,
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

      if (mode === 'partial') {
        const releaseLock = await acquireBackupLock(join(storageDir, 'lock'), randomUUID())
        try {
          await expect(executeBackupDeletion(em, job, workerConfig, { workerOwned: true, storage }))
            .rejects.toMatchObject({ code: 'BACKUP_LIVE_LOCK' })
          expect(remoteDeletes).toEqual([])
        } finally {
          await releaseLock()
        }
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
