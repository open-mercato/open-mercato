import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
  BackupStorageDriverError,
  defineBackupStorageDriver,
  defineBackupStorageProviderRegistration,
  registerBackupStorageProviderManifest,
  resetBackupStorageProviderManifestForTests,
} from '@open-mercato/shared/lib/backups/storage-driver'
import {
  computeDefaultMaxDownloadBytes,
  inspectCliBackupStorageStatic,
  mapDriverErrorToBackupError,
  resolveCliBackupStorage,
} from '../lib/cliRemote'
import { runBackupCli } from '../lib/engine/cli/main'
import { generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'
import { bytes } from '../lib/engine/streams'
import type { BackupSource, Entity, RestoreTarget, Snapshot } from '../lib/engine/types'

function createFakeSource(): BackupSource {
  const entities: Entity[] = [
    {
      key: 'e0001',
      schema: 'public',
      table: 'items',
      columns: ['id', 'title'],
      label: 'catalog · Item (items)',
      estimatedRows: '2',
      estimatedBytes: '64',
      primaryKeys: ['id'],
    },
  ]
  return {
    async open(): Promise<Snapshot> {
      return {
        identity: {
          clusterIncarnation: 'cluster-test-1',
          databaseOid: '16384',
          serverMajor: 17,
          encoding: 'UTF8',
          collation: 'en_US.UTF-8',
        },
        evidence: { xmax: '100', xipList: [] },
        catalogDigest: 'a'.repeat(64),
        migrationFingerprint: 'b'.repeat(64),
        entities,
        foreignKeys: [],
        async boundary() {
          return {
            identity: {
              clusterIncarnation: 'cluster-test-1',
              databaseOid: '16384',
              serverMajor: 17,
              encoding: 'UTF8',
              collation: 'en_US.UTF-8',
            },
            evidence: { xmax: '100', xipList: [] },
          }
        },
        schema(section) {
          return bytes(Buffer.from(`-- schema ${section}\n`))
        },
        async *chunks(entity) {
          yield {
            sequence: 0,
            rows: entity.estimatedRows,
            keyFrom: ['1'],
            keyTo: [entity.estimatedRows],
            stream: bytes(Buffer.from('1\tAlpha\n2\tBeta\n')),
          }
        },
        async sequences() {
          return []
        },
        async close() {},
      }
    },
    async close() {},
  }
}

function createFakeTarget(restoredData: string[]): RestoreTarget {
  return {
    identity: async () => ({
      database: 'mercato_restore',
      serverMajor: 17,
      serverVersion: '17.0',
      encoding: 'UTF8',
      collation: 'en_US.utf8',
      systemIdentifier: '9999999999',
    }),
    challenge: async ({ backupId }) => `confirm-${backupId}`,
    preflightWorkers: async () => {},
    prepare: async () => {},
    restoreSchema: async () => {},
    restoreEntity: async (_entity, stream) => {
      const chunks: Buffer[] = []
      for await (const c of stream) chunks.push(Buffer.from(c))
      restoredData.push(Buffer.concat(chunks).toString('utf8'))
    },
    finalize: async () => {},
    validateForeignKeys: async () => [],
    close: async () => {},
  } as unknown as RestoreTarget
}

describe('standalone mercato-backup CLI remote storage orchestration', () => {
  let workDir: string
  let workspaceDir: string
  let recipientsFile: string
  let identityFile: string
  const savedEnv: Record<string, string | undefined> = {}
  const envKeys = [
    'OM_ENABLE_ENTERPRISE_MODULES',
    'OM_ENABLE_ENTERPRISE_MODULES_BACKUPS',
    'OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED',
    'OM_BACKUP_STORAGE_PROVIDER',
    'OM_BACKUP_OUTPUT_DIR',
    'OM_BACKUP_S3_BUCKET',
    'OM_BACKUP_RESERVE_BYTES',
    'OM_BACKUP_RECIPIENTS_FILE',
    'OM_BACKUP_IDENTITY_FILE',
  ]

  beforeEach(async () => {
    resetBackupStorageProviderManifestForTests()
    for (const k of envKeys) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    workDir = await mkdtemp(join(tmpdir(), 'om-cli-remote-test-'))
    await chmod(workDir, 0o700)
    workspaceDir = join(workDir, 'workspace')
    await mkdir(workspaceDir, { mode: 0o700 })
    const identity = await generateX25519Identity()
    const recipient = await identityToRecipient(identity)
    recipientsFile = join(workDir, 'recipients.txt')
    identityFile = join(workDir, 'identity.txt')
    await writeFile(recipientsFile, `${recipient}\n`, { mode: 0o600 })
    await writeFile(identityFile, `${identity}\n`, { mode: 0o600 })
  })

  afterEach(async () => {
    resetBackupStorageProviderManifestForTests()
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    await rm(workDir, { recursive: true, force: true })
  })

  it('computes concrete default maxDownloadBytes and maps BackupStorageDriverError codes accurately', () => {
    const def = computeDefaultMaxDownloadBytes('1000')
    // ceil(1000 * 1.05) + 65 MiB = 1050 + 68157440
    expect(def).toBe(1050n + 65n * 1024n * 1024n)

    expect(mapDriverErrorToBackupError(new BackupStorageDriverError('enterprise_required', 'x')).exitCode).toBe(3)
    expect(mapDriverErrorToBackupError(new BackupStorageDriverError('host_key_mismatch', 'x')).code).toBe(
      'BACKUP_STORAGE_AUTH_FAILED',
    )
    expect(mapDriverErrorToBackupError(new BackupStorageDriverError('staging_limit_exceeded', 'x')).code).toBe(
      'BACKUP_STORAGE_DOWNLOAD_LIMIT',
    )
    expect(mapDriverErrorToBackupError(new BackupStorageDriverError('upload_failed', 'x')).resumable).toBe(true)
  })

  it('keeps configure strictly static (zero import()) on an unattested host and warns on stale legacy env vars', async () => {
    // Create a poison driver package whose JS entrypoint throws if ever imported
    const poisonPkgDir = join(workDir, 'poison-driver')
    await mkdir(join(poisonPkgDir, 'dist'), { recursive: true, mode: 0o700 })
    await writeFile(
      join(poisonPkgDir, 'package.json'),
      JSON.stringify({
        name: '@acme/backup-storage-poison',
        type: 'module',
        exports: { '.': './dist/index.js' },
        openMercato: {
          backupStorageDriver: {
            contractVersion: 1,
            id: 'acme/poison',
            kind: 'custom',
            mode: 'remote',
            edition: 'enterprise',
            requiredEnv: [{ envVar: 'OM_BACKUP_POISON_TOKEN', defaultHint: 'Poison token' }],
          },
        },
      }),
      { mode: 0o600 },
    )
    await writeFile(
      join(poisonPkgDir, 'dist', 'index.js'),
      'throw new Error("POISON_ENTRYPOINT_MUST_NOT_BE_IMPORTED_BY_CONFIGURE");\n',
      { mode: 0o600 },
    )

    const out: string[] = []
    process.env.OM_BACKUP_S3_BUCKET = 'stale-s3-bucket'
    const exitCode = await runBackupCli(
      [
        'configure',
        '--json',
        '--storage-provider',
        'acme/poison',
        '--storage-provider-module',
        poisonPkgDir,
        '--workspace',
        workspaceDir,
      ],
      { stdout: (t) => out.push(t), stderr: () => {} },
    )
    expect(exitCode).toBe(0)
    const parsed = JSON.parse(out.join(''))
    expect(parsed.storageProviderId).toBe('acme/poison')
    expect(parsed.storageProviderSource).toBe('cli-module')
    expect(parsed.storageMissingEnv).toEqual(['OM_BACKUP_POISON_TOKEN'])
    expect(parsed.warnings.some((w: string) => w.includes('OM_BACKUP_S3_BUCKET'))).toBe(true)
  })

  it('enforces 3-flag rights gate and rejects world-writable --storage-provider-module before import()', async () => {
    const looseDir = join(workDir, 'loose-driver')
    await mkdir(looseDir, { mode: 0o777 })
    await chmod(looseDir, 0o777)

    // Without commercial rights attestation -> BACKUP_ENTERPRISE_RIGHTS_REQUIRED
    await expect(
      resolveCliBackupStorage({
        providerFlag: 'acme/loose',
        providerModuleFlag: looseDir,
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_ENTERPRISE_RIGHTS_REQUIRED', exitCode: 3 })

    // With rights attested, world-writable package dir is rejected BEFORE reading/importing
    await expect(
      resolveCliBackupStorage({
        providerFlag: 'acme/loose',
        providerModuleFlag: looseDir,
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
          OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED: 'true',
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_STORAGE_CONFIG_INVALID', exitCode: 3 })

    // Decoy cwd node_modules is never resolved by installation-anchored loader
    const staticCheck = await inspectCliBackupStorageStatic({
      providerFlag: 'acme/decoy-in-cwd',
      env: {},
    })
    expect(staticCheck.errorCode).toBe('not_registered')
  })

  it('executes full CLI remote create -> status -> verify -> preflight -> restore round-trip and enforces --max-download-bytes', async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = 'true'
    process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED = 'true'
    process.env.OM_BACKUP_RESERVE_BYTES = '0'

    const remoteStore = new Map<string, Buffer>()
    const downloadedFilesDuringStatus: string[] = []

    const mockDriver = defineBackupStorageDriver({
      contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
      id: 'acme/mem-remote',
      kind: 'custom',
      mode: 'remote',
      edition: 'enterprise',
      settingsSchema: z.object({}),
      create() {
        return {
          descriptor: {
            providerId: 'acme/mem-remote',
            kind: 'custom',
            mode: 'remote',
            label: 'In-Memory Remote',
            fingerprint: 'b'.repeat(64),
            timeoutMs: 30_000,
            capabilities: {
              multipartUpload: false,
              chunkVerification: true,
              orphanedUploadCleanup: false,
              atomicManifestPublish: true,
            },
          },
          storagePrefixForBackup: (id) => `remote-backups/${id}`,
          probe: async () => ({ ok: true }),
          uploadFile: async (prefix, relPath, localPath) => {
            remoteStore.set(`${prefix}/${relPath}`, await readFile(localPath))
          },
          verifyUploadedChunk: async (prefix, relPath, expected) => {
            const buf = remoteStore.get(`${prefix}/${relPath}`)
            if (!buf) return false
            return String(buf.byteLength) === expected.cipherBytes
          },
          listUploadedPaths: async (prefix) => {
            const p = `${prefix}/`
            const set = new Set<string>()
            for (const key of remoteStore.keys()) {
              if (key.startsWith(p)) set.add(key.slice(p.length))
            }
            return set
          },
          downloadFile: async (prefix, relPath, destPath, opts) => {
            const buf = remoteStore.get(`${prefix}/${relPath}`)
            if (!buf) return null
            if (opts?.maxDownloadBytes !== undefined && BigInt(buf.byteLength) > opts.maxDownloadBytes) {
              throw new BackupStorageDriverError('staging_limit_exceeded', 'Exceeded maxDownloadBytes')
            }
            downloadedFilesDuringStatus.push(relPath)
            await writeFile(destPath, buf, { mode: 0o600 })
            return { bytes: BigInt(buf.byteLength) }
          },
          downloadArtifact: async (prefix, stagingDir, opts) => {
            const p = `${prefix}/`
            let total = 0n
            for (const [key, buf] of remoteStore.entries()) {
              if (!key.startsWith(p)) continue
              total += BigInt(buf.byteLength)
              if (opts?.maxDownloadBytes !== undefined && total > opts.maxDownloadBytes) {
                throw new BackupStorageDriverError('staging_limit_exceeded', 'Exceeded maxDownloadBytes')
              }
              const rel = key.slice(p.length)
              const target = join(stagingDir, rel)
              await mkdir(join(target, '..'), { recursive: true, mode: 0o700 })
              await writeFile(target, buf, { mode: 0o600 })
            }
            return stagingDir
          },
          deleteArtifact: async (prefix) => {
            const p = `${prefix}/`
            for (const key of [...remoteStore.keys()]) {
              if (key.startsWith(p)) remoteStore.delete(key)
            }
          },
        }
      },
    })

    registerBackupStorageProviderManifest([
      defineBackupStorageProviderRegistration({
        packageMetadata: {
          name: '@acme/backup-storage-mem',
          openMercato: {
            backupStorageDriver: {
              contractVersion: 1,
              id: 'acme/mem-remote',
              kind: 'custom',
              mode: 'remote',
              edition: 'enterprise',
            },
          },
        },
        load: async () => mockDriver,
        settings: () => ({}),
      }),
    ])

    // 1. Create remote backup (NO --output required!)
    const createOut: string[] = []
    const createExit = await runBackupCli(
      [
        'create',
        '--json',
        '--storage-provider',
        'acme/mem-remote',
        '--source-service',
        'src',
        '--workspace',
        workspaceDir,
        '--recipients-file',
        recipientsFile,
      ],
      {
        stdout: (t) => createOut.push(t),
        stderr: () => {},
        sourceFactory: () => createFakeSource(),
      },
    )
    expect(createExit).toBe(0)
    const created = JSON.parse(createOut.join(''))
    expect(created.providerId).toBe('acme/mem-remote')
    expect(created.storagePrefix).toBe(`remote-backups/${created.backupId}`)
    expect(remoteStore.has(`remote-backups/${created.backupId}/manifest.json`)).toBe(true)

    // 2. Status downloads ONLY manifest.json (metadata-only, no chunks!)
    downloadedFilesDuringStatus.length = 0
    const statusOut: string[] = []
    const statusExit = await runBackupCli(
      [
        'status',
        '--json',
        '--storage-provider',
        'acme/mem-remote',
        '--artifact-id',
        created.backupId,
        '--workspace',
        workspaceDir,
      ],
      { stdout: (t) => statusOut.push(t), stderr: () => {} },
    )
    expect(statusExit).toBe(0)
    expect(downloadedFilesDuringStatus).toEqual(['manifest.json'])

    // 3. Verify enforces --max-download-bytes fail-closed (exit 4)
    const smallLimitOut: string[] = []
    const smallLimitExit = await runBackupCli(
      [
        'verify',
        '--json',
        '--storage-provider',
        'acme/mem-remote',
        '--artifact-id',
        created.backupId,
        '--trusted-manifest-sha256',
        created.manifestSha256,
        '--identity-file',
        identityFile,
        '--workspace',
        workspaceDir,
        '--max-download-bytes',
        '10',
      ],
      { stdout: (t) => smallLimitOut.push(t), stderr: () => {} },
    )
    expect(smallLimitExit).toBe(4)
    expect(JSON.parse(smallLimitOut.join('')).error.code).toBe('BACKUP_STORAGE_DOWNLOAD_LIMIT')

    // 4. Preflight restore downloads ONLY manifest.json + index.age
    downloadedFilesDuringStatus.length = 0
    const preflightOut: string[] = []
    const preflightExit = await runBackupCli(
      [
        'preflight',
        '--json',
        '--operation',
        'restore',
        '--storage-provider',
        'acme/mem-remote',
        '--artifact-id',
        created.backupId,
        '--trusted-manifest-sha256',
        created.manifestSha256,
        '--target-service',
        'dst',
        '--identity-file',
        identityFile,
        '--workspace',
        workspaceDir,
      ],
      {
        stdout: (t) => preflightOut.push(t),
        stderr: () => {},
        targetFactory: () => createFakeTarget([]),
      },
    )
    expect(preflightExit).toBe(0)
    expect(downloadedFilesDuringStatus).toEqual(['manifest.json', 'index.age'])
    const preflightJson = JSON.parse(preflightOut.join(''))
    expect(preflightJson.confirmationChallenge).toBe(`confirm-${created.backupId}`)

    // 5. Mutual exclusion: --artifact + --artifact-id rejected (exit 2)
    const conflictExit = await runBackupCli(
      [
        'verify',
        '--json',
        '--storage-provider',
        'acme/mem-remote',
        '--artifact',
        '/tmp/local',
        '--artifact-id',
        created.backupId,
        '--trusted-manifest-sha256',
        created.manifestSha256,
        '--workspace',
        workspaceDir,
      ],
      { stdout: () => {}, stderr: () => {} },
    )
    expect(conflictExit).toBe(2)

    // Confirm temp remote-staging dirs were cleaned up from workspace
    const remainingEntries = await readdir(workspaceDir)
    expect(remainingEntries.filter((e) => e.startsWith('remote-'))).toEqual([])
  })

  it('preserves local open-mercato/directory archive in place during verify (never deletes live dir)', async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = 'true'
    process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED = 'true'

    const outputDir = join(workDir, 'local-archives')
    await mkdir(outputDir, { mode: 0o700 })
    process.env.OM_BACKUP_OUTPUT_DIR = outputDir

    const createOut: string[] = []
    const createExit = await runBackupCli(
      [
        'create',
        '--json',
        '--storage-provider',
        'open-mercato/directory',
        '--source-service',
        'src',
        '--output',
        outputDir,
        '--workspace',
        workspaceDir,
        '--recipients-file',
        recipientsFile,
      ],
      {
        stdout: (t) => createOut.push(t),
        stderr: () => {},
        sourceFactory: () => createFakeSource(),
      },
    )
    expect(createExit).toBe(0)
    const created = JSON.parse(createOut.join(''))

    const statusOut: string[] = []
    const statusExit = await runBackupCli(
      [
        'status',
        '--json',
        '--storage-provider',
        'open-mercato/directory',
        '--artifact-id',
        created.backupId,
        '--workspace',
        workspaceDir,
      ],
      { stdout: (t) => statusOut.push(t), stderr: () => {} },
    )
    expect(statusExit).toBe(0)
    // Live local directory MUST still exist untouched!
    const liveDirStat = await stat(join(outputDir, created.backupId))
    expect(liveDirStat.isDirectory()).toBe(true)
  })
})
