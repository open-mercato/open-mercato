import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  defineBackupStorageDriver,
  defineBackupStorageProviderRegistration,
  registerBackupStorageProviderManifest,
  resetBackupStorageProviderManifestForTests,
} from '@open-mercato/shared/lib/backups/storage-driver'
import { BackupRun } from '../data/entities'
import { resolveBackupConfig } from '../lib/config'
import { generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'
import { serializeBackupRun } from '../lib/runService'
import { createBackupArtifactStorage, isRemoteBackupStorage } from '../lib/storage'
import { BUILTIN_DIRECTORY_PROVIDER_ID, BUILTIN_S3_PROVIDER_ID } from '../lib/storageHost'
import { backupTargetFingerprint, isRemoteBackupTarget } from '../lib/storageTarget'

describe('pluggable backup storage providers host integration', () => {
  let workDir: string
  let recipientsFile: string

  beforeEach(async () => {
    resetBackupStorageProviderManifestForTests()
    workDir = await mkdtemp(join(tmpdir(), 'om-backup-providers-test-'))
    await chmod(workDir, 0o700)
    const identity = await generateX25519Identity()
    const recipient = await identityToRecipient(identity)
    recipientsFile = join(workDir, 'recipients.txt')
    await writeFile(recipientsFile, `${recipient}\n`, { mode: 0o600 })
  })

  afterEach(async () => {
    resetBackupStorageProviderManifestForTests()
    await rm(workDir, { recursive: true, force: true })
  })

  it('produces byte-identical legacy fingerprints for implicit and explicit directory/s3 targets', async () => {
    const outDir = join(workDir, 'out')
    await mkdir(outDir, { mode: 0o700 })

    const implicitDir = await resolveBackupConfig({
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_OUTPUT_DIR: outDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    })
    const explicitDir = await resolveBackupConfig({
      OM_BACKUP_STORAGE_PROVIDER: BUILTIN_DIRECTORY_PROVIDER_ID,
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_OUTPUT_DIR: outDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    })
    expect(implicitDir.configured).toBe(true)
    expect(explicitDir.configured).toBe(true)
    expect(backupTargetFingerprint(implicitDir.target!)).toBe(backupTargetFingerprint(explicitDir.target!))
    expect(isRemoteBackupTarget(explicitDir.target)).toBe(false)

    const s3Env = {
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_S3_BUCKET: 'prod-backups',
      OM_BACKUP_S3_REGION: 'eu-central-1',
      OM_BACKUP_S3_ACCESS_KEY_ID: 'AKIA',
      OM_BACKUP_S3_SECRET_ACCESS_KEY: 'SECRET',
      OM_BACKUP_WORKSPACE: workDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    }
    const implicitS3 = await resolveBackupConfig(s3Env)
    const explicitS3 = await resolveBackupConfig({
      ...s3Env,
      OM_BACKUP_STORAGE_PROVIDER: BUILTIN_S3_PROVIDER_ID,
    })
    expect(implicitS3.configured).toBe(true)
    expect(explicitS3.configured).toBe(true)
    expect(backupTargetFingerprint(implicitS3.target!)).toBe(backupTargetFingerprint(explicitS3.target!))
    expect(isRemoteBackupTarget(explicitS3.target)).toBe(true)
  })

  it('fails closed on unregistered or enterprise-disabled providers and never falls back to legacy env vars', async () => {
    const outDir = join(workDir, 'out')
    await mkdir(outDir, { mode: 0o700 })

    const unregistered = await resolveBackupConfig({
      OM_BACKUP_STORAGE_PROVIDER: 'acme/missing',
      OM_BACKUP_OUTPUT_DIR: outDir,
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    })
    expect(unregistered.configured).toBe(false)
    expect(unregistered.target).toBeNull()
    expect(unregistered.providerErrorCode).toBe('not_registered')
    expect(unregistered.providerWarnings?.length).toBeGreaterThan(0)

    const mockDriver = defineBackupStorageDriver({
      contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
      id: 'acme/mock-remote',
      kind: 'custom',
      mode: 'remote',
      edition: 'enterprise',
      settingsSchema: z.object({ bucket: z.string().min(1, 'OM_BACKUP_ACME_BUCKET is required') }),
      create(settings) {
        return {
          descriptor: {
            providerId: 'acme/mock-remote',
            kind: 'custom',
            mode: 'remote',
            label: `Acme · ${settings.bucket}`,
            fingerprint: 'a'.repeat(64),
            timeoutMs: 30_000,
            capabilities: {
              multipartUpload: true,
              chunkVerification: true,
              orphanedUploadCleanup: false,
              atomicManifestPublish: true,
            },
            destination: { bucket: settings.bucket, prefix: 'backups' },
          },
          storagePrefixForBackup: (id) => `backups/${id}`,
          probe: async () => ({ ok: true }),
          uploadFile: async () => {},
          listUploadedPaths: async () => new Set(['manifest.json']),
          downloadFile: async (_prefix, rel, dest) => {
            if (rel !== 'manifest.json') return null
            const raw = JSON.stringify({
              schemaVersion: 1,
              state: 'complete',
              backupId: '11111111-1111-4111-8111-111111111111',
              kind: 'postgresql-logical-chunked',
              scope: 'whole-database',
              startedAt: '2026-12-08T12:00:00.000Z',
              completedAt: '2026-12-08T12:01:00.000Z',
              encryption: {
                mode: 'age-v1',
                recipientSetFingerprint: 'f'.repeat(64),
              },
              compression: 'gzip',
              consistency: { mode: 'single-snapshot', epochs: 1 },
              sourceIdentityDigest: 'e'.repeat(64),
              serverMajor: 17,
              encoding: 'UTF8',
              collation: 'en_US.utf8',
              index: { path: 'index.age', sha256: '0'.repeat(64), sizeBytes: '128' },
              chunkCount: 0,
              totalCipherBytes: '0',
              exclusions: [],
            })
            await writeFile(dest, raw, { mode: 0o600 })
            return { bytes: BigInt(Buffer.byteLength(raw)) }
          },
          downloadArtifact: async (_p, dir) => dir,
          deleteArtifact: async () => {},
        }
      },
    })

    registerBackupStorageProviderManifest([
      defineBackupStorageProviderRegistration({
        packageMetadata: {
          name: '@acme/backup-storage-mock',
          openMercato: {
            backupStorageDriver: {
              contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
              id: 'acme/mock-remote',
              kind: 'custom',
              mode: 'remote',
              edition: 'enterprise',
              requiredEnv: [
                { envVar: 'OM_BACKUP_ACME_BUCKET', defaultHint: 'Target Acme bucket' },
              ],
            },
          },
        },
        load: async () => mockDriver,
        settings: (env = process.env) => ({ bucket: env.OM_BACKUP_ACME_BUCKET?.trim() ?? '' }),
      }),
    ])

    // Enterprise disabled -> fail closed before load()
    const blocked = await resolveBackupConfig({
      OM_BACKUP_STORAGE_PROVIDER: 'acme/mock-remote',
      OM_BACKUP_ACME_BUCKET: 'my-bucket',
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_WORKSPACE: workDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    })
    expect(blocked.configured).toBe(false)
    expect(blocked.providerErrorCode).toBe('enterprise_required')

    // Missing required env -> sanitized missingHints returned
    const missingEnv = await resolveBackupConfig({
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
      OM_BACKUP_STORAGE_PROVIDER: 'acme/mock-remote',
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_WORKSPACE: workDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    })
    expect(missingEnv.configured).toBe(false)
    expect(missingEnv.missing).toContain('OM_BACKUP_ACME_BUCKET')
    expect(missingEnv.missingHints?.some((h) => h.envVar === 'OM_BACKUP_ACME_BUCKET')).toBe(true)

    // Configured -> resolves driver + adapts to BackupArtifactStorage
    const ok = await resolveBackupConfig({
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
      OM_BACKUP_STORAGE_PROVIDER: 'acme/mock-remote',
      OM_BACKUP_ACME_BUCKET: 'my-bucket',
      OM_BACKUP_RECIPIENTS_FILE: recipientsFile,
      OM_BACKUP_WORKSPACE: workDir,
      OM_BACKUP_SOURCE_SERVICE: 'mercato',
    })
    expect(ok.configured).toBe(true)
    expect(ok.target?.providerId).toBe('acme/mock-remote')
    const storage = createBackupArtifactStorage(ok.target!)
    expect(isRemoteBackupStorage(storage)).toBe(true)
    const manifest = await storage.readManifest('backups/11111111-1111-4111-8111-111111111111')
    expect(manifest?.backupId).toBe('11111111-1111-4111-8111-111111111111')
  })

  it('derives legacy providerId for null pre-upgrade rows only when fingerprint matches active legacy target', () => {
    const run = Object.assign(new BackupRun(), {
      id: '22222222-2222-4222-8222-222222222222',
      status: 'completed',
      trigger: 'manual',
      storageTargetFingerprint: 'fp-active',
      storageProviderId: null,
      resumable: false,
      verifyStatus: 'passed',
      createdAt: new Date('2026-12-08T10:00:00Z'),
      updatedAt: new Date('2026-12-08T10:05:00Z'),
    })

    const matchingLegacy = serializeBackupRun(run, {
      activeTargetFingerprint: 'fp-active',
      activeProviderId: BUILTIN_S3_PROVIDER_ID,
    })
    expect(matchingLegacy.matchesActiveTarget).toBe(true)
    expect(matchingLegacy.storageProviderId).toBe(BUILTIN_S3_PROVIDER_ID)

    const foreignRow = serializeBackupRun(run, {
      activeTargetFingerprint: 'fp-different',
      activeProviderId: 'open-mercato/cloudflare-r2',
    })
    expect(foreignRow.matchesActiveTarget).toBe(false)
    expect(foreignRow.storageProviderId).toBeNull()
  })
})
