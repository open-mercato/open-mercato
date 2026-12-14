import { PassThrough, Readable } from 'node:stream'
import { chmod, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeBackupStorageDriverContract } from '@open-mercato/enterprise-backup-storage-kit/conformance'
import {
  computeGcsFingerprint,
  createGcsDriverFromClient,
  gcsBackupStorageDriver,
  gcsSettingsSchema,
  readGcsSettingsFromEnv,
} from '../index'

function createInMemoryGcsClient() {
  const objects = new Map<string, Buffer>()
  return {
    bucket() {
      return {
        async exists(): Promise<[boolean]> {
          return [true]
        },
        file(name: string) {
          return {
            name,
            async exists(): Promise<[boolean]> {
              return [objects.has(name)]
            },
            createWriteStream() {
              const stream = new PassThrough()
              const chunks: Buffer[] = []
              stream.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
              stream.on('finish', () => {
                objects.set(name, Buffer.concat(chunks))
              })
              return stream
            },
            createReadStream() {
              const buf = objects.get(name) ?? Buffer.alloc(0)
              return Readable.from([buf])
            },
            async delete() {
              objects.delete(name)
            },
          }
        },
        async getFiles(options?: { prefix?: string }) {
          const prefix = options?.prefix ?? ''
          const matching = [...objects.keys()]
            .filter((k) => k.startsWith(prefix))
            .map((k) => this.file(k))
          return [matching, null] as [typeof matching, { pageToken: string } | null]
        },
      }
    },
  }
}

