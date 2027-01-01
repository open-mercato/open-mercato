import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import {
  defineStorageProviderRegistration,
  isStorageDriverError,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
  validateStorageDriverPackageMetadata,
  type StorageDriverInstance,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  getStorageProviderCatalog,
  normalizeStorageProviderBinding,
  resetStorageHostForTests,
  resolveStorageProvider,
} from '@open-mercato/shared/lib/storage/storage-host'
import { createStorageProviderService } from '@open-mercato/shared/lib/storage/storage-service'
import {
  ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV,
  ENTERPRISE_MODULES_ENV,
} from '@open-mercato/enterprise-storage-kit'
import { describeEnterpriseStorageDriverContract } from '@open-mercato/enterprise-storage-kit/conformance'
import packageJson from '../../package.json'
import gcsStorageDriver, {
  GCS_ALLOWED_CREDENTIAL_PREFIXES_ENV,
  GCS_DRIVER_KEY,
  GCS_PROVIDER_ID,
  GcsStorageDriver,
  createGcsStorageDriverDefinition,
  gcsConfigSchema,
  gcsSettingsSchema,
  normalizeGcsBinding,
  readGcsSettingsFromEnv,
  resolveGcsAuth,
  scrubGcsSecrets,
  type GcsBucketLike,
  type GcsFileLike,
  type GcsStorageClientConfig,
  type GcsStorageFactory,
  type GcsStorageLike,
} from '../index'

const TEST_ORG_ID = '11111111-1111-4111-8111-111111111111'
const TEST_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const SILENT_LOGGER = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

interface StoredGcsObject {
  body: Buffer
  contentType: string
  updated: string
  generation: number
}

interface MockGcsHarness {
  readonly objects: Map<string, StoredGcsObject>
  readonly createdConfigs: GcsStorageClientConfig[]
  readonly saveCalls: Array<{ name: string; options?: Record<string, unknown> }>
  readonly writeStreamCalls: Array<{
    name: string
    options?: Record<string, unknown>
    stream: Writable
  }>
  readonly deleteCalls: Array<{ name: string; options?: { ignoreNotFound?: boolean } }>
  readonly signedUrlCalls: Array<{ name: string; config: Record<string, unknown> }>
  bucketExists: boolean
  nextBucketExistsError: unknown
  nextGetFilesError: unknown
  nextSaveError: unknown
  nextWriteStreamError: unknown
  nextDownloadError: unknown
  nextReadStreamError: unknown
  nextDeleteError: unknown
  nextSignedUrlError: unknown
  omitFileExistsMethod: boolean
  readonly factory: GcsStorageFactory
}

function makeGcsError(code: number, message: string, reason?: string): Error & {
  code: number
  errors?: Array<{ reason: string }>
} {
  const err = new Error(message) as Error & { code: number; errors?: Array<{ reason: string }> }
  err.code = code
  if (reason) {
    err.errors = [{ reason }]
  }
  return err
}

function createMockGcsHarness(defaultBucket = 'om-gcs-test-bucket'): MockGcsHarness {
  const objects = new Map<string, StoredGcsObject>()
  const createdConfigs: GcsStorageClientConfig[] = []
  const saveCalls: Array<{ name: string; options?: Record<string, unknown> }> = []
  const writeStreamCalls: Array<{
    name: string
    options?: Record<string, unknown>
    stream: Writable
  }> = []
  const deleteCalls: Array<{ name: string; options?: { ignoreNotFound?: boolean } }> = []
  const signedUrlCalls: Array<{ name: string; config: Record<string, unknown> }> = []

  const harness: MockGcsHarness = {
    objects,
    createdConfigs,
    saveCalls,
    writeStreamCalls,
    deleteCalls,
    signedUrlCalls,
    bucketExists: true,
    nextBucketExistsError: null,
    nextGetFilesError: null,
    nextSaveError: null,
    nextWriteStreamError: null,
    nextDownloadError: null,
    nextReadStreamError: null,
    nextDeleteError: null,
    nextSignedUrlError: null,
    omitFileExistsMethod: false,
    factory: (config: GcsStorageClientConfig): GcsStorageLike => {
      createdConfigs.push(config)
      return {
        bucket(bucketName: string): GcsBucketLike {
          const makeFile = (name: string): GcsFileLike => {
            const current = objects.get(name)
            const fileObj: GcsFileLike = {
              name,
              get metadata() {
                const entry = objects.get(name)
                if (!entry) return undefined
                return {
                  size: String(entry.body.byteLength),
                  contentType: entry.contentType,
                  updated: entry.updated,
                  generation: String(entry.generation),
                }
              },
              async save(data, options) {
                saveCalls.push({ name, options: options as Record<string, unknown> | undefined })
                if (harness.nextSaveError) {
                  const err = harness.nextSaveError
                  harness.nextSaveError = null
                  throw err
                }
                if (options?.preconditionOpts?.ifGenerationMatch === 0 && objects.has(name)) {
                  throw makeGcsError(
                    412,
                    'At least one of the pre-conditions you specified did not hold.',
                    'conditionNotMet',
                  )
                }
                const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, 'utf8')
                objects.set(name, {
                  body: buf,
                  contentType: options?.contentType ?? 'application/octet-stream',
                  updated: new Date().toISOString(),
                  generation: (current?.generation ?? 0) + 1,
                })
              },
              createWriteStream(options) {
                const chunks: Buffer[] = []
                let failed = false
                const writable = new Writable({
                  write(chunk, _encoding, callback) {
                    if (harness.nextWriteStreamError) {
                      const err = harness.nextWriteStreamError
                      harness.nextWriteStreamError = null
                      failed = true
                      callback(err instanceof Error ? err : new Error(String(err)))
                      return
                    }
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
                    callback()
                  },
                  final(callback) {
                    if (failed) {
                      callback()
                      return
                    }
                    if (options?.preconditionOpts?.ifGenerationMatch === 0 && objects.has(name)) {
                      callback(
                        makeGcsError(
                          412,
                          'Precondition Failed (ifGenerationMatch: 0)',
                          'conditionNotMet',
                        ),
                      )
                      return
                    }
                    objects.set(name, {
                      body: Buffer.concat(chunks),
                      contentType: options?.contentType ?? 'application/octet-stream',
                      updated: new Date().toISOString(),
                      generation: (objects.get(name)?.generation ?? 0) + 1,
                    })
                    callback()
                  },
                })
                writeStreamCalls.push({
                  name,
                  options: options as Record<string, unknown> | undefined,
                  stream: writable,
                })
                return writable
              },
              async download() {
                if (harness.nextDownloadError) {
                  const err = harness.nextDownloadError
                  harness.nextDownloadError = null
                  throw err
                }
                const entry = objects.get(name)
                if (!entry) {
                  throw makeGcsError(404, `No such object: ${bucketName}/${name}`, 'notFound')
                }
                return [Buffer.from(entry.body)]
              },
              createReadStream() {
                if (harness.nextReadStreamError) {
                  const err = harness.nextReadStreamError
                  harness.nextReadStreamError = null
                  const broken = new PassThrough()
                  queueMicrotask(() => {
                    broken.destroy(err instanceof Error ? err : new Error(String(err)))
                  })
                  return broken
                }
                const entry = objects.get(name)
                if (!entry) {
                  const missing = new PassThrough()
                  queueMicrotask(() => {
                    missing.destroy(
                      makeGcsError(404, `No such object: ${bucketName}/${name}`, 'notFound'),
                    )
                  })
                  return missing
                }
                return Readable.from([Buffer.from(entry.body)])
              },
              async delete(options) {
                deleteCalls.push({ name, options })
                if (harness.nextDeleteError) {
                  const err = harness.nextDeleteError
                  harness.nextDeleteError = null
                  throw err
                }
                if (!objects.has(name) && !options?.ignoreNotFound) {
                  throw makeGcsError(404, `No such object: ${bucketName}/${name}`, 'notFound')
                }
                objects.delete(name)
                return [{}]
              },
              async getSignedUrl(signConfig) {
                signedUrlCalls.push({ name, config: signConfig as Record<string, unknown> })
                if (harness.nextSignedUrlError) {
                  const err = harness.nextSignedUrlError
                  harness.nextSignedUrlError = null
                  throw err
                }
                const encodedKey = name
                  .split('/')
                  .map((seg) => encodeURIComponent(seg))
                  .join('/')
                const base = config.apiEndpoint ?? 'https://storage.googleapis.com'
                const targetBucket = bucketName || defaultBucket
                return [
                  `${base}/${encodeURIComponent(targetBucket)}/${encodedKey}?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Action=${signConfig.action}`,
                ]
              },
              ...(harness.omitFileExistsMethod
                ? {}
                : {
                    async exists(): Promise<[boolean]> {
                      return [objects.has(name)]
                    },
                  }),
            }
            return fileObj
          }

          return {
            async exists(): Promise<[boolean]> {
              if (harness.nextBucketExistsError) {
                const err = harness.nextBucketExistsError
                harness.nextBucketExistsError = null
                throw err
              }
              return [harness.bucketExists]
            },
            file(name: string) {
              return makeFile(name)
            },
            async getFiles(options) {
              if (harness.nextGetFilesError) {
                const err = harness.nextGetFilesError
                harness.nextGetFilesError = null
                throw err
              }
              const prefix = options?.prefix ?? ''
              const maxResults = options?.maxResults ?? 1000
              const startIdx = options?.pageToken ? Number.parseInt(options.pageToken, 10) : 0
              const matchedKeys = Array.from(objects.keys())
                .filter((key) => key.startsWith(prefix))
                .sort((a, b) => a.localeCompare(b))
              const pageKeys = matchedKeys.slice(startIdx, startIdx + maxResults)
              const hasMore = startIdx + maxResults < matchedKeys.length
              const nextQuery = hasMore ? { pageToken: String(startIdx + maxResults) } : null
              return [pageKeys.map((key) => makeFile(key)), nextQuery]
            },
          }
        },
      }
    },
  }

  return harness
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

