import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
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
import azureBlobStorageDriver, {
  AZURE_BLOB_ALLOWED_CONTAINERS_ENV,
  AZURE_BLOB_ALLOWED_CONTAINERS_ENV_ALIAS,
  AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV,
  AZURE_BLOB_DRIVER_KEY,
  AZURE_BLOB_PROVIDER_ID,
  AzureBlobStorageDriver,
  DEFAULT_AZURE_UPLOAD_BUFFER_SIZE_BYTES,
  DEFAULT_AZURE_UPLOAD_MAX_CONCURRENCY,
  MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS,
  MAX_AZURE_UPLOAD_BUFFER_SIZE_BYTES,
  MIN_AZURE_UPLOAD_BUFFER_SIZE_BYTES,
  azureBlobConfigSchema,
  azureBlobSettingsSchema,
  isStandardAzureBlobEndpoint,
  normalizeAzureBlobBinding,
  parseAzureConnectionStringIdentity,
  readAzureBlobSettingsFromEnv,
  resolveAzureBlobAuth,
  type AzureBlobClientFactoryContext,
  type AzureBlobListItemLike,
  type AzureBlobServiceClientLike,
  type AzureContainerClientLike,
} from '../index'

const TEST_ORG_ID = '11111111-1111-4111-8111-111111111111'
const TEST_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const TEST_ACCOUNT_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
const SILENT_LOGGER = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

interface StoredBlob {
  body: Buffer
  contentType?: string
  etag: string
  lastModified: Date
}

interface RecordedUploadStreamCall {
  blobName: string
  bufferSize?: number
  maxConcurrency?: number
  ifNoneMatch?: string
  contentType?: string
}

interface RecordedUploadDataCall {
  blobName: string
  ifNoneMatch?: string
  contentType?: string
}

interface MockAzureHarness {
  readonly blobs: Map<string, StoredBlob>
  readonly containerClient: AzureContainerClientLike
  readonly serviceClient: AzureBlobServiceClientLike
  readonly uploadDataCalls: RecordedUploadDataCall[]
  readonly uploadStreamCalls: RecordedUploadStreamCall[]
  readonly deletedBlobs: string[]
  readonly delegationKeyCalls: Array<{ startsOn: Date; expiresOn: Date }>
  containerExists: boolean
  nextError: Error | null
}

function createInMemoryAzureHarness(
  endpoint = 'https://testacct.blob.core.windows.net',
  container = 'attachments',
): MockAzureHarness {
  const blobs = new Map<string, StoredBlob>()
  const uploadDataCalls: RecordedUploadDataCall[] = []
  const uploadStreamCalls: RecordedUploadStreamCall[] = []
  const deletedBlobs: string[] = []
  const delegationKeyCalls: Array<{ startsOn: Date; expiresOn: Date }> = []
  let etagCounter = 0

  const harness: MockAzureHarness = {
    blobs,
    uploadDataCalls,
    uploadStreamCalls,
    deletedBlobs,
    delegationKeyCalls,
    containerExists: true,
    nextError: null,
    containerClient: null as unknown as AzureContainerClientLike,
    serviceClient: null as unknown as AzureBlobServiceClientLike,
  }

  const consumeNextError = () => {
    if (harness.nextError) {
      const err = harness.nextError
      harness.nextError = null
      throw err
    }
  }

  const containerClient: AzureContainerClientLike = {
    async exists() {
      consumeNextError()
      return harness.containerExists
    },
    getBlockBlobClient(blobName: string) {
      const encodedPath = blobName
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/')
      return {
        url: `${endpoint}/${encodeURIComponent(container)}/${encodedPath}`,
        async uploadData(data, options) {
          consumeNextError()
          uploadDataCalls.push({
            blobName,
            ifNoneMatch: options?.conditions?.ifNoneMatch,
            contentType: options?.blobHTTPHeaders?.blobContentType,
          })
          if (options?.conditions?.ifNoneMatch === '*' && blobs.has(blobName)) {
            throw Object.assign(new Error('The specified blob already exists.'), {
              statusCode: 412,
              code: 'BlobAlreadyExists',
              details: { errorCode: 'BlobAlreadyExists' },
            })
          }
          const buf = Buffer.isBuffer(data)
            ? Buffer.from(data)
            : ArrayBuffer.isView(data)
              ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
              : Buffer.from(data)
          etagCounter += 1
          const etag = `"etag-${etagCounter}"`
          blobs.set(blobName, {
            body: buf,
            contentType: options?.blobHTTPHeaders?.blobContentType,
            etag,
            lastModified: new Date(),
          })
          return { etag }
        },
        async uploadStream(stream, bufferSize, maxConcurrency, options) {
          consumeNextError()
          uploadStreamCalls.push({
            blobName,
            bufferSize,
            maxConcurrency,
            ifNoneMatch: options?.conditions?.ifNoneMatch,
            contentType: options?.blobHTTPHeaders?.blobContentType,
          })
          if (options?.conditions?.ifNoneMatch === '*' && blobs.has(blobName)) {
            throw Object.assign(new Error('The specified blob already exists.'), {
              statusCode: 412,
              code: 'BlobAlreadyExists',
              details: { errorCode: 'BlobAlreadyExists' },
            })
          }
          const chunks: Buffer[] = []
          for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          }
          etagCounter += 1
          const etag = `"etag-${etagCounter}"`
          blobs.set(blobName, {
            body: Buffer.concat(chunks),
            contentType: options?.blobHTTPHeaders?.blobContentType,
            etag,
            lastModified: new Date(),
          })
          return { etag }
        },
        async download() {
          consumeNextError()
          const item = blobs.get(blobName)
          if (!item) {
            throw Object.assign(new Error('The specified blob does not exist.'), {
              statusCode: 404,
              code: 'BlobNotFound',
              details: { errorCode: 'BlobNotFound' },
            })
          }
          return {
            readableStreamBody: Readable.from([Buffer.from(item.body)]),
            contentType: item.contentType,
          }
        },
        async downloadToBuffer() {
          consumeNextError()
          const item = blobs.get(blobName)
          if (!item) {
            throw Object.assign(new Error('The specified blob does not exist.'), {
              statusCode: 404,
              code: 'BlobNotFound',
              details: { errorCode: 'BlobNotFound' },
            })
          }
          return Buffer.from(item.body)
        },
        async deleteIfExists() {
          consumeNextError()
          deletedBlobs.push(blobName)
          const existed = blobs.delete(blobName)
          return { succeeded: existed }
        },
      }
    },
    listBlobsFlat(options) {
      const prefix = options?.prefix ?? ''
      const snapshot = (): AzureBlobListItemLike[] => {
        consumeNextError()
        return Array.from(blobs.entries())
          .filter(([name]) => name.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, rec]) => ({
            name,
            properties: {
              contentLength: rec.body.byteLength,
              lastModified: rec.lastModified,
            },
          }))
      }
      return {
        async *[Symbol.asyncIterator]() {
          for (const item of snapshot()) {
            yield item
          }
        },
        async *byPage(pageSettings) {
          const all = snapshot()
          const maxPageSize = pageSettings?.maxPageSize ?? 1000
          const start = pageSettings?.continuationToken
            ? Number.parseInt(pageSettings.continuationToken, 10)
            : 0
          const slice = all.slice(start, start + maxPageSize)
          const hasMore = start + maxPageSize < all.length
          yield {
            continuationToken: hasMore ? String(start + maxPageSize) : '',
            segment: {
              blobItems: slice,
            },
          }
        },
      }
    },
  }

  const serviceClient: AzureBlobServiceClientLike = {
    getContainerClient: () => containerClient,
    async getUserDelegationKey(startsOn, expiresOn) {
      consumeNextError()
      delegationKeyCalls.push({ startsOn, expiresOn })
      return {
        signedObjectId: '00000000-0000-0000-0000-000000000001',
        signedTenantId: '00000000-0000-0000-0000-000000000002',
        signedStartsOn: startsOn,
        signedExpiresOn: expiresOn,
        signedService: 'b',
        signedVersion: '2022-11-02',
        value: TEST_ACCOUNT_KEY,
      }
    },
  }

  ;(harness as { containerClient: AzureContainerClientLike }).containerClient = containerClient
  ;(harness as { serviceClient: AzureBlobServiceClientLike }).serviceClient = serviceClient
  return harness
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function createBaseEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    [ENTERPRISE_MODULES_ENV]: 'true',
    OM_STORAGE_AZURE_CONTAINER: 'attachments',
    OM_STORAGE_AZURE_ACCOUNT_NAME: 'testacct',
    OM_STORAGE_AZURE_ACCOUNT_KEY: TEST_ACCOUNT_KEY,
    ...overrides,
  }
}