describe('@open-mercato/enterprise-backup-storage-gcs', () => {
  const prevEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES
  const prevBackups = process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS
  let workDir: string

  beforeEach(async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = 'true'
    workDir = await mkdtemp(join(tmpdir(), 'om-gcs-test-'))
    await chmod(workDir, 0o700)
  })

  afterEach(async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = prevEnterprise
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = prevBackups
    await rm(workDir, { recursive: true, force: true })
  })

  it('refuses loose-permission or symlinked OM_BACKUP_GCS_KEY_FILE before reading', async () => {
    const looseKey = join(workDir, 'sa.json')
    await writeFile(looseKey, '{}', { mode: 0o644 })
    await chmod(looseKey, 0o644)

    await expect(
      gcsBackupStorageDriver.create(
        { bucket: 'prod-gcs', prefix: 'backups', keyFilename: looseKey },
        { logger: { debug() {}, info() {}, warn() {}, error() {} } },
      ),
    ).rejects.toThrow(/0600/)

    const strictKey = join(workDir, 'strict.json')
    await writeFile(strictKey, '{}', { mode: 0o600 })
    const linkKey = join(workDir, 'link.json')
    await symlink(strictKey, linkKey)

    await expect(
      gcsBackupStorageDriver.create(
        { bucket: 'prod-gcs', prefix: 'backups', keyFilename: linkKey },
        { logger: { debug() {}, info() {}, warn() {}, error() {} } },
      ),
    ).rejects.toThrow(/non-symlink/)
  })

  it('parses env vars and produces deterministic canonical fingerprints', () => {
    const raw = readGcsSettingsFromEnv({
      OM_BACKUP_GCS_BUCKET: 'my-gcs-bucket',
      OM_BACKUP_GCS_PREFIX: '/db-backups/',
    })
    const parsed = gcsBackupStorageDriver.settingsSchema.safeParse(raw)
    expect(parsed.success).toBe(true)
    const fp1 = computeGcsFingerprint({ bucket: 'my-gcs-bucket', prefix: 'db-backups' })
    const fp2 = computeGcsFingerprint({ bucket: 'my-gcs-bucket', prefix: '/db-backups/' })
    expect(fp1).toBe(fp2)
  })

  it.each(['abort', 'timeout'] as const)('ends a pending bucket probe on %s', async (stop) => {
    const reason = new Error('test cancellation')
    const controller = new AbortController()
    const client = createInMemoryGcsClient()
    const bucket = client.bucket()
    const exists = jest.spyOn(bucket, 'exists').mockImplementation(() => new Promise(() => {
      if (stop === 'abort') controller.abort(reason)
    }))
    const getFiles = jest.spyOn(bucket, 'getFiles')
    const settings = gcsSettingsSchema.parse(readGcsSettingsFromEnv({
      OM_BACKUP_GCS_BUCKET: 'prod-gcs',
      OM_BACKUP_GCS_TIMEOUT_MS: stop === 'timeout' ? '20' : '10000',
    }))
    const driver = createGcsDriverFromClient(settings, { bucket: () => bucket })
    const staticDescriptor = gcsBackupStorageDriver.resolveStaticDescriptor!({
      ...settings,
      keyFilename: '/unused/test-key-file',
    })
    expect(staticDescriptor).toEqual(driver.descriptor)
    expect(staticDescriptor.fingerprint).toBe(computeGcsFingerprint(settings))

    await expect(driver.probe('read', controller.signal)).resolves.toMatchObject(
      stop === 'timeout' ? { ok: false, code: 'timeout' } : { ok: false, detail: expect.stringContaining(reason.message) },
    )
    expect(exists).toHaveBeenCalledTimes(1)
    expect(getFiles).not.toHaveBeenCalled()
  })

  it('cancels a pending listing after consuming the previous page', async () => {
    const controller = new AbortController()
    const bucket = createInMemoryGcsClient().bucket()
    const getFiles = jest.spyOn(bucket, 'getFiles')
      .mockResolvedValueOnce([[bucket.file('backups/test/manifest.json')], { pageToken: 'next' }])
      .mockImplementationOnce(() => new Promise(() => {
        controller.abort(new Error('test listing cancellation'))
      }))
    const driver = createGcsDriverFromClient(
      { bucket: 'prod-gcs', prefix: 'backups' },
      { bucket: () => bucket },
    )

    await expect(driver.listUploadedPaths('backups/test', controller.signal)).rejects.toThrow('test listing cancellation')
    expect(getFiles).toHaveBeenNthCalledWith(1, { prefix: 'backups/test/', autoPaginate: false })
    expect(getFiles).toHaveBeenNthCalledWith(2, { prefix: 'backups/test/', autoPaginate: false, pageToken: 'next' })
  })

  it.each(['abort', 'timeout'] as const)('destroys a stalled download and removes staging output on %s', async (stop) => {
    const controller = new AbortController()
    const bucket = createInMemoryGcsClient().bucket()
    const file = bucket.file('backups/test/archive')
    const stream = new Readable({
      read() {
        if (stop === 'abort') controller.abort(new Error('test cancellation'))
      },
    })
    jest.spyOn(bucket, 'file').mockReturnValue(file)
    jest.spyOn(file, 'exists').mockResolvedValue([true])
    jest.spyOn(file, 'createReadStream').mockReturnValue(stream)
    const settings = gcsSettingsSchema.parse(readGcsSettingsFromEnv({
      OM_BACKUP_GCS_BUCKET: 'prod-gcs',
      OM_BACKUP_GCS_TIMEOUT_MS: stop === 'timeout' ? '100' : '10000',
    }))
    const driver = createGcsDriverFromClient(settings, { bucket: () => bucket })

    await expect(driver.downloadFile('backups/test', 'archive', join(workDir, 'archive'), {
      signal: controller.signal,
    })).rejects.toMatchObject({ code: stop === 'timeout' ? 'timeout' : 'download_failed' })
    expect(stream.destroyed).toBe(true)
    await expect(readdir(workDir)).resolves.toEqual([])
  })

  describeBackupStorageDriverContract('gcs (in-memory mock)', async () => {
    const client = createInMemoryGcsClient()
    const driver = createGcsDriverFromClient(
      { bucket: 'test-gcs-bucket', prefix: 'backups' },
      client,
    )
    return { driver }
  })
})