describe('@open-mercato/enterprise-storage-gcs', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'om-gcs-driver-test-'))
    await fs.chmod(workDir, 0o700)
  })

  afterEach(async () => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
    await fs.rm(workDir, { recursive: true, force: true })
  })

  describe('Enterprise packaging & static metadata contract', () => {
    it('declares commercial Enterprise packaging and valid openMercato.storageDriver metadata', async () => {
      expect(packageJson.name).toBe('@open-mercato/enterprise-storage-gcs')
      expect(packageJson.private).toBe(true)
      expect(packageJson.license).toBe('SEE LICENSE IN LICENSE.md')
      expect(packageJson.publishConfig).toEqual({ access: 'restricted' })
      expect(packageJson.repository.directory).toBe('packages/enterprise-storage-gcs')
      expect(packageJson.exports['.']).toEqual({
        types: './src/index.ts',
        default: './dist/index.js',
      })
      expect(packageJson.exports['./package.json']).toBe('./package.json')
      expect(packageJson.dependencies['@google-cloud/storage']).toBe('^7.19.0')
      expect(packageJson.dependencies['@open-mercato/enterprise-storage-kit']).toBe('workspace:*')
      expect(packageJson.dependencies['@open-mercato/shared']).toBe('workspace:*')
      expect(packageJson.dependencies.zod).toBe('^4.6.6')

      const licensePath = join(__dirname, '../../LICENSE.md')
      const licenseText = await fs.readFile(licensePath, 'utf8')
      expect(licenseText).toContain('@open-mercato/enterprise-storage-gcs')
      expect(licenseText).toContain('commercial license')

      const validated = validateStorageDriverPackageMetadata(packageJson)
      expect(validated.driver.contractVersion).toBe(1)
      expect(validated.driver.id).toBe(GCS_PROVIDER_ID)
      expect(validated.driver.driverKey).toBe(GCS_DRIVER_KEY)
      expect(validated.driver.mode).toBe('remote')
      expect(validated.driver.edition).toBe('enterprise')
      expect(validated.driver.credentialModes).toEqual(['workload_identity', 'env'])
      expect(validated.driver.capabilities).toEqual({
        streamingUpload: true,
        streamingDownload: true,
        conditionalCreateOnly: true,
        signedUrls: true,
        listObjects: true,
        pendingUploadCleanup: true,
      })

      const fieldKeys = validated.driver.configFields.map((f) => f.key)
      expect(fieldKeys).toEqual(['bucket', 'pathPrefix', 'credentialsEnvPrefix'])
      const bucketField = validated.driver.configFields.find((f) => f.key === 'bucket')
      expect(bucketField?.superAdminOrAllowlistedOnly).toBe(true)
      const credsPrefixField = validated.driver.configFields.find(
        (f) => f.key === 'credentialsEnvPrefix',
      )
      expect(credsPrefixField?.superAdminOrAllowlistedOnly).toBe(true)

      const requiredEnvVars = validated.driver.requiredEnv.map((e) => e.envVar)
      expect(requiredEnvVars).toEqual(['OM_STORAGE_GCS_BUCKET'])
    })
  })

  describe('Env parsing & binding normalization', () => {
    it('parses OM_STORAGE_GCS_* env settings and normalizes bindings deterministically', () => {
      const raw = readGcsSettingsFromEnv({
        OM_STORAGE_GCS_BUCKET: 'prod-gcs-bucket',
        OM_STORAGE_GCS_PROJECT_ID: 'my-gcp-project',
        OM_STORAGE_GCS_KEY_FILE: '/var/secrets/gcs-sa.json',
        OM_STORAGE_GCS_PATH_PREFIX: '/invoices/',
        OM_STORAGE_GCS_ENDPOINT: 'https://gcs-vpc.example.com///',
        OM_STORAGE_GCS_ALLOWED_CREDENTIAL_PREFIXES: 'TENANT_A, TENANT_B',
        OM_STORAGE_GCS_TIMEOUT_MS: '45000',
      })
      const parsed = gcsSettingsSchema.safeParse(raw)
      expect(parsed.success).toBe(true)
      if (!parsed.success) return

      expect(parsed.data.bucket).toBe('prod-gcs-bucket')
      expect(parsed.data.projectId).toBe('my-gcp-project')
      expect(parsed.data.keyFile).toBe('/var/secrets/gcs-sa.json')
      expect(parsed.data.allowedCredentialPrefixes).toEqual(['TENANT_A', 'TENANT_B'])
      expect(parsed.data.timeoutMs).toBe(45000)

      const b1 = normalizeGcsBinding({
        settings: parsed.data,
        config: { pathPrefix: '/invoices/' },
      })
      const b2 = normalizeGcsBinding({
        settings: parsed.data,
        config: { pathPrefix: 'invoices', bucket: 'prod-gcs-bucket' },
      })
      expect(b1).toEqual(b2)
      expect(b1).toEqual({
        bucket: 'prod-gcs-bucket',
        projectId: 'my-gcp-project',
        endpoint: 'https://gcs-vpc.example.com',
        pathPrefix: 'invoices',
        credentialsEnvPrefix: '',
      })

      const bOtherBucket = normalizeGcsBinding({
        settings: parsed.data,
        config: { bucket: 'other-gcs-bucket' },
      })
      expect(bOtherBucket).not.toEqual(b1)

      const bOtherCreds = normalizeGcsBinding({
        settings: parsed.data,
        config: { credentialsEnvPrefix: 'TENANT_A' },
      })
      expect(bOtherCreds).not.toEqual(b1)
    })
  })

  describe('Auth precedence, 0600 non-symlink custody checks & ADC fallback', () => {
    it('follows strict auth precedence: {PREFIX}_KEY_FILE -> OM_STORAGE_GCS_KEY_FILE -> GCP ADC/Workload Identity', async () => {
      const defaultKey = join(workDir, 'default-sa.json')
      const prefixedKey = join(workDir, 'tenant-a-sa.json')
      await fs.writeFile(defaultKey, '{"type":"service_account"}', { mode: 0o600 })
      await fs.chmod(defaultKey, 0o600)
      await fs.writeFile(prefixedKey, '{"type":"service_account"}', { mode: 0o600 })
      await fs.chmod(prefixedKey, 0o600)

      // 1. {PREFIX}_KEY_FILE wins over OM_STORAGE_GCS_KEY_FILE
      const harnessPrefixed = createMockGcsHarness('prod-gcs')
      const prefixedDriver = await GcsStorageDriver.create({
        settings: { bucket: 'prod-gcs', projectId: 'proj-1', keyFile: defaultKey },
        config: { credentialsEnvPrefix: 'TENANT_A' },
        env: {
          [ENTERPRISE_MODULES_ENV]: 'true',
          [GCS_ALLOWED_CREDENTIAL_PREFIXES_ENV]: 'TENANT_A',
          TENANT_A_KEY_FILE: prefixedKey,
        },
        isSuperAdmin: false,
        storageFactory: harnessPrefixed.factory,
      })
      expect(prefixedDriver.getAuthMode()).toBe('key_file')
      expect(prefixedDriver.getKeyFilename()).toBe(prefixedKey)
      expect(harnessPrefixed.createdConfigs[0]).toMatchObject({
        projectId: 'proj-1',
        keyFilename: prefixedKey,
      })

      // 2. OM_STORAGE_GCS_KEY_FILE used when no prefix set
      const harnessDefault = createMockGcsHarness('prod-gcs')
      const defaultDriver = await GcsStorageDriver.create({
        settings: { bucket: 'prod-gcs', keyFile: defaultKey },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        storageFactory: harnessDefault.factory,
      })
      expect(defaultDriver.getAuthMode()).toBe('key_file')
      expect(defaultDriver.getKeyFilename()).toBe(defaultKey)
      expect(harnessDefault.createdConfigs[0]?.keyFilename).toBe(defaultKey)

      // 3. ADC / Workload Identity fallback when neither key file is set
      const harnessAdc = createMockGcsHarness('prod-gcs')
      const adcDriver = await GcsStorageDriver.create({
        settings: { bucket: 'prod-gcs', projectId: 'wi-project' },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        storageFactory: harnessAdc.factory,
      })
      expect(adcDriver.getAuthMode()).toBe('workload_identity')
      expect(adcDriver.getKeyFilename()).toBeUndefined()
      expect(harnessAdc.createdConfigs[0]).not.toHaveProperty('keyFilename')
      expect(harnessAdc.createdConfigs[0]?.projectId).toBe('wi-project')
    })

    it('rejects loose 0644, executable 0700, relative, missing, and symlinked key files BEFORE calling Storage factory', async () => {
      const looseKey = join(workDir, 'loose.json')
      await fs.writeFile(looseKey, '{}', { mode: 0o644 })
      await fs.chmod(looseKey, 0o644)

      const execKey = join(workDir, 'exec.json')
      await fs.writeFile(execKey, '{}', { mode: 0o700 })
      await fs.chmod(execKey, 0o700)

      const strictKey = join(workDir, 'strict.json')
      await fs.writeFile(strictKey, '{}', { mode: 0o600 })
      await fs.chmod(strictKey, 0o600)
      const symlinkKey = join(workDir, 'symlink.json')
      await fs.symlink(strictKey, symlinkKey)

      const missingKey = join(workDir, 'does-not-exist.json')

      for (const badPath of [looseKey, execKey, symlinkKey, missingKey, 'relative/key.json']) {
        const factorySpy = jest.fn()
        await expect(
          GcsStorageDriver.create({
            settings: { bucket: 'prod-gcs', keyFile: badPath },
            env: { [ENTERPRISE_MODULES_ENV]: 'true' },
            storageFactory: factorySpy,
          }),
        ).rejects.toMatchObject({ code: 'custody_permissions_unsafe' })
        expect(factorySpy).not.toHaveBeenCalled()
      }

      // Also enforced for {PREFIX}_KEY_FILE before opening
      const factorySpy = jest.fn()
      await expect(
        GcsStorageDriver.create({
          settings: { bucket: 'prod-gcs' },
          config: { credentialsEnvPrefix: 'TENANT_BAD' },
          env: {
            [ENTERPRISE_MODULES_ENV]: 'true',
            [GCS_ALLOWED_CREDENTIAL_PREFIXES_ENV]: 'TENANT_BAD',
            TENANT_BAD_KEY_FILE: symlinkKey,
          },
          isSuperAdmin: false,
          storageFactory: factorySpy,
        }),
      ).rejects.toMatchObject({ code: 'custody_permissions_unsafe' })
      expect(factorySpy).not.toHaveBeenCalled()
    })

    it('enforces superadmin / allowlist policy, fail-closed undefined isSuperAdmin, Enterprise gate, and missing env var rejection for credentialsEnvPrefix', async () => {
      const validKey = join(workDir, 'admin-sa.json')
      await fs.writeFile(validKey, '{}', { mode: 0o600 })
      await fs.chmod(validKey, 0o600)
      const enterpriseEnv = { [ENTERPRISE_MODULES_ENV]: 'true' }

      // Exported resolveGcsAuth enforces Enterprise edition gate
      await expect(
        resolveGcsAuth({
          settings: { bucket: 'prod-gcs' },
          env: { [ENTERPRISE_MODULES_ENV]: 'false' },
        }),
      ).rejects.toMatchObject({ code: 'edition_unavailable' })

      // Non-superadmin without allowlist -> permission_denied
      await expect(
        resolveGcsAuth({
          settings: { bucket: 'prod-gcs' },
          credentialsEnvPrefix: 'TENANT_UNALLOWED',
          env: { ...enterpriseEnv, TENANT_UNALLOWED_KEY_FILE: validKey },
          isSuperAdmin: false,
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      // Undefined isSuperAdmin without allowlist -> fails closed with permission_denied
      await expect(
        resolveGcsAuth({
          settings: { bucket: 'prod-gcs' },
          credentialsEnvPrefix: 'TENANT_UNALLOWED',
          env: { ...enterpriseEnv, TENANT_UNALLOWED_KEY_FILE: validKey },
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      expect(
        () =>
          new GcsStorageDriver({
            settings: { bucket: 'prod-gcs' },
            config: { credentialsEnvPrefix: 'TENANT_UNALLOWED' },
            env: { ...enterpriseEnv, TENANT_UNALLOWED_KEY_FILE: validKey },
          }),
      ).toThrow(expect.objectContaining({ code: 'permission_denied' }))

      // Definition create() without host.isSuperAdmin fails closed for non-allowlisted prefix
      const factorySpy = jest.fn()
      const def = createGcsStorageDriverDefinition({ storageFactory: factorySpy })
      await expect(
        def.create(
          {
            settings: { bucket: 'prod-gcs' },
            config: { credentialsEnvPrefix: 'TENANT_UNALLOWED' },
            rawConfig: { credentialsEnvPrefix: 'TENANT_UNALLOWED' },
          },
          {
            logger: SILENT_LOGGER,
            env: { ...enterpriseEnv, TENANT_UNALLOWED_KEY_FILE: validKey },
          },
        ),
      ).rejects.toMatchObject({ code: 'permission_denied' })
      expect(factorySpy).not.toHaveBeenCalled()

      // Undefined isSuperAdmin WITH allowlisted prefix succeeds
      const allowlistedAuth = await resolveGcsAuth({
        settings: { bucket: 'prod-gcs', allowedCredentialPrefixes: ['TENANT_ALLOWED'] },
        credentialsEnvPrefix: 'TENANT_ALLOWED',
        env: { ...enterpriseEnv, TENANT_ALLOWED_KEY_FILE: validKey },
      })
      expect(allowlistedAuth).toEqual({ authMode: 'key_file', keyFilename: validKey })

      // Superadmin without allowlist succeeds
      const superAuth = await resolveGcsAuth({
        settings: { bucket: 'prod-gcs' },
        credentialsEnvPrefix: 'ADMIN_GCS',
        env: { ...enterpriseEnv, ADMIN_GCS_KEY_FILE: validKey },
        isSuperAdmin: true,
      })
      expect(superAuth).toEqual({ authMode: 'key_file', keyFilename: validKey })
    })

    it('restricts tenant-chosen bucket overrides when using operator credentials', async () => {
      const enterpriseEnv = { [ENTERPRISE_MODULES_ENV]: 'true' }

      // Non-superadmin or undefined isSuperAdmin cannot override bucket to another bucket
      for (const superAdminFlag of [false, undefined] as const) {
        expect(
          () =>
            new GcsStorageDriver({
              settings: { bucket: 'prod-gcs' },
              config: { bucket: 'operator-backup-bucket' },
              env: enterpriseEnv,
              ...(superAdminFlag !== undefined ? { isSuperAdmin: superAdminFlag } : {}),
            }),
        ).toThrow(expect.objectContaining({ code: 'permission_denied' }))
      }

      // Same bucket as operator default is allowed
      const sameBucketDriver = new GcsStorageDriver({
        settings: { bucket: 'prod-gcs' },
        config: { bucket: 'prod-gcs' },
        env: enterpriseEnv,
        isSuperAdmin: false,
      })
      expect(sameBucketDriver.getBucket()).toBe('prod-gcs')

      // Allowlisted bucket via OM_STORAGE_GCS_ALLOWED_BUCKETS is allowed
      const allowlistedDriver = new GcsStorageDriver({
        settings: { bucket: 'prod-gcs' },
        config: { bucket: 'tenant-approved-bucket' },
        env: { ...enterpriseEnv, OM_STORAGE_GCS_ALLOWED_BUCKETS: 'tenant-approved-bucket' },
        isSuperAdmin: false,
      })
      expect(allowlistedDriver.getBucket()).toBe('tenant-approved-bucket')

      // Superadmin can choose a custom bucket
      const superDriver = new GcsStorageDriver({
        settings: { bucket: 'prod-gcs' },
        config: { bucket: 'superadmin-bucket' },
        env: enterpriseEnv,
        isSuperAdmin: true,
      })
      expect(superDriver.getBucket()).toBe('superadmin-bucket')

      // Definition create() does not elevate trustedPartition to isSuperAdmin
      const factorySpy = jest.fn()
      const def = createGcsStorageDriverDefinition({ storageFactory: factorySpy })
      await expect(
        def.create(
          {
            settings: { bucket: 'prod-gcs' },
            config: { bucket: 'operator-backup-bucket' },
            rawConfig: { bucket: 'operator-backup-bucket' },
          },
          {
            logger: SILENT_LOGGER,
            env: enterpriseEnv,
            trustedPartition: true,
          } as Parameters<typeof def.create>[1],
        ),
      ).rejects.toMatchObject({ code: 'permission_denied' })
      expect(factorySpy).not.toHaveBeenCalled()

      // Allowlisted prefix with missing {PREFIX}_KEY_FILE fails closed with invalid_config
      await expect(
        resolveGcsAuth({
          settings: { bucket: 'prod-gcs', allowedCredentialPrefixes: ['MISSING_PREFIX'] },
          credentialsEnvPrefix: 'MISSING_PREFIX',
          env: enterpriseEnv,
          isSuperAdmin: false,
        }),
      ).rejects.toMatchObject({
        code: 'invalid_config',
        missing: ['MISSING_PREFIX_KEY_FILE'],
      })
    })

    it('validates GOOGLE_APPLICATION_CREDENTIALS custody (0600 non-symlink) BEFORE instantiating Storage on ADC fallback', async () => {
      const strictKey = join(workDir, 'adc-strict.json')
      await fs.writeFile(strictKey, '{"type":"service_account"}', { mode: 0o600 })
      await fs.chmod(strictKey, 0o600)

      const looseKey = join(workDir, 'adc-loose.json')
      await fs.writeFile(looseKey, '{"type":"service_account"}', { mode: 0o644 })
      await fs.chmod(looseKey, 0o644)

      const symlinkKey = join(workDir, 'adc-symlink.json')
      await fs.symlink(strictKey, symlinkKey)

      const prevAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS
      try {
        // 1. Unsafe process.env.GOOGLE_APPLICATION_CREDENTIALS (0644 and symlink) rejected BEFORE Storage factory
        for (const badPath of [looseKey, symlinkKey]) {
          process.env.GOOGLE_APPLICATION_CREDENTIALS = badPath
          const factorySpy = jest.fn()
          await expect(
            GcsStorageDriver.create({
              settings: { bucket: 'prod-gcs' },
              env: { [ENTERPRISE_MODULES_ENV]: 'true' },
              storageFactory: factorySpy,
            }),
          ).rejects.toMatchObject({ code: 'custody_permissions_unsafe' })
          expect(factorySpy).not.toHaveBeenCalled()
        }

        // 2. Unsafe options.env.GOOGLE_APPLICATION_CREDENTIALS rejected before Storage factory
        delete process.env.GOOGLE_APPLICATION_CREDENTIALS
        const envFactorySpy = jest.fn()
        await expect(
          GcsStorageDriver.create({
            settings: { bucket: 'prod-gcs' },
            env: {
              [ENTERPRISE_MODULES_ENV]: 'true',
              GOOGLE_APPLICATION_CREDENTIALS: looseKey,
            },
            storageFactory: envFactorySpy,
          }),
        ).rejects.toMatchObject({ code: 'custody_permissions_unsafe' })
        expect(envFactorySpy).not.toHaveBeenCalled()

        // 3. Valid 0600 non-symlink process.env.GOOGLE_APPLICATION_CREDENTIALS succeeds in ADC mode
        process.env.GOOGLE_APPLICATION_CREDENTIALS = strictKey
        const harness = createMockGcsHarness('prod-gcs')
        const driver = await GcsStorageDriver.create({
          settings: { bucket: 'prod-gcs' },
          env: { [ENTERPRISE_MODULES_ENV]: 'true' },
          storageFactory: harness.factory,
        })
        expect(driver.getAuthMode()).toBe('workload_identity')
        expect(driver.getKeyFilename()).toBeUndefined()
        expect(harness.createdConfigs).toHaveLength(1)
      } finally {
        if (prevAdc === undefined) {
          delete process.env.GOOGLE_APPLICATION_CREDENTIALS
        } else {
          process.env.GOOGLE_APPLICATION_CREDENTIALS = prevAdc
        }
      }
    })
  })

  describe('Fail-closed config, SSRF blocking & Enterprise edition gates', () => {
    it('rejects secret keys, endpoint/keyFile overrides, pathPrefix traversal, and unknown keys in config', () => {
      const forbiddenConfigs: Array<Record<string, unknown>> = [
        { privateKey: '-----BEGIN PRIVATE KEY-----' },
        { credentialsJson: '{"private_key":"secret"}' },
        { password: 'pw' },
        { token: 'tok' },
        { apiKey: 'ak' },
        { endpoint: 'https://evil.example.com' },
        { apiEndpoint: 'https://evil.example.com' },
        { publicBaseUrl: 'https://cdn.evil.example.com' },
        { keyFile: '/etc/passwd' },
        { keyFilename: '/etc/passwd' },
        { pathPrefix: '../escape' },
        { unknownKey: 'nope' },
      ]

      for (const badConfig of forbiddenConfigs) {
        expect(gcsConfigSchema.safeParse(badConfig).success).toBe(false)
        expect(
          gcsStorageDriver.validateConfig({
            config: badConfig,
            settings: { bucket: 'prod-gcs' },
            stage: 'configured',
          }),
        ).toBe(false)
      }

      const env = { [ENTERPRISE_MODULES_ENV]: 'true' }
      for (const badConfig of [
        { privateKey: 'SENTINEL' },
        { endpoint: 'https://evil.example.com' },
        { keyFile: '/etc/shadow' },
      ]) {
        expect(
          () =>
            new GcsStorageDriver({
              settings: { bucket: 'prod-gcs' },
              config: badConfig,
              env,
            }),
        ).toThrow(expect.objectContaining({ code: 'invalid_config' }))
      }
    })

    it('fails closed with edition_unavailable when OM_ENABLE_ENTERPRISE_MODULES is not true', async () => {
      const harness = createMockGcsHarness('prod-gcs')
      const registration = defineStorageProviderRegistration({
        packageMetadata: packageJson,
        load: async () => createGcsStorageDriverDefinition({ storageFactory: harness.factory }),
        settings: readGcsSettingsFromEnv,
      })
      registerStorageProviderManifest([registration])

      const disabledEnv = {
        [ENTERPRISE_MODULES_ENV]: 'false',
        OM_STORAGE_GCS_BUCKET: 'prod-gcs',
      }

      const catalog = getStorageProviderCatalog(disabledEnv)
      const gcsEntry = catalog.find((entry) => entry.driverKey === GCS_DRIVER_KEY)
      expect(gcsEntry?.status).toBe('enterprise_required')
      expect(gcsEntry?.configFields).toEqual([])

      await expect(
        resolveStorageProvider(GCS_DRIVER_KEY, { env: disabledEnv }),
      ).rejects.toMatchObject({ code: 'edition_unavailable' })

      // Direct create() also enforces edition_unavailable defense-in-depth
      await expect(
        gcsStorageDriver.create(
          {
            settings: { bucket: 'prod-gcs' },
            config: {},
            rawConfig: {},
          },
          { logger: SILENT_LOGGER, env: disabledEnv },
        ),
      ).rejects.toMatchObject({ code: 'edition_unavailable' })
    })

    it('blocks SSRF internal/metadata endpoints and DNS rebinding with unsafe_endpoint', async () => {
      const harness = createMockGcsHarness('prod-gcs')
      const registration = defineStorageProviderRegistration({
        packageMetadata: packageJson,
        load: async () => createGcsStorageDriverDefinition({ storageFactory: harness.factory }),
        settings: readGcsSettingsFromEnv,
      })
      registerStorageProviderManifest([registration])

      for (const unsafeEndpoint of [
        'http://127.0.0.1:4443',
        'http://169.254.169.254/computeMetadata/v1/',
        'http://metadata.google.internal',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://10.0.0.10:4443',
      ]) {
        const env = {
          [ENTERPRISE_MODULES_ENV]: 'true',
          OM_STORAGE_GCS_BUCKET: 'prod-gcs',
          OM_STORAGE_GCS_ENDPOINT: unsafeEndpoint,
        }
        await expect(resolveStorageProvider(GCS_DRIVER_KEY, { env })).rejects.toMatchObject({
          code: 'unsafe_endpoint',
        })
      }

      // DNS resolution to metadata IP blocked at create() before calling Storage factory
      const factorySpy = jest.fn()
      await expect(
        GcsStorageDriver.create({
          settings: {
            bucket: 'prod-gcs',
            endpoint: 'https://gcs-rebind.example.com',
          },
          env: { [ENTERPRISE_MODULES_ENV]: 'true' },
          lookupHost: async () => [{ address: '169.254.169.254', family: 4 }],
          storageFactory: factorySpy,
        }),
      ).rejects.toMatchObject({ code: 'unsafe_endpoint' })
      expect(factorySpy).not.toHaveBeenCalled()

      // DNS rebinding after create() blocked at request time
      let dnsCall = 0
      const rebindDriver = await GcsStorageDriver.create({
        settings: {
          bucket: 'prod-gcs',
          endpoint: 'https://gcs-rebind-later.example.com',
        },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        lookupHost: async () => {
          dnsCall += 1
          return dnsCall === 1
            ? [{ address: '34.120.10.20', family: 4 }]
            : [{ address: '169.254.169.254', family: 4 }]
        },
        storageFactory: harness.factory,
      })
      await expect(
        rebindDriver.store({
          partitionCode: 'docs',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'blocked.txt',
          buffer: Buffer.from('blocked'),
        }),
      ).rejects.toMatchObject({ code: 'unsafe_endpoint' })
    })

    it('requires https:// on custom endpoints unless allowInternalEndpoints is true, and rejects query/fragment', async () => {
      const harness = createMockGcsHarness('prod-gcs')
      const registration = defineStorageProviderRegistration({
        packageMetadata: packageJson,
        load: async () => createGcsStorageDriverDefinition({ storageFactory: harness.factory }),
        settings: readGcsSettingsFromEnv,
      })
      registerStorageProviderManifest([registration])

      // Plaintext http:// public endpoint fails closed with unsafe_endpoint
      const factorySpy = jest.fn()
      await expect(
        GcsStorageDriver.create({
          settings: {
            bucket: 'prod-gcs',
            endpoint: 'http://gcs-custom.example.com',
          },
          env: { [ENTERPRISE_MODULES_ENV]: 'true' },
          lookupHost: async () => [{ address: '34.120.10.20', family: 4 }],
          storageFactory: factorySpy,
        }),
      ).rejects.toMatchObject({ code: 'unsafe_endpoint' })
      expect(factorySpy).not.toHaveBeenCalled()

      await expect(
        resolveStorageProvider(GCS_DRIVER_KEY, {
          env: {
            [ENTERPRISE_MODULES_ENV]: 'true',
            OM_STORAGE_GCS_BUCKET: 'prod-gcs',
            OM_STORAGE_GCS_ENDPOINT: 'http://gcs-custom.example.com',
          },
        }),
      ).rejects.toMatchObject({ code: 'unsafe_endpoint' })

      // validateConfig stays pure (explicit allowInternal: context.settings.allowInternalEndpoints === true)
      const prevAllowInternal = process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]
      process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV] = 'true'
      try {
        expect(() =>
          gcsStorageDriver.validateConfig({
            config: {},
            settings: {
              bucket: 'prod-gcs',
              endpoint: 'http://gcs-custom.example.com',
            },
            stage: 'resolved',
          }),
        ).toThrow(expect.objectContaining({ code: 'unsafe_endpoint' }))
      } finally {
        if (prevAllowInternal === undefined) {
          delete process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]
        } else {
          process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV] = prevAllowInternal
        }
      }

      // Query string and fragment rejected in schema, constructor, and validateConfig even with allowInternalEndpoints: true
      for (const badEndpoint of [
        'https://gcs-custom.example.com?foo=bar',
        'https://gcs-custom.example.com#section',
        'https://gcs-custom.example.com?',
        'http://127.0.0.1:4443/storage?v=1',
      ]) {
        expect(gcsSettingsSchema.safeParse({ endpoint: badEndpoint }).success).toBe(false)
        expect(() =>
          gcsStorageDriver.validateConfig({
            config: {},
            settings: {
              bucket: 'prod-gcs',
              endpoint: badEndpoint,
              allowInternalEndpoints: true,
            },
            stage: 'resolved',
          }),
        ).toThrow(expect.objectContaining({ code: 'unsafe_endpoint' }))
      }

      // Valid https:// public endpoint succeeds
      const httpsDriver = await GcsStorageDriver.create({
        settings: {
          bucket: 'prod-gcs',
          endpoint: 'https://gcs-custom.example.com/',
        },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        lookupHost: async () => [{ address: '34.120.10.20', family: 4 }],
        storageFactory: harness.factory,
      })
      expect(httpsDriver.getEndpoint()).toBe('https://gcs-custom.example.com')
    })

    it('enforces defaultNamespace isolation across all object operations and defaults empty partitionCode', async () => {
      const harness = createMockGcsHarness('om-gcs-ns')
      const driver = await GcsStorageDriver.create({
        settings: { bucket: 'om-gcs-ns' },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        namespace: 'invoices',
        storageFactory: harness.factory,
      })

      const foreignKey = `exports/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_abc_secret.pdf`
      harness.objects.set(foreignKey, {
        body: Buffer.from('foreign-namespace-data'),
        contentType: 'application/pdf',
        updated: new Date().toISOString(),
        generation: 1,
      })

      // Empty partitionCode defaults to defaultNamespace ('invoices')
      const preparedDefault = driver.prepareStoragePath({
        partitionCode: '',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'default-ns.txt',
      })
      expect(preparedDefault).toMatch(
        new RegExp(`^invoices/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/`),
      )

      const storedDefault = await driver.store({
        partitionCode: '',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'default-ns.txt',
        buffer: Buffer.from('ok-default-ns'),
      })
      expect(storedDefault.storagePath).toMatch(/^invoices\//)
      expect((await driver.read('', storedDefault.storagePath)).buffer.toString('utf8')).toBe(
        'ok-default-ns',
      )

      // Empty partitionCode still blocks foreign-namespace keys
      await expect(driver.read('', foreignKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.readStream('', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.toLocalPath('', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.delete('', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.deleteStrict('', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.deletePendingUpload('', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(
        driver.store({
          partitionCode: '',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.pdf',
          storagePath: foreignKey,
          buffer: Buffer.from('x'),
        }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(
        driver.storeStream({
          partitionCode: '',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.pdf',
          storagePath: foreignKey,
          stream: Readable.from([Buffer.from('x')]),
        }),
      ).rejects.toMatchObject({ code: 'scope_violation' })

      // Foreign partitionCode mismatch throws scope_violation across all methods
      expect(() =>
        driver.prepareStoragePath({
          partitionCode: 'exports',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.pdf',
        }),
      ).toThrow(expect.objectContaining({ code: 'scope_violation' }))
      await expect(
        driver.store({
          partitionCode: 'exports',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.pdf',
          buffer: Buffer.from('x'),
        }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(
        driver.storeStream({
          partitionCode: 'exports',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.pdf',
          stream: Readable.from([Buffer.from('x')]),
        }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.read('exports', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.readStream('exports', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.toLocalPath('exports', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.delete('exports', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.deleteStrict('exports', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.deletePendingUpload('exports', foreignKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(
        driver.listObjects({ prefix: `exports/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/` }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(
        driver.getSignedUrl({ storagePath: foreignKey, operation: 'download' }),
      ).rejects.toMatchObject({ code: 'scope_violation' })

      // Foreign object untouched
      expect(harness.objects.has(foreignKey)).toBe(true)
    })
  })

  describe('GCS SDK protocol: ifGenerationMatch:0, resumable abort, 404/412 mapping, V4 signed URLs, probe & secret scrubbing', () => {
    it('enforces ifGenerationMatch:0 on store and storeStream, aborts resumable stream on error, and maps 404/412', async () => {
      const harness = createMockGcsHarness('om-gcs-proto')
      const driver = await GcsStorageDriver.create({
        settings: { bucket: 'om-gcs-proto', projectId: 'gcp-proj' },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        storageFactory: harness.factory,
      })

      const stored = await driver.store({
        partitionCode: 'invoices',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'inv.pdf',
        buffer: Buffer.from('pdf-bytes'),
        contentType: 'application/pdf',
      })
      expect(harness.saveCalls[0]?.options).toMatchObject({
        resumable: false,
        contentType: 'application/pdf',
        preconditionOpts: { ifGenerationMatch: 0 },
      })
      expect(stored.driverMeta).toMatchObject({
        bucket: 'om-gcs-proto',
        projectId: 'gcp-proj',
        authMode: 'workload_identity',
      })

      // 412 precondition failure on store -> object_already_exists
      await expect(
        driver.store({
          partitionCode: 'invoices',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'inv.pdf',
          storagePath: stored.storagePath,
          buffer: Buffer.from('overwrite'),
        }),
      ).rejects.toMatchObject({ code: 'object_already_exists' })

      // 412 precondition failure on storeStream -> object_already_exists
      await expect(
        driver.storeStream({
          partitionCode: 'invoices',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'inv.pdf',
          storagePath: stored.storagePath,
          stream: Readable.from([Buffer.from('overwrite-stream')]),
          contentType: 'application/pdf',
        }),
      ).rejects.toMatchObject({ code: 'object_already_exists' })

      // Successful resumable storeStream passes resumable:true + ifGenerationMatch:0
      const streamed = await driver.storeStream({
        partitionCode: 'invoices',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'streamed.bin',
        stream: Readable.from([Buffer.from('part-1-'), Buffer.from('part-2')]),
        contentType: 'application/octet-stream',
      })
      expect(harness.writeStreamCalls.at(-1)?.options).toMatchObject({
        resumable: true,
        contentType: 'application/octet-stream',
        preconditionOpts: { ifGenerationMatch: 0 },
      })
      expect(streamed.driverMeta).toMatchObject({ resumable: true, bytes: 13 })

      const rs = await driver.readStream('invoices', streamed.storagePath)
      expect((await readStreamToBuffer(rs)).toString('utf8')).toBe('part-1-part-2')

      // Mid-stream upload error aborts/destroys write stream and never finalizes object
      const failingSource = new Readable({
        read() {
          this.push(Buffer.from('partial-bytes'))
          this.destroy(new Error('upstream source disconnected'))
        },
      })
      const abortTarget = driver.prepareStoragePath({
        partitionCode: 'invoices',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'aborted.bin',
      })
      await expect(
        driver.storeStream({
          partitionCode: 'invoices',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'aborted.bin',
          storagePath: abortTarget,
          stream: failingSource,
        }),
      ).rejects.toMatchObject({ code: 'upload_failed' })
      expect(harness.writeStreamCalls.at(-1)?.stream.destroyed).toBe(true)
      expect(harness.objects.has(abortTarget)).toBe(false)

      // deleteStrict uses ignoreNotFound:true and missing read/readStream map 404 -> object_not_found
      await driver.deleteStrict('invoices', stored.storagePath)
      expect(harness.deleteCalls.at(-1)).toEqual({
        name: stored.storagePath,
        options: { ignoreNotFound: true },
      })
      await expect(driver.read('invoices', stored.storagePath)).rejects.toMatchObject({
        code: 'object_not_found',
      })
      await expect(driver.readStream('invoices', stored.storagePath)).rejects.toMatchObject({
        code: 'object_not_found',
      })

      // Also verify 404 stream mapping when file.exists() is absent
      harness.omitFileExistsMethod = true
      const missingStream = await driver.readStream('invoices', stored.storagePath)
      await expect(readStreamToBuffer(missingStream)).rejects.toMatchObject({
        code: 'object_not_found',
      })
    })

    it('generates V4 signed URLs, maps signBlob IAM errors to auth_failed, and probes bucket health', async () => {
      const harness = createMockGcsHarness('om-gcs-signed')
      const driver = await GcsStorageDriver.create({
        settings: { bucket: 'om-gcs-signed' },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        storageFactory: harness.factory,
      })

      const targetPath = driver.prepareStoragePath({
        partitionCode: 'docs',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'contract.pdf',
      })

      const uploadUrl = await driver.getSignedUrl({
        storagePath: targetPath,
        operation: 'upload',
        expiresInSeconds: 600,
        contentType: 'application/pdf',
        createOnly: true,
      })
      expect(uploadUrl).toContain('X-Goog-Algorithm=GOOG4-RSA-SHA256')
      expect(harness.signedUrlCalls.at(-1)?.config).toMatchObject({
        version: 'v4',
        action: 'write',
        contentType: 'application/pdf',
        extensionHeaders: { 'x-goog-if-generation-match': '0' },
      })

      const downloadUrl = await driver.getSignedUrl({
        storagePath: targetPath,
        operation: 'download',
        expiresInSeconds: 300,
      })
      expect(downloadUrl).toContain('X-Goog-Action=read')
      expect(harness.signedUrlCalls.at(-1)?.config).toMatchObject({
        version: 'v4',
        action: 'read',
      })

      // Invalid TTL (< 1s, non-finite, or > 7 days) rejected
      for (const badTtl of [0, 0.5, -10, Number.NaN, Number.POSITIVE_INFINITY, 7 * 24 * 60 * 60 + 1]) {
        await expect(
          driver.getSignedUrl({
            storagePath: targetPath,
            operation: 'download',
            expiresInSeconds: badTtl,
          }),
        ).rejects.toMatchObject({ code: 'invalid_config' })
      }

      // Workload Identity lacking iam.serviceAccounts.signBlob -> auth_failed
      const signBlobErr = Object.assign(
        new Error(
          'Permission iam.serviceAccounts.signBlob is required to perform this operation on service account.',
        ),
        { name: 'SigningError', code: 403 },
      )
      harness.nextSignedUrlError = signBlobErr
      await expect(
        driver.getSignedUrl({
          storagePath: targetPath,
          operation: 'download',
        }),
      ).rejects.toMatchObject({ code: 'auth_failed' })

      // Probe outcomes: ok, missing bucket, 401 auth_failed, 403 permission_denied, abort/timeout
      await expect(driver.probe()).resolves.toMatchObject({ ok: true })
      harness.bucketExists = false
      await expect(driver.probe()).resolves.toMatchObject({ ok: false, code: 'probe_failed' })
      harness.bucketExists = true
      harness.nextBucketExistsError = makeGcsError(401, 'Invalid Credentials', 'authError')
      await expect(driver.probe()).resolves.toMatchObject({ ok: false, code: 'auth_failed' })
      harness.nextGetFilesError = makeGcsError(403, 'Forbidden', 'forbidden')
      await expect(driver.probe()).resolves.toMatchObject({
        ok: false,
        code: 'permission_denied',
      })

      const abortedController = new AbortController()
      abortedController.abort(new Error('probe cancelled'))
      await expect(driver.probe(abortedController.signal)).resolves.toMatchObject({
        ok: false,
        code: 'timeout',
      })

      // Best-effort delete logs on transient 500 without throwing, but rethrows scope_violation
      const warnSpy = jest.fn()
      const warnDriver = await GcsStorageDriver.create({
        settings: { bucket: 'om-gcs-signed' },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        logger: { ...SILENT_LOGGER, warn: warnSpy },
        storageFactory: harness.factory,
      })
      harness.nextDeleteError = makeGcsError(500, 'Transient GCS backend error')
      await expect(warnDriver.delete('docs', targetPath)).resolves.toBeUndefined()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      await expect(
        warnDriver.delete('docs', 'docs/org_other/tenant_other/1700_abc_file.txt'),
      ).rejects.toMatchObject({ code: 'scope_violation' })

      // deletePendingUpload calls delete({ ignoreNotFound: true })
      await warnDriver.deletePendingUpload('docs', targetPath)
      expect(harness.deleteCalls.at(-1)).toEqual({
        name: targetPath,
        options: { ignoreNotFound: true },
      })
    })

    it('scrubs GCS private keys, Bearer tokens, V4 signatures, and URL userinfo from error messages and causes', async () => {
      const rawSecretPayload = [
        'Failed https://sa:SENTINEL_URL_PASS@storage.googleapis.com/b/k?X-Goog-Signature=SENTINEL_GOOG_SIG&X-Goog-Credential=SENTINEL_GOOG_CRED',
        'Authorization: Bearer SENTINEL_BEARER_TOK',
        '{"private_key":"SENTINEL_JSON_PK","private_key_id":"SENTINEL_PK_ID"}',
        '-----BEGIN PRIVATE KEY-----\nSENTINEL_PEM_BODY\n-----END PRIVATE KEY-----',
      ].join(' ')

      const scrubbed = scrubGcsSecrets(rawSecretPayload)
      for (const sentinel of [
        'SENTINEL_URL_PASS',
        'SENTINEL_GOOG_SIG',
        'SENTINEL_GOOG_CRED',
        'SENTINEL_BEARER_TOK',
        'SENTINEL_JSON_PK',
        'SENTINEL_PK_ID',
        'SENTINEL_PEM_BODY',
      ]) {
        expect(scrubbed).not.toContain(sentinel)
      }

      const harness = createMockGcsHarness('om-gcs-scrub')
      const driver = await GcsStorageDriver.create({
        settings: { bucket: 'om-gcs-scrub' },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        storageFactory: harness.factory,
      })

      const key = driver.prepareStoragePath({
        partitionCode: 'docs',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'secret.txt',
      })
      harness.nextDownloadError = makeGcsError(500, rawSecretPayload)

      let caught: unknown
      try {
        await driver.read('docs', key)
      } catch (err) {
        caught = err
      }
      expect(isStorageDriverError(caught)).toBe(true)
      if (isStorageDriverError(caught)) {
        expect(caught.code).toBe('download_failed')
        const causeMessage =
          caught.cause instanceof Error ? caught.cause.message : String(caught.cause ?? '')
        for (const sentinel of [
          'SENTINEL_URL_PASS',
          'SENTINEL_GOOG_SIG',
          'SENTINEL_GOOG_CRED',
          'SENTINEL_BEARER_TOK',
          'SENTINEL_JSON_PK',
          'SENTINEL_PK_ID',
          'SENTINEL_PEM_BODY',
        ]) {
          expect(caught.message).not.toContain(sentinel)
          expect(causeMessage).not.toContain(sentinel)
        }
      }

      // Probe abort reason secrets are scrubbed
      const secretAbortController = new AbortController()
      secretAbortController.abort(new Error('Authorization: Bearer SENTINEL_ABORT_BEARER'))
      const probeResult = await driver.probe(secretAbortController.signal)
      expect(probeResult.ok).toBe(false)
      expect(probeResult.code).toBe('timeout')
      expect(probeResult.detail).not.toContain('SENTINEL_ABORT_BEARER')

      // store / storeStream map bucket-level 404 to upload_failed (treat404AsNotFound: false)
      harness.nextSaveError = makeGcsError(404, 'Not Found: No such bucket', 'notFound')
      await expect(
        driver.store({
          partitionCode: 'docs',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'bucket-missing.txt',
          buffer: Buffer.from('data'),
        }),
      ).rejects.toMatchObject({ code: 'upload_failed' })

      harness.nextWriteStreamError = makeGcsError(404, 'Not Found: No such bucket', 'notFound')
      await expect(
        driver.storeStream({
          partitionCode: 'docs',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'bucket-missing-stream.txt',
          stream: Readable.from([Buffer.from('data')]),
        }),
      ).rejects.toMatchObject({ code: 'upload_failed' })

      // toLocalPath enforces timeout AbortSignal when readStream stalls
      const stalledStream = new Readable({
        read() {
          // intentionally stall without pushing or ending
        },
      })
      const stallDriver = await GcsStorageDriver.create({
        settings: { bucket: 'om-gcs-stall', timeoutMs: 40 },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        storageClient: {
          bucket: () => ({
            exists: async () => [true],
            getFiles: async () => [[], null],
            file: (name: string): GcsFileLike => ({
              name,
              save: async () => undefined,
              createWriteStream: () => new PassThrough(),
              download: async () => [Buffer.alloc(0)],
              createReadStream: () => stalledStream,
              delete: async () => [{}],
              getSignedUrl: async () => ['https://storage.googleapis.com/signed'],
            }),
          }),
        },
      })
      const stallKey = stallDriver.prepareStoragePath({
        partitionCode: 'docs',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'stall.bin',
      })
      await expect(stallDriver.toLocalPath('docs', stallKey)).rejects.toMatchObject({
        code: 'timeout',
      })
      expect(stalledStream.destroyed).toBe(true)
    })

    it('supports tenant-filtered listObjects pagination, normalizeStorageProviderBinding, and StorageProviderService end-to-end', async () => {
      const harness = createMockGcsHarness('om-gcs-e2e')
      const registration = defineStorageProviderRegistration({
        packageMetadata: packageJson,
        load: async () => createGcsStorageDriverDefinition({ storageFactory: harness.factory }),
        settings: readGcsSettingsFromEnv,
      })
      registerStorageProviderManifest([registration])

      const env = {
        [ENTERPRISE_MODULES_ENV]: 'true',
        OM_STORAGE_GCS_BUCKET: 'om-gcs-e2e',
        OM_STORAGE_GCS_PROJECT_ID: 'proj-e2e',
        STORAGE_PUBLIC_URL_SECRET: 'test-public-url-hmac-secret-1234567890',
      }
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }

      // Seed a foreign-tenant object directly in mock bucket to prove listObjects filters it out
      harness.objects.set(
        `exports/invoices/org_${TEST_ORG_ID}/tenant_other-tenant/1700_foreign_secret.pdf`,
        {
          body: Buffer.from('foreign'),
          contentType: 'application/pdf',
          updated: new Date().toISOString(),
          generation: 1,
        },
      )

      const service = createStorageProviderService({ env })
      const client = await service.forProvider(GCS_DRIVER_KEY, {
        scope,
        config: { pathPrefix: 'exports' },
      })

      const uploaded1 = await client.putObject({
        namespace: 'invoices',
        fileName: 'inv-1.pdf',
        buffer: Buffer.from('invoice-1-bytes'),
        contentType: 'application/pdf',
      })
      const uploaded2 = await client.putObject({
        namespace: 'invoices',
        fileName: 'inv-2.pdf',
        buffer: Buffer.from('invoice-2-bytes'),
        contentType: 'application/pdf',
      })
      expect(uploaded1.key).toMatch(/^exports\/invoices\/org_/)
      expect(uploaded1.publicUrl).toBeUndefined()

      // List returns only caller's tenant objects and paginates deterministically
      const page1 = await client.listObjects({ namespace: 'invoices', maxKeys: 1 })
      expect(page1.files).toHaveLength(1)
      expect(page1.truncated).toBe(true)
      expect(page1.nextContinuationToken).toBeDefined()

      const page2 = await client.listObjects({
        namespace: 'invoices',
        maxKeys: 10,
        continuationToken: page1.nextContinuationToken,
      })
      expect(page2.truncated).toBe(false)
      expect([...page1.files, ...page2.files].map((f) => f.key).sort()).toEqual(
        [uploaded1.key, uploaded2.key].sort(),
      )

      // Host-level credentialsEnvPrefix policy & internal endpoint opt-in (fake-gcs-server)
      const validKey = join(workDir, 'tenant-host.json')
      await fs.writeFile(validKey, '{}', { mode: 0o600 })
      await fs.chmod(validKey, 0o600)

      await expect(
        resolveStorageProvider(GCS_DRIVER_KEY, {
          env: {
            ...env,
            TENANT_HOST_KEY_FILE: validKey,
          },
          config: { credentialsEnvPrefix: 'TENANT_HOST' },
          isSuperAdmin: false,
          scope,
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      const allowedDriver = await resolveStorageProvider(GCS_DRIVER_KEY, {
        env: {
          ...env,
          [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true',
          [GCS_ALLOWED_CREDENTIAL_PREFIXES_ENV]: 'TENANT_HOST',
          OM_STORAGE_GCS_ENDPOINT: 'http://127.0.0.1:4443/',
          TENANT_HOST_KEY_FILE: validKey,
        },
        config: { credentialsEnvPrefix: 'TENANT_HOST' },
        isSuperAdmin: false,
        scope,
      })
      expect(allowedDriver.key).toBe('gcs')
      expect(harness.createdConfigs.at(-1)).toMatchObject({
        apiEndpoint: 'http://127.0.0.1:4443',
        keyFilename: validKey,
      })

      // toLocalPath materializes 0600 file and cleans up
      const local = await client.toLocalPath({ namespace: 'invoices', key: uploaded1.key })
      try {
        const stat = await fs.lstat(local.filePath)
        expect(stat.mode & 0o177).toBe(0)
        expect(await fs.readFile(local.filePath, 'utf8')).toBe('invoice-1-bytes')
      } finally {
        await local.cleanup()
      }

      // Public upload returns publicUrl
      const publicAsset = await client.putObject({
        namespace: 'banners',
        fileName: 'hero.webp',
        buffer: Buffer.from('webp-data'),
        contentType: 'image/webp',
        visibility: 'public',
      })
      expect(publicAsset.publicUrl).toMatch(/^\/api\/storage-providers\/public\//)

      // Binding normalization delegates to driver.normalizeBinding
      const normA = await normalizeStorageProviderBinding(
        GCS_DRIVER_KEY,
        { pathPrefix: '/exports/' },
        env,
      )
      const normB = await normalizeStorageProviderBinding(
        GCS_DRIVER_KEY,
        { pathPrefix: 'exports', bucket: 'om-gcs-e2e' },
        env,
      )
      expect(normA).toEqual(normB)

      await client.deleteObject({ namespace: 'invoices', key: uploaded1.key })
      await client.deleteObject({ namespace: 'invoices', key: uploaded2.key })
      await client.deleteObject({ namespace: 'banners', key: publicAsset.key })
    })
  })

  describe('Enterprise StorageDriver conformance suite', () => {
    const bucket = 'conformance-gcs-bucket'
    let conformanceWorkDir: string

    describeEnterpriseStorageDriverContract({
      name: '@open-mercato/enterprise-storage-gcs',
      partitionCode: 'conformance',
      orgId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      foreignTenantStoragePath: 'conformance/org_other/tenant_other/1700_abc_secret.txt',
      createDriver: async (): Promise<StorageDriverInstance> => {
        const harness = createMockGcsHarness(bucket)
        const def = createGcsStorageDriverDefinition({ storageFactory: harness.factory })
        const env = {
          [ENTERPRISE_MODULES_ENV]: 'true',
          [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true',
          OM_STORAGE_GCS_BUCKET: bucket,
        }
        const parsedSettings = gcsSettingsSchema.parse(readGcsSettingsFromEnv(env))
        return def.create(
          {
            settings: parsedSettings,
            config: {},
            rawConfig: {},
          },
          {
            logger: SILENT_LOGGER,
            env,
            scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
            partitionCode: 'conformance',
          },
        )
      },
      cleanup: async () => {
        if (conformanceWorkDir) {
          await fs.rm(conformanceWorkDir, { recursive: true, force: true })
          conformanceWorkDir = ''
        }
      },
      createWithEnterpriseDisabled: () => {
        const disabledEnv = { [ENTERPRISE_MODULES_ENV]: 'false' }
        return gcsStorageDriver.create(
          {
            settings: { bucket },
            config: {},
            rawConfig: {},
          },
          {
            logger: SILENT_LOGGER,
            env: disabledEnv,
            scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
          },
        )
      },
      createWithUnsafeEndpoint: () => {
        const env = { [ENTERPRISE_MODULES_ENV]: 'true' }
        return gcsStorageDriver.create(
          {
            settings: {
              bucket,
              endpoint: 'http://169.254.169.254/computeMetadata/v1/',
              allowInternalEndpoints: false,
            },
            config: {},
            rawConfig: {},
          },
          {
            logger: SILENT_LOGGER,
            env,
            scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
          },
        )
      },
      createWithUnsafeCustodyFile: async () => {
        conformanceWorkDir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'om-gcs-conf-custody-'))
        const looseKey = join(conformanceWorkDir, 'loose-sa.json')
        await fs.writeFile(looseKey, '{}', { mode: 0o644 })
        await fs.chmod(looseKey, 0o644)
        const env = { [ENTERPRISE_MODULES_ENV]: 'true' }
        return gcsStorageDriver.create(
          {
            settings: {
              bucket,
              keyFile: looseKey,
            },
            config: {},
            rawConfig: {},
          },
          {
            logger: SILENT_LOGGER,
            env,
            scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
          },
        )
      },
    })
  })
})
