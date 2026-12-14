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
  AZURE_BLOB_ALLOWED_CREDENTIAL_PREFIXES_ENV,
  AZURE_BLOB_DRIVER_KEY,
  AZURE_BLOB_PROVIDER_ID,
  AzureBlobStorageDriver,
  DEFAULT_AZURE_UPLOAD_BUFFER_SIZE_BYTES,
  DEFAULT_AZURE_UPLOAD_MAX_CONCURRENCY,
  azureBlobConfigSchema,
  azureBlobSettingsSchema,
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
      // managed_identity (default when no explicit secret)
      const mi = resolveAzureBlobAuth({
        settings: azureBlobSettingsSchema.parse({
          container: 'attachments',
          accountName: 'prodacct',
        }),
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
      })
      const parsedDl = new URL(dlUrl)
      expect(parsedDl.origin).toBe('https://testacct.blob.core.windows.net')
      expect(parsedDl.searchParams.get('sp')).toBe('r')
      expect(parsedDl.searchParams.get('sr')).toBe('b')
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
      expect(parsedUl.searchParams.get('rsct')).toBe('application/pdf')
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
      const listed = await driver.listObjects({ prefix: 'docs/' })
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
