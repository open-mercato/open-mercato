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
    'OM_BACKUP_DESTINATION',
    'OM_BACKUP_DESTINATIONS',
    'OM_BACKUP_DEFAULT_DESTINATION',
    'OM_BACKUP_OUTPUT_DIR',
    'OM_BACKUP_S3_BUCKET',
    'OM_BACKUP_RESERVE_BYTES',
    'OM_BACKUP_RECIPIENTS_FILE',
    'OM_BACKUP_IDENTITY_FILE',
  ]
  let savedDynamicDestEnv: Record<string, string | undefined> = {}

  beforeEach(async () => {
    resetBackupStorageProviderManifestForTests()
    for (const k of envKeys) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    savedDynamicDestEnv = {}
    for (const k of Object.keys(process.env)) {
      if (k.startsWith('OM_BACKUP_DEST_')) {
        savedDynamicDestEnv[k] = process.env[k]
        delete process.env[k]
      }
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
    for (const k of Object.keys(process.env)) {
      if (k.startsWith('OM_BACKUP_DEST_')) {
        delete process.env[k]
      }
    }
    for (const [k, v] of Object.entries(savedDynamicDestEnv)) {
      if (v !== undefined) process.env[k] = v
    }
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

  it('statically inspects all OM_BACKUP_DESTINATIONS in configure --json without calling import() or driver load()', async () => {
    const localDir = join(workDir, 'dest-local')
    await mkdir(localDir, { mode: 0o700 })
    const poisonLoad = jest.fn(async () => {
      throw new Error('POISON_DRIVER_LOAD_MUST_NOT_BE_CALLED_BY_CONFIGURE')
    })

    registerBackupStorageProviderManifest([
      defineBackupStorageProviderRegistration({
        packageMetadata: {
          name: '@acme/backup-storage-poison-manifest',
          openMercato: {
            backupStorageDriver: {
              contractVersion: 1,
              id: 'acme/poison-manifest',
              kind: 'custom',
              mode: 'remote',
              edition: 'enterprise',
              requiredEnv: [
                { envVar: 'OM_BACKUP_POISON_HOST', defaultHint: 'Poison host' },
                { envVar: 'OM_BACKUP_POISON_KEY', defaultHint: 'Poison key' },
              ],
            },
          },
        },
        load: poisonLoad,
        settings: () => {
          throw new Error('SETTINGS_MUST_NOT_BE_CALLED_BY_CONFIGURE')
        },
      }),
    ])

    // Unattested host (no rights flags set)
    process.env.OM_BACKUP_DESTINATIONS = 'local-disk,offsite-eu,offsite-us,broken-empty'
    process.env.OM_BACKUP_DEFAULT_DESTINATION = 'offsite-eu'
    process.env.OM_BACKUP_S3_BUCKET = 'stale-top-level-bucket'

    process.env.OM_BACKUP_DEST_LOCAL_DISK_PROVIDER = 'open-mercato/directory'
    process.env.OM_BACKUP_DEST_LOCAL_DISK_LABEL = 'Local NVMe'
    process.env.OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR = localDir

    process.env.OM_BACKUP_DEST_OFFSITE_EU_PROVIDER = 'acme/poison-manifest'
    process.env.OM_BACKUP_DEST_OFFSITE_EU_LABEL = 'EU Offsite'
    process.env.OM_BACKUP_DEST_OFFSITE_EU_POISON_HOST = 'eu.example.internal'
    process.env.OM_BACKUP_DEST_OFFSITE_EU_POISON_KEY = 'secret-eu'

    process.env.OM_BACKUP_DEST_OFFSITE_US_PROVIDER = 'acme/poison-manifest'
    process.env.OM_BACKUP_DEST_OFFSITE_US_POISON_HOST = 'us.example.internal'
    // Intentionally omit OM_BACKUP_DEST_OFFSITE_US_POISON_KEY to verify strict isolation + remapped missingEnv

    const out: string[] = []
    const exitCode = await runBackupCli(
      ['configure', '--json', '--workspace', workspaceDir],
      { stdout: (t) => out.push(t), stderr: () => {} },
    )

    expect(exitCode).toBe(0)
    expect(poisonLoad).not.toHaveBeenCalled()

    const parsed = JSON.parse(out.join(''))
    expect(parsed.destinationId).toBe('offsite-eu')
    expect(parsed.storageProviderId).toBe('acme/poison-manifest')
    expect(parsed.warnings.some((w: string) => w.includes('OM_BACKUP_S3_BUCKET'))).toBe(true)
    expect(parsed.destinations).toEqual([
      {
        id: 'local-disk',
        label: 'Local NVMe',
        isDefault: false,
        providerId: 'open-mercato/directory',
        mode: 'local',
        configured: true,
        missingEnv: [],
        warnings: [],
      },
      {
        id: 'offsite-eu',
        label: 'EU Offsite',
        isDefault: true,
        providerId: 'acme/poison-manifest',
        mode: 'remote',
        configured: true,
        missingEnv: [],
        warnings: [],
      },
      {
        id: 'offsite-us',
        label: 'offsite-us',
        isDefault: false,
        providerId: 'acme/poison-manifest',
        mode: 'remote',
        configured: false,
        missingEnv: ['OM_BACKUP_DEST_OFFSITE_US_POISON_KEY'],
        warnings: [],
      },
      {
        id: 'broken-empty',
        label: 'broken-empty',
        isDefault: false,
        providerId: null,
        mode: null,
        configured: false,
        missingEnv: ['OM_BACKUP_DEST_BROKEN_EMPTY_PROVIDER'],
        warnings: [],
        errorCode: 'missing_provider',
      },
    ])

    // Also verify poison --storage-provider-module with --destination never imports JS entrypoint
    const poisonPkgDir = join(workDir, 'poison-dest-mod')
    await mkdir(join(poisonPkgDir, 'dist'), { recursive: true, mode: 0o700 })
    await writeFile(
      join(poisonPkgDir, 'package.json'),
      JSON.stringify({
        name: '@acme/backup-storage-poison-mod',
        type: 'module',
        exports: { '.': './dist/index.js' },
        openMercato: {
          backupStorageDriver: {
            contractVersion: 1,
            id: 'acme/poison-mod',
            kind: 'custom',
            mode: 'remote',
            edition: 'enterprise',
            requiredEnv: [{ envVar: 'OM_BACKUP_MOD_TOKEN', defaultHint: 'Module token' }],
          },
        },
      }),
      { mode: 0o600 },
    )
    await writeFile(
      join(poisonPkgDir, 'dist', 'index.js'),
      'throw new Error("MUST_NEVER_IMPORT_DURING_CONFIGURE");\n',
      { mode: 0o600 },
    )

    const modInspection = await inspectCliBackupStorageStatic({
      destinationFlag: 'mod-dest',
      providerModuleFlag: poisonPkgDir,
      env: {
        OM_BACKUP_DESTINATIONS: 'mod-dest',
        OM_BACKUP_DEST_MOD_DEST_PROVIDER: 'acme/poison-mod',
      },
    })
    expect(modInspection.destinationId).toBe('mod-dest')
    expect(modInspection.storageProviderId).toBe('acme/poison-mod')
    expect(modInspection.storageProviderSource).toBe('cli-module')
    expect(modInspection.missingEnv).toEqual(['OM_BACKUP_DEST_MOD_DEST_MOD_TOKEN'])
    expect(modInspection.destinations?.[0]).toMatchObject({
      id: 'mod-dest',
      providerId: 'acme/poison-mod',
      mode: 'remote',
      configured: false,
      missingEnv: ['OM_BACKUP_DEST_MOD_DEST_MOD_TOKEN'],
    })
  })

  it('enforces all 3 Enterprise rights flags BEFORE destination or driver resolution (built-in and external)', async () => {
    const localDir = join(workDir, 'rights-local')
    await mkdir(localDir, { mode: 0o700 })
    const externalLoad = jest.fn(async () => {
      throw new Error('EXTERNAL_LOAD_MUST_NOT_RUN_WITHOUT_RIGHTS')
    })

    registerBackupStorageProviderManifest([
      defineBackupStorageProviderRegistration({
        packageMetadata: {
          name: '@acme/backup-storage-gated',
          openMercato: {
            backupStorageDriver: {
              contractVersion: 1,
              id: 'acme/gated',
              kind: 'custom',
              mode: 'remote',
              edition: 'enterprise',
            },
          },
        },
        load: externalLoad,
        settings: () => ({}),
      }),
    ])

    // Built-in directory destination without commercial rights attestation -> refused BEFORE resolution
    await expect(
      resolveCliBackupStorage({
        command: 'create',
        destinationFlag: 'local-disk',
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
          OM_BACKUP_DESTINATIONS: 'local-disk,ext-dest',
          OM_BACKUP_DEST_LOCAL_DISK_PROVIDER: 'open-mercato/directory',
          OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR: localDir,
          OM_BACKUP_DEST_EXT_DEST_PROVIDER: 'acme/gated',
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_ENTERPRISE_RIGHTS_REQUIRED', exitCode: 3 })

    // Unknown destination without rights -> rights check wins before unknown destination check
    await expect(
      resolveCliBackupStorage({
        command: 'create',
        destinationFlag: 'nonexistent',
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
          OM_BACKUP_DESTINATIONS: 'local-disk',
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_ENTERPRISE_RIGHTS_REQUIRED', exitCode: 3 })

    // External destination without rights -> load() never called
    await expect(
      resolveCliBackupStorage({
        command: 'create',
        destinationFlag: 'ext-dest',
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
          OM_BACKUP_DESTINATIONS: 'ext-dest',
          OM_BACKUP_DEST_EXT_DEST_PROVIDER: 'acme/gated',
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_ENTERPRISE_RIGHTS_REQUIRED', exitCode: 3 })
    expect(externalLoad).not.toHaveBeenCalled()
  })

  it('routes open-mercato/directory --destination outputDir directly to create/status/preflight/restore bypassing top-level OM_BACKUP_OUTPUT_DIR', async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = 'true'
    process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED = 'true'

    const wrongTopLevelDir = join(workDir, 'wrong-top-level')
    const localDestDir = join(workDir, 'local-dest-archives')
    await mkdir(wrongTopLevelDir, { mode: 0o700 })
    await mkdir(localDestDir, { mode: 0o700 })

    process.env.OM_BACKUP_OUTPUT_DIR = wrongTopLevelDir
    process.env.OM_BACKUP_DESTINATIONS = 'local-disk,offsite-s3'
    process.env.OM_BACKUP_DEST_LOCAL_DISK_PROVIDER = 'open-mercato/directory'
    process.env.OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR = localDestDir
    process.env.OM_BACKUP_DEST_OFFSITE_S3_PROVIDER = 'open-mercato/s3'
    process.env.OM_BACKUP_DEST_OFFSITE_S3_S3_BUCKET = 'offsite-bucket'
    process.env.OM_BACKUP_DEST_OFFSITE_S3_S3_ACCESS_KEY_ID = 'AKIA_TEST'
    process.env.OM_BACKUP_DEST_OFFSITE_S3_S3_SECRET_ACCESS_KEY = 'SECRET_TEST'

    // 1. Create using --destination local-disk (NO --output passed!)
    const createOut: string[] = []
    const createExit = await runBackupCli(
      [
        'create',
        '--json',
        '--destination',
        'local-disk',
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
    expect(created.destinationId).toBe('local-disk')
    expect(created.providerId).toBe('open-mercato/directory')
    expect(created.artifactPath).toBe(join(localDestDir, created.backupId))
    // Top-level OM_BACKUP_OUTPUT_DIR must remain completely untouched
    expect(await readdir(wrongTopLevelDir)).toEqual([])
    expect((await stat(join(localDestDir, created.backupId, 'manifest.json'))).isFile()).toBe(true)

    // 2. Status via OM_BACKUP_DESTINATION env fallback (no --destination flag)
    process.env.OM_BACKUP_DESTINATION = 'local-disk'
    const statusOut: string[] = []
    const statusExit = await runBackupCli(
      [
        'status',
        '--json',
        '--artifact-id',
        created.backupId,
        '--workspace',
        workspaceDir,
      ],
      { stdout: (t) => statusOut.push(t), stderr: () => {} },
    )
    expect(statusExit).toBe(0)
    const statusJson = JSON.parse(statusOut.join(''))
    expect(statusJson.destinationId).toBe('local-disk')
    expect(statusJson.providerId).toBe('open-mercato/directory')
    delete process.env.OM_BACKUP_DESTINATION

    // 3. Preflight restore via --destination local-disk reads directly from localDestDir in place
    const preflightOut: string[] = []
    const preflightExit = await runBackupCli(
      [
        'preflight',
        '--json',
        '--operation',
        'restore',
        '--destination',
        'local-disk',
        '--artifact-id',
        created.backupId,
        '--trusted-manifest-sha256',
        created.manifestSha256,
        '--target-service',
        'scratch',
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
    const preflightJson = JSON.parse(preflightOut.join(''))
    expect(preflightJson.destinationId).toBe('local-disk')
    expect(preflightJson.confirmationChallenge).toBe(`confirm-${created.backupId}`)

    // Live local archive remains intact
    expect((await stat(join(localDestDir, created.backupId, 'manifest.json'))).isFile()).toBe(true)
  })

  it('defaults create to OM_BACKUP_DEFAULT_DESTINATION, fails closed on ambiguous restore/exercise, rejects provider conflicts and unknown destinations, and closes drivers in finally', async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = 'true'
    process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED = 'true'
    process.env.OM_BACKUP_RESERVE_BYTES = '0'

    const localDestDir = join(workDir, 'multi-local')
    await mkdir(localDestDir, { mode: 0o700 })

    const remoteStores = new Map<string, Map<string, Buffer>>()
    const closedTokens: string[] = []
    let failNextProbe = false

    const scopedDriver = defineBackupStorageDriver({
      contractVersion: BACKUP_STORAGE_DRIVER_CONTRACT_VERSION,
      id: 'acme/scoped-remote',
      kind: 'custom',
      mode: 'remote',
      edition: 'enterprise',
      settingsSchema: z.object({
        token: z.string().min(1),
      }),
      create(settings) {
        const token = settings.token
        if (!remoteStores.has(token)) remoteStores.set(token, new Map())
        const store = remoteStores.get(token)!
        return {
          descriptor: {
            providerId: 'acme/scoped-remote',
            kind: 'custom',
            mode: 'remote',
            label: `Scoped Remote (${token})`,
            fingerprint: token.padEnd(64, '0').slice(0, 64),
            timeoutMs: 30_000,
            capabilities: {
              multipartUpload: false,
              chunkVerification: true,
              orphanedUploadCleanup: false,
              atomicManifestPublish: true,
            },
          },
          storagePrefixForBackup: (id) => `dest-${token}/${id}`,
          probe: async () => (failNextProbe ? { ok: false, code: 'probe_failed', detail: 'simulated failure' } : { ok: true }),
          uploadFile: async (prefix, relPath, localPath) => {
            store.set(`${prefix}/${relPath}`, await readFile(localPath))
          },
          verifyUploadedChunk: async (prefix, relPath, expected) => {
            const buf = store.get(`${prefix}/${relPath}`)
            return Boolean(buf && String(buf.byteLength) === expected.cipherBytes)
          },
          listUploadedPaths: async (prefix) => {
            const p = `${prefix}/`
            const set = new Set<string>()
            for (const key of store.keys()) {
              if (key.startsWith(p)) set.add(key.slice(p.length))
            }
            return set
          },
          downloadFile: async (prefix, relPath, destPath) => {
            const buf = store.get(`${prefix}/${relPath}`)
            if (!buf) return null
            await writeFile(destPath, buf, { mode: 0o600 })
            return { bytes: BigInt(buf.byteLength) }
          },
          downloadArtifact: async (prefix, stagingDir) => {
            const p = `${prefix}/`
            for (const [key, buf] of store.entries()) {
              if (!key.startsWith(p)) continue
              const rel = key.slice(p.length)
              const target = join(stagingDir, rel)
              await mkdir(join(target, '..'), { recursive: true, mode: 0o700 })
              await writeFile(target, buf, { mode: 0o600 })
            }
            return stagingDir
          },
          deleteArtifact: async (prefix) => {
            const p = `${prefix}/`
            for (const key of [...store.keys()]) {
              if (key.startsWith(p)) store.delete(key)
            }
          },
          close: async () => {
            closedTokens.push(token)
          },
        }
      },
    })

    registerBackupStorageProviderManifest([
      defineBackupStorageProviderRegistration({
        packageMetadata: {
          name: '@acme/backup-storage-scoped-remote',
          openMercato: {
            backupStorageDriver: {
              contractVersion: 1,
              id: 'acme/scoped-remote',
              kind: 'custom',
              mode: 'remote',
              edition: 'enterprise',
              requiredEnv: [{ envVar: 'OM_BACKUP_SCOPED_TOKEN', defaultHint: 'Scoped token' }],
            },
          },
        },
        load: async () => scopedDriver,
        settings: (env = process.env) => ({
          token: env.OM_BACKUP_SCOPED_TOKEN?.trim() ?? '',
        }),
      }),
    ])

    process.env.OM_BACKUP_DESTINATIONS = 'local-disk,offsite-eu,offsite-us'
    process.env.OM_BACKUP_DEFAULT_DESTINATION = 'offsite-eu'
    process.env.OM_BACKUP_DEST_LOCAL_DISK_PROVIDER = 'open-mercato/directory'
    process.env.OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR = localDestDir
    process.env.OM_BACKUP_DEST_OFFSITE_EU_PROVIDER = 'acme/scoped-remote'
    process.env.OM_BACKUP_DEST_OFFSITE_EU_SCOPED_TOKEN = 'eu-token'
    process.env.OM_BACKUP_DEST_OFFSITE_US_PROVIDER = 'acme/scoped-remote'
    // Intentionally omit OM_BACKUP_DEST_OFFSITE_US_SCOPED_TOKEN to verify zero cross-destination env leakage

    // 1. create without --destination defaults to OM_BACKUP_DEFAULT_DESTINATION (offsite-eu) and closes driver in finally
    const createDefaultOut: string[] = []
    const createDefaultExit = await runBackupCli(
      [
        'create',
        '--json',
        '--source-service',
        'src',
        '--workspace',
        workspaceDir,
        '--recipients-file',
        recipientsFile,
      ],
      {
        stdout: (t) => createDefaultOut.push(t),
        stderr: () => {},
        sourceFactory: () => createFakeSource(),
      },
    )
    expect(createDefaultExit).toBe(0)
    const createdEu = JSON.parse(createDefaultOut.join(''))
    expect(createdEu.destinationId).toBe('offsite-eu')
    expect(createdEu.storagePrefix).toBe(`dest-eu-token/${createdEu.backupId}`)
    expect(closedTokens).toEqual(['eu-token'])

    // 2. When OM_BACKUP_DEFAULT_DESTINATION is unset, create defaults to first valid destination (local-disk)
    delete process.env.OM_BACKUP_DEFAULT_DESTINATION
    const createFirstOut: string[] = []
    const createFirstExit = await runBackupCli(
      [
        'create',
        '--json',
        '--source-service',
        'src',
        '--workspace',
        workspaceDir,
        '--recipients-file',
        recipientsFile,
      ],
      {
        stdout: (t) => createFirstOut.push(t),
        stderr: () => {},
        sourceFactory: () => createFakeSource(),
      },
    )
    expect(createFirstExit).toBe(0)
    const createdLocal = JSON.parse(createFirstOut.join(''))
    expect(createdLocal.destinationId).toBe('local-disk')
    expect(createdLocal.artifactPath).toBe(join(localDestDir, createdLocal.backupId))
    process.env.OM_BACKUP_DEFAULT_DESTINATION = 'offsite-eu'

    // 3. restore and exercise without --destination/--storage-provider/--artifact FAIL CLOSED with BACKUP_DESTINATION_REQUIRED (exit 3)
    for (const cmd of ['restore', 'exercise'] as const) {
      const out: string[] = []
      const code = await runBackupCli(
        [
          cmd,
          '--json',
          '--artifact-id',
          createdEu.backupId,
          '--trusted-manifest-sha256',
          createdEu.manifestSha256,
          '--target-service',
          'scratch',
          '--confirm-target',
          `confirm-${createdEu.backupId}`,
          '--identity-file',
          identityFile,
          '--workspace',
          workspaceDir,
          ...(cmd === 'exercise' ? ['--checks-file', join(workDir, 'checks.json')] : []),
        ],
        {
          stdout: (t) => out.push(t),
          stderr: () => {},
          targetFactory: () => createFakeTarget([]),
        },
      )
      expect(code).toBe(3)
      expect(JSON.parse(out.join('')).error.code).toBe('BACKUP_DESTINATION_REQUIRED')
    }

    // preflight --operation restore without --destination also fails closed with BACKUP_DESTINATION_REQUIRED
    const preflightMissingDestOut: string[] = []
    const preflightMissingDestExit = await runBackupCli(
      [
        'preflight',
        '--json',
        '--operation',
        'restore',
        '--artifact-id',
        createdEu.backupId,
        '--trusted-manifest-sha256',
        createdEu.manifestSha256,
        '--target-service',
        'scratch',
        '--identity-file',
        identityFile,
        '--workspace',
        workspaceDir,
      ],
      {
        stdout: (t) => preflightMissingDestOut.push(t),
        stderr: () => {},
        targetFactory: () => createFakeTarget([]),
      },
    )
    expect(preflightMissingDestExit).toBe(3)
    expect(JSON.parse(preflightMissingDestOut.join('')).error.code).toBe('BACKUP_DESTINATION_REQUIRED')

    // 4. --destination + conflicting --storage-provider fails closed with BACKUP_DESTINATION_PROVIDER_CONFLICT (exit 3)
    const conflictOut: string[] = []
    const conflictExit = await runBackupCli(
      [
        'create',
        '--json',
        '--destination',
        'offsite-eu',
        '--storage-provider',
        'open-mercato/s3',
        '--source-service',
        'src',
        '--workspace',
        workspaceDir,
        '--recipients-file',
        recipientsFile,
      ],
      {
        stdout: (t) => conflictOut.push(t),
        stderr: () => {},
        sourceFactory: () => createFakeSource(),
      },
    )
    expect(conflictExit).toBe(3)
    expect(JSON.parse(conflictOut.join('')).error.code).toBe('BACKUP_DESTINATION_PROVIDER_CONFLICT')

    // Matching --destination and --storage-provider is allowed
    const matchingOut: string[] = []
    const matchingExit = await runBackupCli(
      [
        'status',
        '--json',
        '--destination',
        'offsite-eu',
        '--storage-provider',
        'acme/scoped-remote',
        '--artifact-id',
        createdEu.backupId,
        '--workspace',
        workspaceDir,
      ],
      { stdout: (t) => matchingOut.push(t), stderr: () => {} },
    )
    expect(matchingExit).toBe(0)
    expect(JSON.parse(matchingOut.join('')).destinationId).toBe('offsite-eu')

    // 5. Unknown --destination fails closed with BACKUP_STORAGE_CONFIG_INVALID (exit 3)
    const unknownOut: string[] = []
    const unknownExit = await runBackupCli(
      [
        'status',
        '--json',
        '--destination',
        'does-not-exist',
        '--artifact-id',
        createdEu.backupId,
        '--workspace',
        workspaceDir,
      ],
      { stdout: (t) => unknownOut.push(t), stderr: () => {} },
    )
    expect(unknownExit).toBe(3)
    expect(JSON.parse(unknownOut.join('')).error.code).toBe('BACKUP_STORAGE_CONFIG_INVALID')

    // 6. Sibling destination with missing scoped token NEVER inherits offsite-eu's token
    const missingTokenOut: string[] = []
    const missingTokenExit = await runBackupCli(
      [
        'create',
        '--json',
        '--destination',
        'offsite-us',
        '--source-service',
        'src',
        '--workspace',
        workspaceDir,
        '--recipients-file',
        recipientsFile,
      ],
      {
        stdout: (t) => missingTokenOut.push(t),
        stderr: () => {},
        sourceFactory: () => createFakeSource(),
      },
    )
    expect(missingTokenExit).toBe(3)
    expect(JSON.parse(missingTokenOut.join('')).error.code).toBe('BACKUP_STORAGE_CONFIG_INVALID')

    // 7. Resolved driver is still closed in finally when an operation fails mid-run
    closedTokens.length = 0
    failNextProbe = true
    const probeFailOut: string[] = []
    const probeFailExit = await runBackupCli(
      [
        'preflight',
        '--json',
        '--operation',
        'create',
        '--destination',
        'offsite-eu',
        '--source-service',
        'src',
        '--workspace',
        workspaceDir,
      ],
      {
        stdout: (t) => probeFailOut.push(t),
        stderr: () => {},
        sourceFactory: () => createFakeSource(),
      },
    )
    expect(probeFailExit).toBe(5)
    expect(JSON.parse(probeFailOut.join('')).error.code).toBe('BACKUP_STORAGE_TRANSPORT_FAILED')
    expect(closedTokens).toEqual(['eu-token'])

    // 8. Explicit --artifact path on restore/preflight bypasses BACKUP_DESTINATION_REQUIRED for 100% legacy BC
    const explicitArtifactOut: string[] = []
    const explicitArtifactExit = await runBackupCli(
      [
        'preflight',
        '--json',
        '--operation',
        'restore',
        '--artifact',
        join(localDestDir, createdLocal.backupId),
        '--trusted-manifest-sha256',
        createdLocal.manifestSha256,
        '--target-service',
        'scratch',
        '--identity-file',
        identityFile,
        '--workspace',
        workspaceDir,
      ],
      {
        stdout: (t) => explicitArtifactOut.push(t),
        stderr: () => {},
        targetFactory: () => createFakeTarget([]),
      },
    )
    expect(explicitArtifactExit).toBe(0)
    expect(JSON.parse(explicitArtifactOut.join('')).confirmationChallenge).toBe(`confirm-${createdLocal.backupId}`)

    // 9. Duplicate built-in destination fingerprint fails closed in static configure and runtime resolve
    const dupInspection = await inspectCliBackupStorageStatic({
      env: {
        OM_BACKUP_DESTINATIONS: 'dir-a,dir-b',
        OM_BACKUP_DEST_DIR_A_PROVIDER: 'open-mercato/directory',
        OM_BACKUP_DEST_DIR_A_OUTPUT_DIR: localDestDir,
        OM_BACKUP_DEST_DIR_B_PROVIDER: 'open-mercato/directory',
        OM_BACKUP_DEST_DIR_B_OUTPUT_DIR: localDestDir,
      },
    })
    expect(dupInspection.destinations?.[0]).toMatchObject({ id: 'dir-a', configured: true })
    expect(dupInspection.destinations?.[1]).toMatchObject({
      id: 'dir-b',
      configured: false,
      errorCode: 'duplicate_target_fingerprint',
    })
    await expect(
      resolveCliBackupStorage({
        command: 'create',
        destinationFlag: 'dir-b',
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
          OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED: 'true',
          OM_BACKUP_DESTINATIONS: 'dir-a,dir-b',
          OM_BACKUP_DEST_DIR_A_PROVIDER: 'open-mercato/directory',
          OM_BACKUP_DEST_DIR_A_OUTPUT_DIR: localDestDir,
          OM_BACKUP_DEST_DIR_B_PROVIDER: 'open-mercato/directory',
          OM_BACKUP_DEST_DIR_B_OUTPUT_DIR: localDestDir,
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_STORAGE_CONFIG_INVALID', exitCode: 3 })

    // 10. Unknown --destination fails closed even when OM_BACKUP_DESTINATIONS is unset
    await expect(
      resolveCliBackupStorage({
        command: 'create',
        destinationFlag: 'unknown-single',
        env: {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
          OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED: 'true',
          OM_BACKUP_OUTPUT_DIR: localDestDir,
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_STORAGE_CONFIG_INVALID', exitCode: 3 })

    // 11. Explicit --storage-provider override while OM_BACKUP_DESTINATIONS is set strips multi-dest env
    // so it resolves the requested top-level provider instead of the default multi-dest target
    const overrideDir = join(workDir, 'cli-override-dir')
    await mkdir(overrideDir, { mode: 0o700 })
    const providerOverride = await resolveCliBackupStorage({
      command: 'create',
      providerFlag: 'open-mercato/directory',
      env: {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
        OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED: 'true',
        OM_BACKUP_DESTINATIONS: 'dir-a,dir-b',
        OM_BACKUP_DEST_DIR_A_PROVIDER: 'open-mercato/directory',
        OM_BACKUP_DEST_DIR_A_OUTPUT_DIR: localDestDir,
        OM_BACKUP_DEST_DIR_B_PROVIDER: 'open-mercato/s3',
        OM_BACKUP_DEST_DIR_B_S3_BUCKET: 'unused-bucket',
        OM_BACKUP_OUTPUT_DIR: overrideDir,
      },
    })
    try {
      expect(providerOverride?.providerId).toBe('open-mercato/directory')
      expect(providerOverride?.outputDir).toBe(overrideDir)
      expect(providerOverride?.destinationId).toBeUndefined()
    } finally {
      await providerOverride?.storage.close?.()
    }
  })
})