describe('@open-mercato/enterprise-storage-azure-blob', () => {
  afterEach(() => {
    resetStorageHostForTests()
    resetStorageProviderManifestForTests()
  })

  describe('Enterprise packaging & metadata contract', () => {
    it('validates package.json openMercato.storageDriver metadata and Enterprise licensing fields', () => {
      const validated = validateStorageDriverPackageMetadata(packageJson)
      expect(validated.packageName).toBe('@open-mercato/enterprise-storage-azure-blob')
      expect(validated.driver.contractVersion).toBe(1)
      expect(validated.driver.id).toBe(AZURE_BLOB_PROVIDER_ID)
      expect(validated.driver.driverKey).toBe(AZURE_BLOB_DRIVER_KEY)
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
      expect(validated.driver.configFields.map((f) => f.key)).toEqual([
        'container',
        'pathPrefix',
        'credentialsEnvPrefix',
      ])
      expect(
        validated.driver.configFields.find((f) => f.key === 'container')
          ?.superAdminOrAllowlistedOnly,
      ).toBe(true)
      expect(
        validated.driver.configFields.find((f) => f.key === 'credentialsEnvPrefix')
          ?.superAdminOrAllowlistedOnly,
      ).toBe(true)
      expect(validated.driver.requiredEnv.map((e) => e.envVar)).toEqual([
        'OM_STORAGE_AZURE_CONTAINER',
      ])

      expect(packageJson.private).toBe(true)
      expect(packageJson.license).toBe('SEE LICENSE IN LICENSE.md')
      expect(packageJson.publishConfig).toEqual({ access: 'restricted' })
      expect(packageJson.repository.directory).toBe('packages/enterprise-storage-azure-blob')
      expect(packageJson.exports['.']).toEqual({
        types: './src/index.ts',
        default: './dist/index.js',
      })
      expect(packageJson.exports['./package.json']).toBe('./package.json')
      expect(packageJson.dependencies['@azure/storage-blob']).toBe('^12.27.0')
      expect(packageJson.dependencies['@azure/identity']).toBe('^4.14.1')
    })

    it('fails closed with edition_unavailable when OM_ENABLE_ENTERPRISE_MODULES is not true', async () => {
      let directErr: unknown
      try {
        new AzureBlobStorageDriver({
          settings: { container: 'attachments', accountName: 'testacct' },
          env: { [ENTERPRISE_MODULES_ENV]: 'false' },
        })
      } catch (err) {
        directErr = err
      }
      expect(isStorageDriverError(directErr)).toBe(true)
      if (isStorageDriverError(directErr)) {
        expect(directErr.code).toBe('edition_unavailable')
        expect(directErr.missing).toEqual([ENTERPRISE_MODULES_ENV])
      }

      let createErr: unknown
      try {
        await azureBlobStorageDriver.create(
          {
            settings: { container: 'attachments', accountName: 'testacct' },
            config: {},
            rawConfig: {},
          },
          { logger: SILENT_LOGGER, env: {} },
        )
      } catch (err) {
        createErr = err
      }
      expect(isStorageDriverError(createErr)).toBe(true)
      if (isStorageDriverError(createErr)) {
        expect(createErr.code).toBe('edition_unavailable')
      }

      registerStorageProviderManifest([
        defineStorageProviderRegistration({
          packageMetadata: packageJson,
          load: async () => azureBlobStorageDriver,
          settings: (env = process.env) => readAzureBlobSettingsFromEnv(env),
        }),
      ])
      const catalog = await getStorageProviderCatalog({
        [ENTERPRISE_MODULES_ENV]: 'false',
        OM_STORAGE_AZURE_CONTAINER: 'attachments',
      })
      const entry = catalog.find((item) => item.driverKey === AZURE_BLOB_DRIVER_KEY)
      expect(entry?.status).toBe('enterprise_required')
      expect(entry?.configFields).toEqual([])
    })
  })

  describe('Auth modes, mutual exclusion, config validation & binding normalization', () => {
    it('resolves managed_identity, connection_string, sas, and account_key modes cleanly', () => {
      const enterpriseEnv = { [ENTERPRISE_MODULES_ENV]: 'true' }

      // managed_identity (default when no explicit secret)
      const mi = resolveAzureBlobAuth({
        settings: azureBlobSettingsSchema.parse({
          container: 'attachments',
          accountName: 'prodacct',
        }),
        env: enterpriseEnv,
      })
      expect(mi).toEqual({
        mode: 'managed_identity',
        endpoint: 'https://prodacct.blob.core.windows.net',
        accountName: 'prodacct',
      })

      // explicit managed_identity with custom endpoint
      const miEndpoint = resolveAzureBlobAuth({
        settings: azureBlobSettingsSchema.parse({
          container: 'attachments',
          authMode: 'managed_identity',
          endpoint: 'https://storage.custom.example/blob/',
        }),
        env: enterpriseEnv,
      })
      expect(miEndpoint.mode).toBe('managed_identity')
      expect(miEndpoint.endpoint).toBe('https://storage.custom.example/blob')

      // connection_string
      const conn =
        `DefaultEndpointsProtocol=https;AccountName=ProdAcct;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=core.windows.net`
      const cs = resolveAzureBlobAuth({
        settings: azureBlobSettingsSchema.parse({
          container: 'attachments',
          connectionString: conn,
        }),
        env: enterpriseEnv,
      })
      expect(cs.mode).toBe('connection_string')
      expect(cs.accountName).toBe('prodacct')
      expect(cs.endpoint).toBe('https://prodacct.blob.core.windows.net')
      expect(cs.accountKey).toBe(TEST_ACCOUNT_KEY)

      // sas
      const sas = resolveAzureBlobAuth({
        settings: azureBlobSettingsSchema.parse({
          container: 'attachments',
          accountName: 'prodacct',
          sasToken: 'sv=2022-11-02&ss=b&srt=co&sp=rwdlac&sig=TESTSIG123',
        }),
        env: enterpriseEnv,
      })
      expect(sas.mode).toBe('sas')
      expect(sas.endpoint).toBe('https://prodacct.blob.core.windows.net')

      // account_key
      const ak = resolveAzureBlobAuth({
        settings: azureBlobSettingsSchema.parse({
          container: 'attachments',
          accountName: 'prodacct',
          accountKey: TEST_ACCOUNT_KEY,
        }),
        env: enterpriseEnv,
      })
      expect(ak.mode).toBe('account_key')
      expect(ak.accountKey).toBe(TEST_ACCOUNT_KEY)
    })

    it('rejects mutually exclusive and conflicting auth credentials with invalid_settings', () => {
      const conn = `DefaultEndpointsProtocol=https;AccountName=prodacct;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=core.windows.net`

      // Omitted authMode with multiple secret types
      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          accountName: 'prodacct',
          accountKey: TEST_ACCOUNT_KEY,
          sasToken: 'sv=2022&sig=SECRET',
        }).success,
      ).toBe(false)

      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          connectionString: conn,
          accountKey: TEST_ACCOUNT_KEY,
        }).success,
      ).toBe(false)

      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          connectionString: conn,
          sasToken: 'sv=2022&sig=SECRET',
        }).success,
      ).toBe(false)

      // Explicit authMode with conflicting credentials
      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          authMode: 'managed_identity',
          accountName: 'prodacct',
          accountKey: TEST_ACCOUNT_KEY,
        }).success,
      ).toBe(false)

      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          authMode: 'managed_identity',
          accountName: 'prodacct',
          sasToken: 'sv=2022&sig=SECRET',
        }).success,
      ).toBe(false)

      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          authMode: 'connection_string',
          connectionString: conn,
          sasToken: 'sv=2022&sig=SECRET',
        }).success,
      ).toBe(false)

      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          authMode: 'sas',
          accountName: 'prodacct',
          sasToken: 'sv=2022&sig=SECRET',
          accountKey: TEST_ACCOUNT_KEY,
        }).success,
      ).toBe(false)

      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          authMode: 'account_key',
          accountName: 'prodacct',
          accountKey: TEST_ACCOUNT_KEY,
          connectionString: conn,
        }).success,
      ).toBe(false)

      // Missing required credential for explicit authMode
      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          authMode: 'account_key',
          accountKey: TEST_ACCOUNT_KEY,
        }).success,
      ).toBe(false)

      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          authMode: 'sas',
          accountName: 'prodacct',
        }).success,
      ).toBe(false)

      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          authMode: 'connection_string',
        }).success,
      ).toBe(false)

      // Constructor throws StorageDriverError('invalid_settings')
      let caught: unknown
      try {
        new AzureBlobStorageDriver({
          settings: {
            container: 'attachments',
            accountName: 'prodacct',
            accountKey: TEST_ACCOUNT_KEY,
            sasToken: 'sv=2022&sig=SECRET',
          },
          env: createBaseEnv(),
        })
      } catch (err) {
        caught = err
      }
      expect(isStorageDriverError(caught)).toBe(true)
      if (isStorageDriverError(caught)) {
        expect(caught.code).toBe('invalid_settings')
      }
    })

    it('rejects forbidden secret keys and disallowed endpoint/publicBaseUrl in partition/caller config', () => {
      for (const badConfig of [
        { accountKey: 'secret' },
        { sasToken: 'sv=2022&sig=secret' },
        { connectionString: 'AccountName=a;AccountKey=b' },
        { endpoint: 'https://attacker.example' },
        { publicBaseUrl: 'https://cdn.example' },
        { pathPrefix: '../escape' },
      ]) {
        expect(azureBlobConfigSchema.safeParse(badConfig).success).toBe(false)
        expect(
          azureBlobStorageDriver.validateConfig({
            config: badConfig,
            settings: { container: 'attachments', accountName: 'testacct' },
            stage: 'configured',
          }),
        ).toBe(false)
      }
    })

    it('normalizes bindings canonically without leaking secrets and stays invariant across key/SAS rotation', () => {
      const conn1 = `DefaultEndpointsProtocol=https;AccountName=MyProdAcct;AccountKey=KEY_ONE==;EndpointSuffix=core.windows.net`
      const conn2 = `DefaultEndpointsProtocol=https;AccountName=myprodacct;AccountKey=KEY_TWO==;EndpointSuffix=core.windows.net`

      expect(parseAzureConnectionStringIdentity(conn1)).toEqual({
        accountName: 'MyProdAcct',
        blobEndpoint: 'https://myprodacct.blob.core.windows.net',
      })

      const b1 = normalizeAzureBlobBinding({
        settings: { container: 'attachments', connectionString: conn1, pathPrefix: '/tenant-data/' },
        config: {},
      })
      const b2 = normalizeAzureBlobBinding({
        settings: { container: 'attachments', connectionString: conn2 },
        config: { pathPrefix: 'tenant-data' },
      })
      const b3 = normalizeAzureBlobBinding({
        settings: { container: 'attachments', accountName: 'myprodacct', accountKey: 'KEY_THREE==' },
        config: { pathPrefix: 'tenant-data' },
      })
      expect(b1).toEqual(b2)
      expect(b2).toEqual(b3)
      expect(JSON.stringify(b1)).not.toContain('KEY_ONE')
      expect(b1).toEqual({
        accountName: 'myprodacct',
        container: 'attachments',
        endpoint: 'https://myprodacct.blob.core.windows.net',
        pathPrefix: 'tenant-data',
        credentialsEnvPrefix: '',
      })

      // Changing container changes binding
      const bDiffContainer = normalizeAzureBlobBinding({
        settings: { container: 'attachments', accountName: 'myprodacct' },
        config: { container: 'other-container', pathPrefix: 'tenant-data' },
      })
      expect(bDiffContainer).not.toEqual(b1)
    })
  })

  describe('SSRF endpoint protection', () => {
    it.each([
      'http://169.254.169.254/metadata/instance',
      'http://127.0.0.1:10000/devstoreaccount1',
      'http://localhost:10000/devstoreaccount1',
      'http://10.0.0.5/blobs',
      'http://[fd00:ec2::254]/latest',
      'http://[::ffff:169.254.169.254]/latest',
      'http://metadata.google.internal/computeMetadata/v1/',
      'https://user:pass@acct.blob.core.windows.net',
    ])('blocks unsafe static endpoint %s with unsafe_endpoint', (endpoint) => {
      let caught: unknown
      try {
        new AzureBlobStorageDriver({
          settings: {
            container: 'attachments',
            accountName: 'testacct',
            endpoint,
            allowInternalEndpoints: false,
          },
          env: createBaseEnv({ [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'false' }),
        })
      } catch (err) {
        caught = err
      }
      expect(isStorageDriverError(caught)).toBe(true)
      if (isStorageDriverError(caught)) {
        expect(caught.code).toBe('unsafe_endpoint')
      }
    })

    it('blocks UseDevelopmentStorage=true connection string unless OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true', () => {
      let blockedErr: unknown
      try {
        new AzureBlobStorageDriver({
          settings: {
            container: 'attachments',
            connectionString: 'UseDevelopmentStorage=true',
          },
          env: createBaseEnv({
            OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
            OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
            [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'false',
          }),
        })
      } catch (err) {
        blockedErr = err
      }
      expect(isStorageDriverError(blockedErr)).toBe(true)
      if (isStorageDriverError(blockedErr)) {
        expect(blockedErr.code).toBe('unsafe_endpoint')
      }

      // Allowed when opt-in env is true
      const allowedDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          connectionString: 'UseDevelopmentStorage=true',
        },
        env: createBaseEnv({
          OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
          OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
          [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true',
        }),
      })
      expect(allowedDriver.getEndpoint()).toBe('http://127.0.0.1:10000/devstoreaccount1')
    })

    it('blocks DNS-rebinding custom endpoint resolving to cloud metadata IP', async () => {
      const harness = createInMemoryAzureHarness('https://rebind.example', 'attachments')
      const driver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          endpoint: 'https://rebind.example',
          allowInternalEndpoints: false,
        },
        env: createBaseEnv(),
        lookupHost: async () => [{ address: '169.254.169.254', family: 4 }],
        containerClientFactory: () => harness.containerClient,
      })

      const probeResult = await driver.probe()
      expect(probeResult.ok).toBe(false)
      expect(probeResult.code).toBe('unsafe_endpoint')
    })
  })

  describe('Blob operations, error mapping, SAS signing & secret scrubbing', () => {
    it('uploads via uploadData & uploadStream (8 MiB, concurrency 4) with ifNoneMatch: "*" and maps BlobAlreadyExists/412 & BlobNotFound/404', async () => {
      const harness = createInMemoryAzureHarness()
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }
      const driver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: TEST_ACCOUNT_KEY,
        },
        env: createBaseEnv(),
        scope,
        namespace: 'invoices',
        containerClientFactory: () => ({
          containerClient: harness.containerClient,
          serviceClient: harness.serviceClient,
        }),
      })

      // store() uses uploadData with ifNoneMatch: '*'
      const stored = await driver.store({
        partitionCode: 'invoices',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'invoice-1.pdf',
        buffer: Buffer.from('pdf-payload', 'utf8'),
        contentType: 'application/pdf',
      })
      expect(harness.uploadDataCalls).toHaveLength(1)
      expect(harness.uploadDataCalls[0]).toMatchObject({
        blobName: stored.storagePath,
        ifNoneMatch: '*',
        contentType: 'application/pdf',
      })
      expect(stored.driverMeta).toMatchObject({ container: 'attachments', etag: '"etag-1"' })

      // Duplicate store() maps BlobAlreadyExists / 412 -> object_already_exists
      await expect(
        driver.store({
          partitionCode: 'invoices',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'invoice-1.pdf',
          storagePath: stored.storagePath,
          buffer: Buffer.from('overwrite-attempt', 'utf8'),
        }),
      ).rejects.toMatchObject({ code: 'object_already_exists' })

      // storeStream() uses uploadStream with 8 MiB bufferSize and concurrency 4 + ifNoneMatch: '*'
      const streamedPayload = Buffer.from('streamed-invoice-body', 'utf8')
      const streamed = await driver.storeStream({
        partitionCode: 'invoices',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'invoice-2.bin',
        stream: Readable.from([streamedPayload.subarray(0, 8), streamedPayload.subarray(8)]),
        contentType: 'application/octet-stream',
      })
      expect(harness.uploadStreamCalls).toHaveLength(1)
      expect(harness.uploadStreamCalls[0]).toMatchObject({
        blobName: streamed.storagePath,
        bufferSize: DEFAULT_AZURE_UPLOAD_BUFFER_SIZE_BYTES,
        maxConcurrency: DEFAULT_AZURE_UPLOAD_MAX_CONCURRENCY,
        ifNoneMatch: '*',
        contentType: 'application/octet-stream',
      })
      expect(DEFAULT_AZURE_UPLOAD_BUFFER_SIZE_BYTES).toBe(8 * 1024 * 1024)
      expect(DEFAULT_AZURE_UPLOAD_MAX_CONCURRENCY).toBe(4)

      // Duplicate storeStream() maps BlobAlreadyExists / 412 -> object_already_exists
      await expect(
        driver.storeStream({
          partitionCode: 'invoices',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'invoice-2.bin',
          storagePath: streamed.storagePath,
          stream: Readable.from([Buffer.from('dup')]),
        }),
      ).rejects.toMatchObject({ code: 'object_already_exists' })

      // read() & readStream() preserve bytes and contentType
      const readRes = await driver.read('invoices', stored.storagePath)
      expect(readRes.buffer.toString('utf8')).toBe('pdf-payload')
      expect(readRes.contentType).toBe('application/pdf')

      const streamRes = await driver.readStream('invoices', streamed.storagePath)
      expect((await readStreamToBuffer(streamRes)).equals(streamedPayload)).toBe(true)

      // deleteStrict + deletePendingUpload call deleteIfExists
      await driver.deleteStrict('invoices', stored.storagePath)
      await driver.deletePendingUpload('invoices', streamed.storagePath)
      expect(harness.deletedBlobs).toEqual([stored.storagePath, streamed.storagePath])

      // Missing object maps BlobNotFound / 404 -> object_not_found on both read() and readStream()
      await expect(driver.read('invoices', stored.storagePath)).rejects.toMatchObject({
        code: 'object_not_found',
      })
      await expect(driver.readStream('invoices', stored.storagePath)).rejects.toMatchObject({
        code: 'object_not_found',
      })
    })

    it('generates Account SAS (account_key / connection_string) and User Delegation SAS (managed_identity) and rejects static sas mode', async () => {
      const harness = createInMemoryAzureHarness()
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }
      const key = `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_abcd_file.pdf`

      // 1. account_key -> Account/Service SAS
      const akDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: TEST_ACCOUNT_KEY,
        },
        env: createBaseEnv(),
        scope,
        namespace: 'docs',
        containerClientFactory: () => harness.containerClient,
      })
      const dlUrl = await akDriver.getSignedUrl({
        storagePath: key,
        operation: 'download',
        expiresInSeconds: 300,
        contentType: 'application/pdf',
      })
      const parsedDl = new URL(dlUrl)
      expect(parsedDl.origin).toBe('https://testacct.blob.core.windows.net')
      expect(parsedDl.searchParams.get('sp')).toBe('r')
      expect(parsedDl.searchParams.get('sr')).toBe('b')
      expect(parsedDl.searchParams.get('spr')).toBe('https')
      expect(parsedDl.searchParams.get('rsct')).toBe('application/pdf')
      expect(parsedDl.searchParams.get('sig')).toBeTruthy()

      const ulCreateOnly = await akDriver.getSignedUrl({
        storagePath: key,
        operation: 'upload',
        expiresInSeconds: 300,
        contentType: 'application/pdf',
        createOnly: true,
      })
      const parsedUl = new URL(ulCreateOnly)
      expect(parsedUl.searchParams.get('sp')).toBe('c')
      expect(parsedUl.searchParams.get('rsct')).toBeNull()
      expect(parsedUl.searchParams.get('spr')).toBe('https')
      expect(parsedUl.searchParams.get('sig')).toBeTruthy()

      // 2. connection_string with AccountKey -> Account/Service SAS
      const csDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          connectionString: `DefaultEndpointsProtocol=https;AccountName=testacct;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=core.windows.net`,
        },
        env: createBaseEnv({
          OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
          OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
        }),
        scope,
        namespace: 'docs',
        containerClientFactory: () => harness.containerClient,
      })
      const csUrl = await csDriver.getSignedUrl({
        storagePath: key,
        operation: 'upload',
        expiresInSeconds: 300,
      })
      const parsedCs = new URL(csUrl)
      expect(parsedCs.searchParams.get('sp')).toBe('cw')
      expect(parsedCs.searchParams.get('sig')).toBeTruthy()

      // 3. managed_identity -> User Delegation SAS via serviceClient.getUserDelegationKey
      const miDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          authMode: 'managed_identity',
          accountName: 'testacct',
        },
        env: createBaseEnv({ OM_STORAGE_AZURE_ACCOUNT_KEY: undefined }),
        scope,
        namespace: 'docs',
        containerClientFactory: () => ({
          containerClient: harness.containerClient,
          serviceClient: harness.serviceClient,
        }),
      })
      const udkUrl = await miDriver.getSignedUrl({
        storagePath: key,
        operation: 'download',
        expiresInSeconds: 600,
      })
      expect(harness.delegationKeyCalls).toHaveLength(1)
      const parsedUdk = new URL(udkUrl)
      expect(parsedUdk.searchParams.get('skoid')).toBe('00000000-0000-0000-0000-000000000001')
      expect(parsedUdk.searchParams.get('sktid')).toBe('00000000-0000-0000-0000-000000000002')
      expect(parsedUdk.searchParams.get('sks')).toBe('b')
      expect(parsedUdk.searchParams.get('sig')).toBeTruthy()

      // 3. sas mode cannot mint new SAS URLs -> auth_failed
      const sasDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          authMode: 'sas',
          accountName: 'testacct',
          sasToken: 'sv=2022-11-02&ss=b&srt=co&sp=rwdlac&sig=STATIC_SAS_SECRET',
        },
        env: createBaseEnv({ OM_STORAGE_AZURE_ACCOUNT_KEY: undefined }),
        scope,
        namespace: 'docs',
        containerClientFactory: () => harness.containerClient,
      })
      await expect(
        sasDriver.getSignedUrl({ storagePath: key, operation: 'download' }),
      ).rejects.toMatchObject({ code: 'auth_failed' })

      // 4. Cross-tenant key rejected with scope_violation
      await expect(
        akDriver.getSignedUrl({
          storagePath: `docs/org_${TEST_ORG_ID}/tenant_other/1700_abcd_file.pdf`,
          operation: 'download',
        }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
    })

    it('scrubs SAS tokens, AccountKeys, SharedAccessSignatures, and URL userinfo from all error paths', async () => {
      const harness = createInMemoryAzureHarness()
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }
      const rawAccountKey = 'TOPSECRET_ACCOUNT_KEY_987654321=='
      const driver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: rawAccountKey,
        },
        env: createBaseEnv({ OM_STORAGE_AZURE_ACCOUNT_KEY: rawAccountKey }),
        scope,
        namespace: 'docs',
        containerClientFactory: () => harness.containerClient,
      })

      const leakyError = () =>
        Object.assign(
          new Error(
            `Azure transport failure: AccountKey=${rawAccountKey};SharedAccessSignature=sv=2022&sig=LEAKED_SAS_SIG https://admin:LEAKED_PASS@testacct.blob.core.windows.net/c?sv=2022&sig=LEAKED_QS_SIG raw=${rawAccountKey}`,
          ),
          { statusCode: 500 },
        )

      // Probe error scrubbing
      harness.nextError = leakyError()
      const probeRes = await driver.probe()
      expect(probeRes.ok).toBe(false)
      expect(probeRes.code).toBe('probe_failed')
      expect(probeRes.detail).not.toContain(rawAccountKey)
      expect(probeRes.detail).not.toContain('LEAKED_SAS_SIG')
      expect(probeRes.detail).not.toContain('LEAKED_PASS')
      expect(probeRes.detail).not.toContain('LEAKED_QS_SIG')

      // Read error scrubbing (both message and cause)
      harness.nextError = leakyError()
      let readErr: unknown
      try {
        await driver.read(
          'docs',
          `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_abcd_file.txt`,
        )
      } catch (err) {
        readErr = err
      }
      expect(isStorageDriverError(readErr)).toBe(true)
      if (isStorageDriverError(readErr)) {
        expect(readErr.code).toBe('download_failed')
        expect(readErr.message).not.toContain(rawAccountKey)
        expect(readErr.message).not.toContain('LEAKED_SAS_SIG')
        expect(readErr.message).not.toContain('LEAKED_PASS')
        expect(readErr.message).not.toContain('LEAKED_QS_SIG')
        const causeMsg = readErr.cause instanceof Error ? readErr.cause.message : ''
        expect(causeMsg).not.toContain(rawAccountKey)
        expect(causeMsg).not.toContain('LEAKED_SAS_SIG')
      }

      // Probe 401 & 403 classification
      harness.nextError = Object.assign(new Error('AuthenticationFailed'), { statusCode: 401 })
      await expect(driver.probe()).resolves.toMatchObject({ ok: false, code: 'auth_failed' })

      harness.nextError = Object.assign(new Error('AuthorizationPermissionMismatch'), {
        statusCode: 403,
      })
      await expect(driver.probe()).resolves.toMatchObject({ ok: false, code: 'permission_denied' })

      harness.containerExists = false
      await expect(driver.probe()).resolves.toMatchObject({ ok: false, code: 'probe_failed' })
    })

    it('enforces superadmin / allowlisted credentialsEnvPrefix policy and resolves prefixed credentials', async () => {
      const observedContexts: AzureBlobClientFactoryContext[] = []
      const harness = createInMemoryAzureHarness()
      const factory = (ctx: AzureBlobClientFactoryContext) => {
        observedContexts.push(ctx)
        return harness.containerClient
      }

      const tenantConn = `DefaultEndpointsProtocol=https;AccountName=tenanta;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=core.windows.net`

      // Non-superadmin without allowlist -> permission_denied
      expect(
        () =>
          new AzureBlobStorageDriver({
            settings: { container: 'attachments' },
            config: { credentialsEnvPrefix: 'TENANT_A' },
            env: createBaseEnv({
              OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
              OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
              TENANT_A_CONNECTION_STRING: tenantConn,
            }),
            isSuperAdmin: false,
            containerClientFactory: factory,
          }),
      ).toThrow(/not allowlisted/i)

      // Allowlisted prefix succeeds for non-superadmin
      const allowDriver = new AzureBlobStorageDriver({
        settings: { container: 'attachments' },
        config: { credentialsEnvPrefix: 'TENANT_A' },
        env: createBaseEnv({
          OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
          OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
          [AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV]: 'TENANT_A',
          TENANT_A_CONNECTION_STRING: tenantConn,
        }),
        isSuperAdmin: false,
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        containerClientFactory: factory,
      })
      expect(allowDriver.getAuthMode()).toBe('connection_string')
      expect(allowDriver.getEndpoint()).toBe('https://tenanta.blob.core.windows.net')
      await allowDriver.probe()
      expect(observedContexts.at(-1)?.accountName).toBe('tenanta')

      // Superadmin succeeds without allowlist
      const superDriver = new AzureBlobStorageDriver({
        settings: { container: 'attachments' },
        config: { credentialsEnvPrefix: 'ADMIN_AZ' },
        env: createBaseEnv({
          OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
          OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
          ADMIN_AZ_ACCOUNT_NAME: 'adminacct',
          ADMIN_AZ_ACCOUNT_KEY: TEST_ACCOUNT_KEY,
        }),
        isSuperAdmin: true,
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        containerClientFactory: factory,
      })
      expect(superDriver.getAuthMode()).toBe('account_key')
      expect(superDriver.getEndpoint()).toBe('https://adminacct.blob.core.windows.net')

      // Missing prefixed env vars fails closed with invalid_config
      let missingErr: unknown
      try {
        new AzureBlobStorageDriver({
          settings: { container: 'attachments' },
          config: { credentialsEnvPrefix: 'MISSING_AZ' },
          env: createBaseEnv({
            OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
            OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
            [AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV]: 'MISSING_AZ',
          }),
          isSuperAdmin: false,
        })
      } catch (err) {
        missingErr = err
      }
      expect(isStorageDriverError(missingErr)).toBe(true)
      if (isStorageDriverError(missingErr)) {
        expect(missingErr.code).toBe('invalid_config')
        expect(missingErr.missing).toEqual(['MISSING_AZ_CONNECTION_STRING', 'MISSING_AZ_ACCOUNT_NAME'])
      }
    })

    it('restricts tenant-chosen container overrides when using operator credentials', async () => {
      const enterpriseEnv = createBaseEnv()

      // Non-superadmin or undefined isSuperAdmin cannot override container to another container
      for (const superAdminFlag of [false, undefined] as const) {
        expect(
          () =>
            new AzureBlobStorageDriver({
              settings: { container: 'attachments', accountName: 'testacct', accountKey: TEST_ACCOUNT_KEY },
              config: { container: 'operator-backup-container' },
              env: enterpriseEnv,
              ...(superAdminFlag !== undefined ? { isSuperAdmin: superAdminFlag } : {}),
            }),
        ).toThrow(expect.objectContaining({ code: 'permission_denied' }))
      }

      // Same container as operator default is allowed
      const sameContainerDriver = new AzureBlobStorageDriver({
        settings: { container: 'attachments', accountName: 'testacct', accountKey: TEST_ACCOUNT_KEY },
        config: { container: 'attachments' },
        env: enterpriseEnv,
        isSuperAdmin: false,
      })
      expect(sameContainerDriver.getContainer()).toBe('attachments')

      // Allowlisted container via OM_STORAGE_AZURE_ALLOWED_CONTAINERS is allowed
      const allowlistedDriver = new AzureBlobStorageDriver({
        settings: { container: 'attachments', accountName: 'testacct', accountKey: TEST_ACCOUNT_KEY },
        config: { container: 'tenant-approved-container' },
        env: { ...enterpriseEnv, [AZURE_BLOB_ALLOWED_CONTAINERS_ENV]: 'tenant-approved-container' },
        isSuperAdmin: false,
      })
      expect(allowlistedDriver.getContainer()).toBe('tenant-approved-container')

      // Allowlisted container via OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS alias is allowed
      const aliasAllowlistedDriver = new AzureBlobStorageDriver({
        settings: { container: 'attachments', accountName: 'testacct', accountKey: TEST_ACCOUNT_KEY },
        config: { container: 'tenant-alias-container' },
        env: { ...enterpriseEnv, [AZURE_BLOB_ALLOWED_CONTAINERS_ENV_ALIAS]: 'tenant-alias-container' },
        isSuperAdmin: false,
      })
      expect(aliasAllowlistedDriver.getContainer()).toBe('tenant-alias-container')

      // Allowlisted container via settings.allowedContainers is allowed
      const settingsAllowlistedDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: TEST_ACCOUNT_KEY,
          allowedContainers: ['settings-approved-container'],
        },
        config: { container: 'settings-approved-container' },
        env: enterpriseEnv,
        isSuperAdmin: false,
      })
      expect(settingsAllowlistedDriver.getContainer()).toBe('settings-approved-container')

      // Invalid container in OM_STORAGE_AZURE_ALLOWED_CONTAINERS or alias fails closed with invalid_settings
      expect(
        () =>
          new AzureBlobStorageDriver({
            settings: { container: 'attachments', accountName: 'testacct', accountKey: TEST_ACCOUNT_KEY },
            config: { container: 'tenant-approved-container' },
            env: { ...enterpriseEnv, [AZURE_BLOB_ALLOWED_CONTAINERS_ENV]: '$web' },
            isSuperAdmin: false,
          }),
      ).toThrow(expect.objectContaining({ code: 'invalid_settings' }))

      expect(
        () =>
          new AzureBlobStorageDriver({
            settings: { container: 'attachments', accountName: 'testacct', accountKey: TEST_ACCOUNT_KEY },
            config: { container: 'tenant-approved-container' },
            env: { ...enterpriseEnv, [AZURE_BLOB_ALLOWED_CONTAINERS_ENV_ALIAS]: '$web' },
            isSuperAdmin: false,
          }),
      ).toThrow(
        expect.objectContaining({
          code: 'invalid_settings',
          message: expect.stringContaining(AZURE_BLOB_ALLOWED_CONTAINERS_ENV_ALIAS),
        }),
      )

      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          accountName: 'testacct',
          allowedContainers: 'INVALID_UPPERCASE',
        }).success,
      ).toBe(false)

      // Superadmin can choose a custom container
      const superDriver = new AzureBlobStorageDriver({
        settings: { container: 'attachments', accountName: 'testacct', accountKey: TEST_ACCOUNT_KEY },
        config: { container: 'superadmin-container' },
        env: enterpriseEnv,
        isSuperAdmin: true,
      })
      expect(superDriver.getContainer()).toBe('superadmin-container')

      // Definition create() does not elevate trustedCredentialsEnvPrefix to isSuperAdmin
      expect(() =>
        azureBlobStorageDriver.create(
          {
            settings: { container: 'attachments', accountName: 'testacct', accountKey: TEST_ACCOUNT_KEY },
            config: { container: 'operator-backup-container' },
            rawConfig: { container: 'operator-backup-container' },
          },
          {
            logger: SILENT_LOGGER,
            env: enterpriseEnv,
            trustedCredentialsEnvPrefix: true,
          } as Parameters<typeof azureBlobStorageDriver.create>[1],
        ),
      ).toThrow(expect.objectContaining({ code: 'permission_denied' }))

      // Storage host resolution enforces the same restriction (including with trustedPartitionConfig: true)
      registerStorageProviderManifest([
        defineStorageProviderRegistration({
          packageMetadata: packageJson,
          load: async () => azureBlobStorageDriver,
          settings: (env = process.env) => readAzureBlobSettingsFromEnv(env),
        }),
      ])

      await expect(
        resolveStorageProvider(AZURE_BLOB_DRIVER_KEY, {
          env: enterpriseEnv,
          config: { container: 'operator-backup-container' },
          isSuperAdmin: false,
          scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      await expect(
        resolveStorageProvider(AZURE_BLOB_DRIVER_KEY, {
          env: enterpriseEnv,
          config: { container: 'operator-backup-container' },
          trustedPartitionConfig: true,
          scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      const resolvedAllow = await resolveStorageProvider(AZURE_BLOB_DRIVER_KEY, {
        env: { ...enterpriseEnv, [AZURE_BLOB_ALLOWED_CONTAINERS_ENV]: 'tenant-approved-container' },
        config: { container: 'tenant-approved-container' },
        isSuperAdmin: false,
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
      })
      expect((resolvedAllow as AzureBlobStorageDriver).getContainer()).toBe('tenant-approved-container')

      const resolvedSuper = await resolveStorageProvider(AZURE_BLOB_DRIVER_KEY, {
        env: enterpriseEnv,
        config: { container: 'superadmin-container' },
        isSuperAdmin: true,
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
      })
      expect((resolvedSuper as AzureBlobStorageDriver).getContainer()).toBe('superadmin-container')
    })

    it('filters foreign-tenant blobs out of listObjects and supports pagination & StorageProviderService integration', async () => {
      const harness = createInMemoryAzureHarness()
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }

      // Seed foreign-tenant blob directly in container
      harness.blobs.set(
        `exports/invoices/org_${TEST_ORG_ID}/tenant_other-tenant/1700_foreign_secret.pdf`,
        {
          body: Buffer.from('foreign'),
          contentType: 'application/pdf',
          etag: '"foreign"',
          lastModified: new Date(),
        },
      )

      const customDriverDef = {
        ...azureBlobStorageDriver,
        create(
          input: {
            readonly settings: ReturnType<typeof azureBlobSettingsSchema.parse>
            readonly config: ReturnType<typeof azureBlobConfigSchema.parse>
            readonly rawConfig: Readonly<Record<string, unknown>>
          },
          host: {
            readonly logger: typeof SILENT_LOGGER
            readonly env: Record<string, string | undefined>
            readonly scope?: { readonly organizationId: string; readonly tenantId: string } | null
            readonly namespace?: string
            readonly partitionCode?: string
          },
        ) {
          return new AzureBlobStorageDriver({
            settings: input.settings,
            config: input.rawConfig,
            env: host.env,
            scope: host.scope ?? null,
            namespace: host.namespace ?? host.partitionCode,
            logger: host.logger,
            containerClientFactory: () => ({
              containerClient: harness.containerClient,
              serviceClient: harness.serviceClient,
            }),
          })
        },
      }

      registerStorageProviderManifest([
        defineStorageProviderRegistration({
          packageMetadata: packageJson,
          load: async () => customDriverDef,
          settings: (env = process.env) => readAzureBlobSettingsFromEnv(env),
        }),
      ])

      const env = createBaseEnv()
      const service = createStorageProviderService({ env })
      const client = await service.forProvider(AZURE_BLOB_DRIVER_KEY, {
        scope,
        config: { pathPrefix: 'exports' },
      })

      const first = await client.putObject({
        namespace: 'invoices',
        fileName: 'inv-1.pdf',
        buffer: Buffer.from('invoice-1'),
        contentType: 'application/pdf',
      })
      const second = await client.putObject({
        namespace: 'invoices',
        fileName: 'inv-2.pdf',
        buffer: Buffer.from('invoice-2'),
        contentType: 'application/pdf',
      })

      // listObjects returns only caller's tenant objects
      const allListed = await client.listObjects({ namespace: 'invoices' })
      expect(allListed.files.map((f) => f.key).sort()).toEqual([first.key, second.key].sort())

      // Paginated listObjects via byPage
      const page1 = await client.listObjects({ namespace: 'invoices', maxKeys: 1 })
      expect(page1.truncated).toBe(true)
      expect(page1.nextContinuationToken).toBeTruthy()

      // toLocalPath materializes 0600 file and cleans up
      const local = await client.toLocalPath({ namespace: 'invoices', key: first.key })
      try {
        const stat = await fs.lstat(local.filePath)
        expect(stat.mode & 0o177).toBe(0)
        expect(await fs.readFile(local.filePath, 'utf8')).toBe('invoice-1')
      } finally {
        await local.cleanup()
      }

      // Host binding normalization delegates to driver.normalizeBinding
      const normA = await normalizeStorageProviderBinding(
        AZURE_BLOB_DRIVER_KEY,
        { pathPrefix: '/exports/' },
        env,
      )
      const normB = await normalizeStorageProviderBinding(
        AZURE_BLOB_DRIVER_KEY,
        { pathPrefix: 'exports' },
        env,
      )
      expect(normA).toEqual(normB)

      // Host resolves non-superadmin credentialsEnvPrefix fail-closed
      await expect(
        resolveStorageProvider(AZURE_BLOB_DRIVER_KEY, {
          env,
          config: { credentialsEnvPrefix: 'UNLISTED_PREFIX' },
          isSuperAdmin: false,
          scope,
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })
    })

    it('supports downloadToBuffer fallback, plain async-iterable listing, 409 BlobAlreadyExists, and best-effort delete warning', async () => {
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }
      const key = `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_fallback_file.txt`
      const warnings: Array<{ message: string; details?: Record<string, unknown> }> = []
      const bufferOnlyClient: AzureContainerClientLike = {
        async exists() {
          return true
        },
        getBlockBlobClient(name: string) {
          return {
            async uploadData() {
              throw Object.assign(new Error('BlobAlreadyExists: blob exists'), {
                statusCode: 409,
              })
            },
            async uploadStream() {},
            async downloadToBuffer() {
              if (name !== key) {
                throw Object.assign(new Error('Not Found'), { statusCode: 404 })
              }
              return Buffer.from('buffer-only-content', 'utf8')
            },
            async deleteIfExists() {
              throw Object.assign(new Error(`Transient failure AccountKey=${TEST_ACCOUNT_KEY}`), {
                statusCode: 503,
              })
            },
          }
        },
        listBlobsFlat() {
          return {
            async *[Symbol.asyncIterator]() {
              yield { name: key, properties: { contentLength: 19, lastModified: new Date('2026-01-01T00:00:00Z') } }
              yield { name: `docs/org_${TEST_ORG_ID}/tenant_foreign/1700_other.txt`, properties: { contentLength: 5 } }
            },
          }
        },
      }

      const driver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: TEST_ACCOUNT_KEY,
        },
        env: createBaseEnv(),
        scope,
        namespace: 'docs',
        logger: {
          ...SILENT_LOGGER,
          warn(message, details) {
            warnings.push({ message, details })
          },
        },
        containerClientFactory: () => bufferOnlyClient,
      })

      // 409 BlobAlreadyExists -> object_already_exists
      await expect(
        driver.store({
          partitionCode: 'docs',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'file.txt',
          storagePath: key,
          buffer: Buffer.from('dup'),
        }),
      ).rejects.toMatchObject({ code: 'object_already_exists' })

      // downloadToBuffer fallback works for read() and readStream()
      const readRes = await driver.read('docs', key)
      expect(readRes.buffer.toString('utf8')).toBe('buffer-only-content')
      const streamRes = await driver.readStream('docs', key)
      expect((await readStreamToBuffer(streamRes)).toString('utf8')).toBe('buffer-only-content')

      // Plain async-iterable listBlobsFlat fallback filters foreign tenant
      const listed = await driver.listObjects({ prefix: `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/` })
      expect(listed.files.map((f) => f.key)).toEqual([key])
      expect(listed.truncated).toBe(false)

      // Best-effort delete suppresses transient 503 and logs warning without secrets
      await expect(driver.delete('docs', key)).resolves.toBeUndefined()
      expect(warnings).toHaveLength(1)
      expect(warnings[0].details).toMatchObject({ container: 'attachments', code: 'delete_failed' })

      // Strict delete still throws delete_failed with scrubbed message
      let strictErr: unknown
      try {
        await driver.deleteStrict('docs', key)
      } catch (err) {
        strictErr = err
      }
      expect(isStorageDriverError(strictErr)).toBe(true)
      if (isStorageDriverError(strictErr)) {
        expect(strictErr.code).toBe('delete_failed')
        expect(strictErr.message).not.toContain(TEST_ACCOUNT_KEY)
      }
    })
  })

  describe('Security review regressions (Blockers 4-6, Majors 7 & 14, Minors/Nits)', () => {
    it('Blocker 4: rejects connection-string parser differentials, unknown keys, whitespace around =, invalid AccountName/EndpointSuffix, and DevelopmentStorageProxyUri unless allowInternalEndpoints=true', async () => {
      const baseEnv = createBaseEnv({
        OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
        OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
        [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'false',
      })

      // Duplicate keys (case-insensitive SSRF differential)
      const duplicateConn = `blobendpoint=https://safe.blob.core.windows.net;BlobEndpoint=http://169.254.169.254/metadata;AccountName=safe;AccountKey=${TEST_ACCOUNT_KEY}`
      expect(parseAzureConnectionStringIdentity(duplicateConn)).toEqual({
        accountName: null,
        blobEndpoint: null,
      })
      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          connectionString: duplicateConn,
        }).success,
      ).toBe(false)
      expect(
        azureBlobStorageDriver.validateConfig({
          config: {},
          settings: { container: 'attachments', connectionString: duplicateConn },
          stage: 'configured',
        }),
      ).toBe(false)

      // Whitespace around '='
      for (const wsConn of [
        `AccountName =testacct;AccountKey=${TEST_ACCOUNT_KEY}`,
        `AccountName= testacct;AccountKey=${TEST_ACCOUNT_KEY}`,
        `BlobEndpoint =https://testacct.blob.core.windows.net;AccountName=testacct;AccountKey=${TEST_ACCOUNT_KEY}`,
        `BlobEndpoint= https://testacct.blob.core.windows.net;AccountName=testacct;AccountKey=${TEST_ACCOUNT_KEY}`,
      ]) {
        expect(
          azureBlobSettingsSchema.safeParse({ container: 'attachments', connectionString: wsConn })
            .success,
        ).toBe(false)
      }

      // Unknown key
      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          connectionString: `AccountName=testacct;AccountKey=${TEST_ACCOUNT_KEY};SneakyKey=evil`,
        }).success,
      ).toBe(false)

      // Trailing hyphen in AccountName & invalid AccountName / EndpointSuffix
      expect(
        azureBlobSettingsSchema.safeParse({ container: 'attachments', accountName: 'badname-' })
          .success,
      ).toBe(false)
      for (const badIdentConn of [
        `AccountName=badname-;AccountKey=${TEST_ACCOUNT_KEY}`,
        `AccountName=evil.com/path;AccountKey=${TEST_ACCOUNT_KEY}`,
        `AccountName=testacct;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=evil.com/path`,
        `AccountName=testacct;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=evil.com:8443`,
        `AccountName=testacct;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=core.windows-.net`,
      ]) {
        expect(
          azureBlobSettingsSchema.safeParse({
            container: 'attachments',
            connectionString: badIdentConn,
          }).success,
        ).toBe(false)
      }

      // DevelopmentStorageProxyUri rejected with unsafe_endpoint when allowInternalEndpoints !== true
      const proxyConn = 'UseDevelopmentStorage=true;DevelopmentStorageProxyUri=http://127.0.0.1'
      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          connectionString: proxyConn,
        }).success,
      ).toBe(false)

      let proxyErr: unknown
      try {
        new AzureBlobStorageDriver({
          settings: { container: 'attachments', connectionString: proxyConn },
          env: baseEnv,
        })
      } catch (err) {
        proxyErr = err
      }
      expect(isStorageDriverError(proxyErr)).toBe(true)
      if (isStorageDriverError(proxyErr)) {
        expect(proxyErr.code).toBe('unsafe_endpoint')
      }

      // Allowed when allowInternalEndpoints === true
      const allowedProxyDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          connectionString: proxyConn,
          allowInternalEndpoints: true,
        },
        env: createBaseEnv({
          OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
          OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
          [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true',
        }),
      })
      expect(allowedProxyDriver.getEndpoint()).toBe('http://127.0.0.1:10000/devstoreaccount1')

      // Constructs BlobServiceClient directly without BlobServiceClient.fromConnectionString()
      const sdk = await import('@azure/storage-blob')
      const fromConnSpy = jest.spyOn(sdk.BlobServiceClient, 'fromConnectionString')
      try {
        const directKeyDriver = new AzureBlobStorageDriver({
          settings: {
            container: 'attachments',
            connectionString: `DefaultEndpointsProtocol=https;AccountName=testacct;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=core.windows.net`,
            timeoutMs: 25,
          },
          env: baseEnv,
          lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
        })
        // Trigger initClients() via getSignedUrl (does not need network for AccountKey SAS)
        const signed = await directKeyDriver.getSignedUrl({
          storagePath: `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_direct_file.txt`,
          operation: 'download',
          expiresInSeconds: 60,
        })
        expect(signed).toContain('https://testacct.blob.core.windows.net/attachments/')
        expect(fromConnSpy).not.toHaveBeenCalled()

        const directSasDriver = new AzureBlobStorageDriver({
          settings: {
            container: 'attachments',
            connectionString:
              'BlobEndpoint=https://testacct.blob.core.windows.net;SharedAccessSignature=sv=2022-11-02&ss=b&srt=co&sp=r&sig=TESTSAS',
            timeoutMs: 25,
          },
          env: baseEnv,
          lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
        })
        await expect(
          directSasDriver.getSignedUrl({
            storagePath: `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_direct_file.txt`,
            operation: 'download',
          }),
        ).rejects.toMatchObject({ code: 'auth_failed' })
        expect(fromConnSpy).not.toHaveBeenCalled()
      } finally {
        fromConnSpy.mockRestore()
      }
    })

    it('Blocker 5: requires HTTPS endpoints when allowInternalEndpoints !== true (including DefaultEndpointsProtocol=http) and rejects ? / # on endpoints', async () => {
      const noInternalEnv = createBaseEnv({
        OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
        OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
        [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'false',
      })

      // Public plaintext HTTP endpoint -> unsafe_endpoint
      let httpEndpointErr: unknown
      try {
        new AzureBlobStorageDriver({
          settings: {
            container: 'attachments',
            accountName: 'testacct',
            accountKey: TEST_ACCOUNT_KEY,
            endpoint: 'http://storage.public.example',
            allowInternalEndpoints: false,
          },
          env: noInternalEnv,
        })
      } catch (err) {
        httpEndpointErr = err
      }
      expect(isStorageDriverError(httpEndpointErr)).toBe(true)
      if (isStorageDriverError(httpEndpointErr)) {
        expect(httpEndpointErr.code).toBe('unsafe_endpoint')
      }

      // DefaultEndpointsProtocol=http -> unsafe_endpoint
      const httpConn = `DefaultEndpointsProtocol=http;AccountName=testacct;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=core.windows.net`
      let httpConnErr: unknown
      try {
        new AzureBlobStorageDriver({
          settings: {
            container: 'attachments',
            connectionString: httpConn,
            allowInternalEndpoints: false,
          },
          env: noInternalEnv,
        })
      } catch (err) {
        httpConnErr = err
      }
      expect(isStorageDriverError(httpConnErr)).toBe(true)
      if (isStorageDriverError(httpConnErr)) {
        expect(httpConnErr.code).toBe('unsafe_endpoint')
      }

      // validateConfig also throws unsafe_endpoint on DefaultEndpointsProtocol=http
      expect(() =>
        azureBlobStorageDriver.validateConfig({
          config: {},
          settings: { container: 'attachments', connectionString: httpConn },
          stage: 'configured',
        }),
      ).toThrow(/https|DefaultEndpointsProtocol/i)

      // Rejects '?' and '#' on endpoint (including trailing bare '?' / '#')
      for (const badEndpoint of [
        'https://testacct.blob.core.windows.net?foo=bar',
        'https://testacct.blob.core.windows.net?',
        'https://testacct.blob.core.windows.net#frag',
        'https://testacct.blob.core.windows.net#',
      ]) {
        expect(
          azureBlobSettingsSchema.safeParse({
            container: 'attachments',
            accountName: 'testacct',
            endpoint: badEndpoint,
          }).success,
        ).toBe(false)
        expect(() =>
          azureBlobStorageDriver.validateConfig({
            config: {},
            settings: {
              container: 'attachments',
              accountName: 'testacct',
              endpoint: badEndpoint,
            },
            stage: 'configured',
          }),
        ).toThrow(/query|fragment/i)
      }

      // SAS protocol: http:// endpoint with allowInternalEndpoints=true uses HttpsAndHttp;
      // https:// endpoint uses Https only
      const harness = createInMemoryAzureHarness('http://127.0.0.1:10000/devstoreaccount1', 'attachments')
      const internalHttpDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          connectionString: 'UseDevelopmentStorage=true',
          allowInternalEndpoints: true,
        },
        env: createBaseEnv({
          OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
          OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
          [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true',
        }),
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        namespace: 'docs',
        containerClientFactory: () => harness.containerClient,
      })
      const internalSas = await internalHttpDriver.getSignedUrl({
        storagePath: `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_dev_file.txt`,
        operation: 'download',
        expiresInSeconds: 120,
      })
      expect(new URL(internalSas).searchParams.get('spr')).toBe('https,http')
    })

    it('Blocker 6: enforces defaultNamespace isolation across all object read/write/delete/toLocalPath/listObjects/getSignedUrl ops', async () => {
      const harness = createInMemoryAzureHarness()
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }
      const driver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: TEST_ACCOUNT_KEY,
        },
        env: createBaseEnv(),
        scope,
        namespace: 'invoices',
        containerClientFactory: () => harness.containerClient,
      })

      const ownKey = `invoices/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_abcd_own.txt`
      const otherKey = `hr/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_abcd_secret.txt`
      harness.blobs.set(ownKey, {
        body: Buffer.from('own-data'),
        contentType: 'text/plain',
        etag: '"e1"',
        lastModified: new Date(),
      })
      harness.blobs.set(otherKey, {
        body: Buffer.from('hr-data'),
        contentType: 'text/plain',
        etag: '"e2"',
        lastModified: new Date(),
      })

      // Empty partitionCode defaults to defaultNamespace ('invoices'), so ownKey works & otherKey fails
      expect(
        driver.prepareStoragePath({
          partitionCode: '',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'a.txt',
        }),
      ).toMatch(/^invoices\//)
      expect((await driver.read('', ownKey)).buffer.toString('utf8')).toBe('own-data')
      await expect(driver.read('', otherKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.readStream('', otherKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.toLocalPath('', otherKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.delete('', otherKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.deleteStrict('', otherKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.deletePendingUpload('', otherKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })

      // Foreign partitionCode ('hr') rejected across ALL object operations
      expect(() =>
        driver.prepareStoragePath({
          partitionCode: 'hr',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.txt',
        }),
      ).toThrow(/namespace/i)
      await expect(
        driver.store({
          partitionCode: 'hr',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.txt',
          buffer: Buffer.from('x'),
        }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(
        driver.storeStream({
          partitionCode: 'hr',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.txt',
          stream: Readable.from([Buffer.from('x')]),
        }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.read('hr', otherKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.readStream('hr', otherKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.toLocalPath('hr', otherKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.delete('hr', otherKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.deleteStrict('hr', otherKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.deletePendingUpload('hr', otherKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.listObjects({ prefix: 'hr/' })).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(
        driver.getSignedUrl({ storagePath: otherKey, operation: 'download' }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
    })

    it('Major 7: fails closed when isSuperAdmin is undefined and credentialsEnvPrefix is not allowlisted', () => {
      const tenantConn = `DefaultEndpointsProtocol=https;AccountName=tenanta;AccountKey=${TEST_ACCOUNT_KEY};EndpointSuffix=core.windows.net`
      const env = createBaseEnv({
        OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
        OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
        UNLISTED_AZ_CONNECTION_STRING: tenantConn,
      })

      // resolveAzureBlobAuth with isSuperAdmin omitted -> permission_denied
      let authErr: unknown
      try {
        resolveAzureBlobAuth({
          settings: { container: 'attachments' },
          credentialsEnvPrefix: 'UNLISTED_AZ',
          env,
        })
      } catch (err) {
        authErr = err
      }
      expect(isStorageDriverError(authErr)).toBe(true)
      if (isStorageDriverError(authErr)) {
        expect(authErr.code).toBe('permission_denied')
      }

      // OM_STORAGE_AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES alias authorizes non-superadmin prefix
      const aliasEnv = createBaseEnv({
        OM_STORAGE_AZURE_ACCOUNT_NAME: undefined,
        OM_STORAGE_AZURE_ACCOUNT_KEY: undefined,
        OM_STORAGE_AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES: 'UNLISTED_AZ',
        UNLISTED_AZ_CONNECTION_STRING: tenantConn,
      })
      const aliasResolved = resolveAzureBlobAuth({
        settings: { container: 'attachments' },
        credentialsEnvPrefix: 'UNLISTED_AZ',
        env: aliasEnv,
      })
      expect(aliasResolved.mode).toBe('connection_string')
      expect(aliasResolved.accountName).toBe('tenanta')

      // Constructor with isSuperAdmin omitted -> permission_denied
      let ctorErr: unknown
      try {
        new AzureBlobStorageDriver({
          settings: { container: 'attachments' },
          config: { credentialsEnvPrefix: 'UNLISTED_AZ' },
          env,
        })
      } catch (err) {
        ctorErr = err
      }
      expect(isStorageDriverError(ctorErr)).toBe(true)
      if (isStorageDriverError(ctorErr)) {
        expect(ctorErr.code).toBe('permission_denied')
      }

      // driver.create with non-privileged host -> permission_denied
      let createErr: unknown
      try {
        azureBlobStorageDriver.create(
          {
            settings: { container: 'attachments' },
            config: { credentialsEnvPrefix: 'UNLISTED_AZ' },
            rawConfig: { credentialsEnvPrefix: 'UNLISTED_AZ' },
          },
          { logger: SILENT_LOGGER, env },
        )
      } catch (err) {
        createErr = err
      }
      expect(isStorageDriverError(createErr)).toBe(true)
      if (isStorageDriverError(createErr)) {
        expect(createErr.code).toBe('permission_denied')
      }
    })

    it('Major 14: aborts active storeStream uploads on deletePendingUpload, propagates abortSignal to stageBlock, wraps readStream with timeout & Bearer/SharedKey scrubbing, re-checks DNS per op, and tightens isStandardAzureBlobEndpoint', async () => {
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }
      const targetKey = `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_active_upload.bin`

      // 1. deletePendingUpload aborts active storeStream & stageBlock receives abortSignal
      let stageBlockSignal: AbortSignal | undefined
      let stageBlockAborted = false
      let stageStartedResolve: (() => void) | undefined
      const stageStarted = new Promise<void>((resolve) => {
        stageStartedResolve = resolve
      })

      const stagingClient: AzureContainerClientLike = {
        async exists() {
          return true
        },
        getBlockBlobClient() {
          return {
            async uploadData() {},
            async stageBlock(_blockId, _body, _len, opts) {
              stageBlockSignal = opts?.abortSignal
              stageStartedResolve?.()
              return new Promise((_resolve, reject) => {
                if (opts?.abortSignal?.aborted) {
                  stageBlockAborted = true
                  reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
                  return
                }
                opts?.abortSignal?.addEventListener(
                  'abort',
                  () => {
                    stageBlockAborted = true
                    reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
                  },
                  { once: true },
                )
              })
            },
            async uploadStream(stream) {
              // Simulate @azure/storage-blob's uploadStream which omits abortSignal when calling this.stageBlock()
              const chunks: Buffer[] = []
              for await (const c of stream) {
                chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
                await this.stageBlock!('blk1', chunks[0], chunks[0].length, {})
              }
            },
            async deleteIfExists() {
              return { succeeded: true }
            },
          }
        },
        listBlobsFlat() {
          return { async *[Symbol.asyncIterator]() {} }
        },
      }

      const uploadDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: TEST_ACCOUNT_KEY,
          timeoutMs: 5000,
        },
        env: createBaseEnv(),
        scope,
        namespace: 'docs',
        containerClientFactory: () => stagingClient,
      })

      const slowSource = new Readable({
        read() {
          this.push(Buffer.from('chunk-1'))
        },
      })
      const uploadPromise = uploadDriver.storeStream({
        partitionCode: 'docs',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'active_upload.bin',
        storagePath: targetKey,
        stream: slowSource,
      })
      // Prevent unhandled rejection before expect
      uploadPromise.catch(() => undefined)

      await stageStarted
      expect(stageBlockSignal).toBeDefined()
      expect(stageBlockSignal?.aborted).toBe(false)

      await uploadDriver.deletePendingUpload('docs', targetKey)
      await expect(uploadPromise).rejects.toMatchObject({ code: 'timeout' })
      expect(stageBlockAborted).toBe(true)
      expect(slowSource.destroyed).toBe(true)

      // 2. readStream wraps stream in scrubbing PassThrough (scrubbing Bearer & SharedKey) and enforces timeout
      let downloadMode: 'leaky_error' | 'stall' = 'leaky_error'
      const streamTestClient: AzureContainerClientLike = {
        async exists() {
          return true
        },
        getBlockBlobClient() {
          return {
            async uploadData() {},
            async uploadStream() {},
            async deleteIfExists() {
              return { succeeded: true }
            },
            async download() {
              if (downloadMode === 'leaky_error') {
                const failing = new Readable({
                  read() {
                    this.destroy(
                      new Error(
                        `Upstream failure Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.SECRET_JWT SharedKey testacct:TOPSECRET_HMAC== SharedKeyLite testacct:LITE_HMAC==`,
                      ),
                    )
                  },
                })
                return { readableStreamBody: failing }
              }
              // Stalled stream that never pushes or ends
              const stalled = new Readable({ read() {} })
              return { readableStreamBody: stalled }
            },
          }
        },
        listBlobsFlat() {
          return { async *[Symbol.asyncIterator]() {} }
        },
      }

      const streamDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: TEST_ACCOUNT_KEY,
          timeoutMs: 60,
        },
        env: createBaseEnv(),
        scope,
        namespace: 'docs',
        containerClientFactory: () => streamTestClient,
      })

      downloadMode = 'leaky_error'
      const errStream = await streamDriver.readStream('docs', targetKey)
      let streamErr: unknown
      try {
        await readStreamToBuffer(errStream)
      } catch (err) {
        streamErr = err
      }
      expect(isStorageDriverError(streamErr)).toBe(true)
      if (isStorageDriverError(streamErr)) {
        expect(streamErr.code).toBe('download_failed')
        expect(streamErr.message).not.toContain('SECRET_JWT')
        expect(streamErr.message).not.toContain('TOPSECRET_HMAC')
        expect(streamErr.message).not.toContain('LITE_HMAC')
      }

      downloadMode = 'stall'
      const stalledStream = await streamDriver.readStream('docs', targetKey)
      await expect(readStreamToBuffer(stalledStream)).rejects.toMatchObject({ code: 'timeout' })

      // 3. Re-verifies custom endpoints against DNS SSRF per op (DNS rebinding after first op)
      const harness = createInMemoryAzureHarness('https://rebind.example', 'attachments')
      let dnsCalls = 0
      const rebindDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: TEST_ACCOUNT_KEY,
          endpoint: 'https://rebind.example',
          allowInternalEndpoints: false,
        },
        env: createBaseEnv(),
        scope,
        namespace: 'docs',
        lookupHost: async () => {
          dnsCalls += 1
          return dnsCalls === 1
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '169.254.169.254', family: 4 }]
        },
        containerClientFactory: () => harness.containerClient,
      })

      await expect(rebindDriver.probe()).resolves.toMatchObject({ ok: true })
      await expect(rebindDriver.probe()).resolves.toMatchObject({
        ok: false,
        code: 'unsafe_endpoint',
      })
      expect(dnsCalls).toBe(2)

      // 4. Tightened isStandardAzureBlobEndpoint rejects non-standard port & multi-label subdomain
      expect(isStandardAzureBlobEndpoint('https://testacct.blob.core.windows.net', 'testacct')).toBe(
        true,
      )
      expect(
        isStandardAzureBlobEndpoint('https://testacct.blob.core.windows.net:443', 'testacct'),
      ).toBe(true)
      expect(
        isStandardAzureBlobEndpoint('https://testacct.blob.core.windows.net:8443', 'testacct'),
      ).toBe(false)
      expect(isStandardAzureBlobEndpoint('https://testacct.blob.core.windows.net:8443')).toBe(false)
      expect(isStandardAzureBlobEndpoint('https://sub.testacct.blob.core.windows.net')).toBe(false)
      expect(
        isStandardAzureBlobEndpoint('https://sub.testacct.blob.core.windows.net', 'testacct'),
      ).toBe(false)
      expect(isStandardAzureBlobEndpoint('https://testacct-.blob.core.windows.net')).toBe(false)
      expect(isStandardAzureBlobEndpoint('https://testacct.blob.core.windows.net/extra')).toBe(
        false,
      )
      expect(isStandardAzureBlobEndpoint('https://testacct.blob.core.windows.net?foo=1')).toBe(
        false,
      )
      expect(isStandardAzureBlobEndpoint('http://testacct.blob.core.windows.net')).toBe(false)

      for (const nonStandard of [
        'https://testacct.blob.core.windows.net:8443',
        'https://sub.testacct.blob.core.windows.net',
      ]) {
        const d = new AzureBlobStorageDriver({
          settings: {
            container: 'attachments',
            accountName: 'testacct',
            accountKey: TEST_ACCOUNT_KEY,
            endpoint: nonStandard,
            allowInternalEndpoints: false,
          },
          env: createBaseEnv(),
          lookupHost: async () => [{ address: '169.254.169.254', family: 4 }],
          containerClientFactory: () => harness.containerClient,
        })
        await expect(d.probe()).resolves.toMatchObject({ ok: false, code: 'unsafe_endpoint' })
      }
    })

    it('Minors & Nits: validateConfig explicit allowInternal, expiresInSeconds >= 1, 7-day Managed Identity SAS startsOn clamping, toLocalPath/listObjects timeout AbortSignal, normalizeAzureBlobBinding accountName from endpoint, resolveAzureBlobAuth edition gate, and bounded uploadBufferSizeBytes', async () => {
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }
      const key = `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_minor_file.txt`

      // 1. validateConfig ignores process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV] when settings.allowInternalEndpoints is undefined
      const prevAllowInternal = process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]
      process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV] = 'true'
      try {
        expect(() =>
          azureBlobStorageDriver.validateConfig({
            config: {},
            settings: {
              container: 'attachments',
              accountName: 'testacct',
              endpoint: 'http://127.0.0.1:10000/devstoreaccount1',
            },
            stage: 'configured',
          }),
        ).toThrow(/HTTPS|internal|private|unsafe/i)
      } finally {
        if (prevAllowInternal === undefined) {
          delete process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]
        } else {
          process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV] = prevAllowInternal
        }
      }

      // 2. expiresInSeconds requires finite >= 1 & 7-day Managed Identity SAS clamps startsOn
      const harness = createInMemoryAzureHarness()
      const miDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          authMode: 'managed_identity',
          accountName: 'testacct',
        },
        env: createBaseEnv({ OM_STORAGE_AZURE_ACCOUNT_KEY: undefined }),
        scope,
        namespace: 'docs',
        containerClientFactory: () => ({
          containerClient: harness.containerClient,
          serviceClient: harness.serviceClient,
        }),
      })

      for (const badExpires of [0.5, 0, -10, Number.NaN, Number.POSITIVE_INFINITY, MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS + 1]) {
        await expect(
          miDriver.getSignedUrl({
            storagePath: key,
            operation: 'download',
            expiresInSeconds: badExpires,
          }),
        ).rejects.toMatchObject({ code: 'invalid_config' })
      }

      await miDriver.getSignedUrl({
        storagePath: key,
        operation: 'download',
        expiresInSeconds: MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS,
      })
      expect(harness.delegationKeyCalls).toHaveLength(1)
      const { startsOn, expiresOn } = harness.delegationKeyCalls[0]
      expect(expiresOn.getTime() - startsOn.getTime()).toBeLessThanOrEqual(
        MAX_AZURE_SIGNED_URL_EXPIRES_SECONDS * 1000,
      )

      // 3. listObjects & toLocalPath pass timeout AbortSignal and abort on stall
      let listSignal: AbortSignal | undefined
      const slowListAndReadClient: AzureContainerClientLike = {
        async exists() {
          return true
        },
        getBlockBlobClient() {
          return {
            async uploadData() {},
            async uploadStream() {},
            async deleteIfExists() {
              return { succeeded: true }
            },
            async download() {
              return { readableStreamBody: new Readable({ read() {} }) }
            },
          }
        },
        listBlobsFlat(opts) {
          listSignal = opts?.abortSignal
          return {
            async *[Symbol.asyncIterator]() {
              await new Promise(() => {})
            },
          }
        },
      }
      const timeoutDriver = new AzureBlobStorageDriver({
        settings: {
          container: 'attachments',
          accountName: 'testacct',
          accountKey: TEST_ACCOUNT_KEY,
          timeoutMs: 50,
        },
        env: createBaseEnv(),
        scope,
        namespace: 'docs',
        containerClientFactory: () => slowListAndReadClient,
      })
      await expect(
        timeoutDriver.listObjects({ prefix: `docs/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/` }),
      ).rejects.toMatchObject({
        code: 'timeout',
      })
      expect(listSignal).toBeDefined()
      expect(listSignal?.aborted).toBe(true)

      await expect(timeoutDriver.toLocalPath('docs', key)).rejects.toMatchObject({
        code: 'timeout',
      })

      // 4. normalizeAzureBlobBinding extracts accountName from endpoint
      const endpointOnlyBinding = normalizeAzureBlobBinding({
        settings: {
          container: 'attachments',
          endpoint: 'https://derivedacct.blob.core.windows.net/',
        },
        config: {},
      })
      expect(endpointOnlyBinding.accountName).toBe('derivedacct')
      expect(endpointOnlyBinding.endpoint).toBe('https://derivedacct.blob.core.windows.net')

      const sasConnBinding = normalizeAzureBlobBinding({
        settings: {
          container: 'attachments',
          connectionString:
            'BlobEndpoint=https://derivedacct.blob.core.windows.net;SharedAccessSignature=sv=2022&sig=abc',
        },
        config: {},
      })
      expect(sasConnBinding.accountName).toBe('derivedacct')

      // 5. resolveAzureBlobAuth enforces assertEnterpriseStorageEnabled
      let editionErr: unknown
      try {
        resolveAzureBlobAuth({
          settings: { container: 'attachments', accountName: 'testacct' },
          env: { [ENTERPRISE_MODULES_ENV]: 'false' },
        })
      } catch (err) {
        editionErr = err
      }
      expect(isStorageDriverError(editionErr)).toBe(true)
      if (isStorageDriverError(editionErr)) {
        expect(editionErr.code).toBe('edition_unavailable')
      }

      // 6. uploadBufferSizeBytes is bounded
      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          accountName: 'testacct',
          uploadBufferSizeBytes: MIN_AZURE_UPLOAD_BUFFER_SIZE_BYTES - 1,
        }).success,
      ).toBe(false)
      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          accountName: 'testacct',
          uploadBufferSizeBytes: MAX_AZURE_UPLOAD_BUFFER_SIZE_BYTES + 1,
        }).success,
      ).toBe(false)
      expect(
        azureBlobSettingsSchema.safeParse({
          container: 'attachments',
          accountName: 'testacct',
          uploadBufferSizeBytes: MIN_AZURE_UPLOAD_BUFFER_SIZE_BYTES,
        }).success,
      ).toBe(true)
    })
  })

  describe('Enterprise StorageDriver conformance suite', () => {
    const container = 'conformance-azure-container'

    describeEnterpriseStorageDriverContract({
      name: '@open-mercato/enterprise-storage-azure-blob',
      partitionCode: 'conformance',
      orgId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      foreignTenantStoragePath: 'conformance/org_other/tenant_other/1700_abc_secret.txt',
      createDriver: (): StorageDriverInstance => {
        const harness = createInMemoryAzureHarness(
          'https://conformanceacct.blob.core.windows.net',
          container,
        )
        const env = createBaseEnv({
          OM_STORAGE_AZURE_CONTAINER: container,
          OM_STORAGE_AZURE_ACCOUNT_NAME: 'conformanceacct',
        })
        const parsedSettings = azureBlobSettingsSchema.parse(readAzureBlobSettingsFromEnv(env))
        return new AzureBlobStorageDriver({
          settings: parsedSettings,
          config: {},
          env,
          scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
          namespace: 'conformance',
          logger: SILENT_LOGGER,
          containerClientFactory: () => ({
            containerClient: harness.containerClient,
            serviceClient: harness.serviceClient,
          }),
        })
      },
      createWithEnterpriseDisabled: () =>
        azureBlobStorageDriver.create(
          {
            settings: {
              container,
              accountName: 'conformanceacct',
              accountKey: TEST_ACCOUNT_KEY,
            },
            config: {},
            rawConfig: {},
          },
          {
            logger: SILENT_LOGGER,
            env: { [ENTERPRISE_MODULES_ENV]: 'false' },
            scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
          },
        ),
      createWithUnsafeEndpoint: () =>
        azureBlobStorageDriver.create(
          {
            settings: {
              container,
              accountName: 'conformanceacct',
              accountKey: TEST_ACCOUNT_KEY,
              endpoint: 'http://169.254.169.254/latest/meta-data/',
              allowInternalEndpoints: false,
            },
            config: {},
            rawConfig: {},
          },
          {
            logger: SILENT_LOGGER,
            env: { [ENTERPRISE_MODULES_ENV]: 'true' },
            scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
          },
        ),
    })
  })
})
