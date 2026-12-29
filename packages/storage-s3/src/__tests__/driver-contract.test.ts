/** @jest-environment node */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { asValue, createContainer } from 'awilix'

type StoredObject = {
  body: Buffer
  contentType?: string
  lastModified: Date
}

type MultipartState = {
  key: string
  contentType?: string
  parts: Map<number, { body: Buffer; etag: string }>
}

const mockBuckets = new Map<string, Map<string, StoredObject>>()
const mockMultiparts = new Map<string, MultipartState>()
const s3ClientConfigs: Array<Record<string, unknown>> = []
let headBucketError: Error | null = null
let multipartCounter = 0

function getOrCreateBucket(bucket: string): Map<string, StoredObject> {
  let map = mockBuckets.get(bucket)
  if (!map) {
    map = new Map()
    mockBuckets.set(bucket, map)
  }
  return map
}

function makeAwsError(name: string, message: string, httpStatusCode: number): Error & { Code: string; $metadata: { httpStatusCode: number } } {
  const err = new Error(message) as Error & { Code: string; $metadata: { httpStatusCode: number } }
  err.name = name
  err.Code = name
  err.$metadata = { httpStatusCode }
  return err
}

const mockSend = jest.fn(async (command: Record<string, unknown>, _options?: unknown) => {
  const bucket = String(command.Bucket ?? '')
  const objects = getOrCreateBucket(bucket)

  switch (command._type) {
    case 'PutObject': {
      const key = String(command.Key)
      if (command.IfNoneMatch === '*' && objects.has(key)) {
        throw makeAwsError('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold', 412)
      }
      const body = Buffer.isBuffer(command.Body)
        ? Buffer.from(command.Body)
        : Buffer.from(String(command.Body ?? ''))
      objects.set(key, {
        body,
        contentType: typeof command.ContentType === 'string' ? command.ContentType : undefined,
        lastModified: new Date(),
      })
      return {}
    }

    case 'CreateMultipartUpload': {
      multipartCounter += 1
      const uploadId = `mp-${multipartCounter}`
      mockMultiparts.set(uploadId, {
        key: String(command.Key),
        contentType: typeof command.ContentType === 'string' ? command.ContentType : undefined,
        parts: new Map(),
      })
      return { UploadId: uploadId }
    }

    case 'UploadPart': {
      const uploadId = String(command.UploadId)
      const state = mockMultiparts.get(uploadId)
      if (!state) throw makeAwsError('NoSuchUpload', 'Upload does not exist', 404)
      const partNumber = Number(command.PartNumber)
      const body = Buffer.isBuffer(command.Body) ? Buffer.from(command.Body) : Buffer.from(String(command.Body ?? ''))
      const etag = `"etag-${partNumber}"`
      state.parts.set(partNumber, { body, etag })
      return { ETag: etag }
    }

    case 'CompleteMultipartUpload': {
      const uploadId = String(command.UploadId)
      const key = String(command.Key)
      const state = mockMultiparts.get(uploadId)
      if (!state) throw makeAwsError('NoSuchUpload', 'Upload does not exist', 404)
      if (command.IfNoneMatch === '*' && objects.has(key)) {
        throw makeAwsError('PreconditionFailed', 'Object already exists', 412)
      }
      const ordered = [...state.parts.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, part]) => part.body)
      objects.set(key, {
        body: Buffer.concat(ordered),
        contentType: state.contentType,
        lastModified: new Date(),
      })
      mockMultiparts.delete(uploadId)
      return {}
    }

    case 'AbortMultipartUpload': {
      mockMultiparts.delete(String(command.UploadId))
      return {}
    }

    case 'ListMultipartUploads': {
      const prefix = String(command.Prefix ?? '')
      const uploads = [...mockMultiparts.entries()]
        .filter(([, state]) => state.key.startsWith(prefix))
        .map(([UploadId, state]) => ({ Key: state.key, UploadId }))
      return { Uploads: uploads, IsTruncated: false }
    }

    case 'GetObject': {
      const key = String(command.Key)
      const item = objects.get(key)
      if (!item) {
        throw makeAwsError('NoSuchKey', `The specified key does not exist: ${key}`, 404)
      }
      return {
        Body: Readable.from([Buffer.from(item.body)]),
        ContentType: item.contentType,
      }
    }

    case 'DeleteObject': {
      objects.delete(String(command.Key))
      return {}
    }

    case 'ListObjectsV2': {
      const prefix = String(command.Prefix ?? '')
      const maxKeys = typeof command.MaxKeys === 'number' ? command.MaxKeys : 1000
      const contents = [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .slice(0, maxKeys)
        .map(([Key, item]) => ({
          Key,
          Size: item.body.length,
          LastModified: item.lastModified,
        }))
      return { Contents: contents, IsTruncated: false }
    }

    case 'HeadBucket': {
      if (headBucketError) throw headBucketError
      return {}
    }

    default:
      return {}
  }
})

jest.mock('@aws-sdk/client-s3', () => {
  const makeCommand = (type: string) =>
    jest.fn().mockImplementation((params: Record<string, unknown>) => ({ _type: type, ...params }))
  return {
    S3Client: jest.fn().mockImplementation((config: Record<string, unknown>) => {
      s3ClientConfigs.push(config)
      return { send: mockSend, destroy: jest.fn() }
    }),
    PutObjectCommand: makeCommand('PutObject'),
    GetObjectCommand: makeCommand('GetObject'),
    DeleteObjectCommand: makeCommand('DeleteObject'),
    ListObjectsV2Command: makeCommand('ListObjectsV2'),
    CreateMultipartUploadCommand: makeCommand('CreateMultipartUpload'),
    UploadPartCommand: makeCommand('UploadPart'),
    CompleteMultipartUploadCommand: makeCommand('CompleteMultipartUpload'),
    ListMultipartUploadsCommand: makeCommand('ListMultipartUploads'),
    AbortMultipartUploadCommand: makeCommand('AbortMultipartUpload'),
    HeadBucketCommand: makeCommand('HeadBucket'),
  }
})

const mockGetSignedUrl = jest.fn(async (_client: unknown, command: Record<string, unknown>, opts?: { expiresIn?: number }) => {
  const op = command._type === 'PutObject' ? 'upload' : 'download'
  return `https://s3.example.test/${command.Bucket}/${encodeURIComponent(String(command.Key))}?op=${op}&expires=${opts?.expiresIn ?? 3600}`
})

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...(args as [unknown, Record<string, unknown>, { expiresIn?: number }?])),
}))

import {
  STORAGE_DRIVER_CONTRACT_VERSION,
  defineStorageProviderRegistration,
  isStorageDriverError,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
  validateStorageDriverPackageMetadata,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  getStorageCredentialEnhancer,
  getStorageProviderCatalog,
  registerLegacyStorageDriver,
  resetStorageHostForTests,
  resolvePreloadedStorageProviderSync,
  resolveStorageProvider,
} from '@open-mercato/shared/lib/storage/storage-host'
import { createStorageProviderService } from '@open-mercato/shared/lib/storage/storage-service'
import { describeStorageDriverContract } from '@open-mercato/shared/lib/storage/testing'
import { getProcessDiRegistrar, runProcessActivations } from '@open-mercato/shared/lib/di/process-registrar'
import { runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import defaultDriver, {
  S3_STORAGE_CAPABILITIES,
  S3_STORAGE_PROVIDER_ID,
  normalizeS3Binding,
  s3StorageDriverDefinition,
} from '../driver'
import * as rootExports from '../index'
import { S3StorageDriver } from '../modules/storage_s3/lib/s3-driver'
import { register as registerStorageS3Di } from '../modules/storage_s3/di'

const packageJson = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'),
) as Record<string, unknown>

beforeEach(() => {
  mockBuckets.clear()
  mockMultiparts.clear()
  s3ClientConfigs.length = 0
  headBucketError = null
  mockSend.mockClear()
  mockGetSignedUrl.mockClear()
})

describeStorageDriverContract({
  name: '@open-mercato/storage-s3',
  definition: s3StorageDriverDefinition,
  createDriver: () =>
    s3StorageDriverDefinition.create(
      {
        settings: {},
        config: { bucket: 'conformance-bucket', region: 'eu-central-1' },
        rawConfig: {
          bucket: 'conformance-bucket',
          region: 'eu-central-1',
          accessKeyId: 'conformance-ak',
          secretAccessKey: 'conformance-sk',
          credentialSource: 'tenant_integration',
        },
      },
      {
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        env: {},
        scope: {
          tenantId: '22222222-2222-4222-8222-222222222222',
          organizationId: '11111111-1111-4111-8111-111111111111',
        },
        namespace: 'conformance',
        partitionCode: 'conformance',
      },
    ),
})

describe('@open-mercato/storage-s3 package metadata and driver definition', () => {
  it('declares valid openMercato.storageDriver metadata and package exports', () => {
    const validated = validateStorageDriverPackageMetadata(packageJson)
    expect(validated.packageName).toBe('@open-mercato/storage-s3')
    expect(validated.driver.contractVersion).toBe(STORAGE_DRIVER_CONTRACT_VERSION)
    expect(validated.driver.id).toBe('open-mercato/s3')
    expect(validated.driver.driverKey).toBe('s3')
    expect(validated.driver.mode).toBe('remote')
    expect(validated.driver.edition).toBe('oss')
    expect(validated.driver.labelKey).toBe('attachments.storageProviders.s3.label')
    expect(validated.driver.defaultLabel).toBe('Amazon S3 / S3-compatible')
    expect(validated.driver.credentialModes).toEqual(['integration', 'env', 'workload_identity'])
    expect(validated.driver.capabilities).toEqual(S3_STORAGE_CAPABILITIES)
    expect(validated.driver.configFields.map((f) => f.key)).toEqual([
      'bucket',
      'region',
      'endpoint',
      'forcePathStyle',
      'credentialsEnvPrefix',
    ])
    expect(
      validated.driver.configFields.find((f) => f.key === 'credentialsEnvPrefix')?.superAdminOrAllowlistedOnly,
    ).toBe(true)

    const exportsMap = packageJson.exports as Record<string, unknown>
    expect(exportsMap['./package.json']).toBe('./package.json')
    expect(exportsMap['./driver']).toEqual({
      '@open-mercato/source': './src/driver.ts',
      types: './dist/driver.d.ts',
      default: './dist/driver.js',
    })

    expect(defaultDriver).toBe(s3StorageDriverDefinition)
    expect(rootExports.default).toBe(s3StorageDriverDefinition)
    expect(rootExports.s3StorageDriverDefinition).toBe(s3StorageDriverDefinition)
  })

  it('normalizes equivalent S3 bindings and differentiates distinct targets', () => {
    const base = normalizeS3Binding({
      settings: {},
      config: {
        bucket: ' my-bucket ',
        endpoint: 'HTTPS://S3.Example.COM/',
        pathPrefix: '/uploads/v1/',
        forcePathStyle: true,
        credentialsEnvPrefix: ' MY_S3 ',
      },
    })
    const equivalent = normalizeS3Binding({
      settings: { region: 'us-east-1' },
      config: {
        bucket: 'my-bucket',
        endpoint: 'https://s3.example.com',
        pathPrefix: 'uploads/v1',
        forcePathStyle: true,
        credentialsEnvPrefix: 'MY_S3',
      },
    })
    const differentBucket = normalizeS3Binding({
      settings: {},
      config: { bucket: 'other-bucket' },
    })

    expect(base).toEqual(equivalent)
    expect(base).toEqual({
      bucket: 'my-bucket',
      region: 'us-east-1',
      endpoint: 'https://s3.example.com',
      forcePathStyle: true,
      pathPrefix: 'uploads/v1',
      credentialsEnvPrefix: 'MY_S3',
    })
    expect(base).not.toEqual(differentBucket)
  })
})

describe('S3StorageDriver error mapping, probe, and StorageDriverInstance overloads', () => {
  it('maps NoSuchKey/NotFound to StorageDriverError(object_not_found) while preserving AWS error properties', async () => {
    const driver = new S3StorageDriver({ bucket: 'err-bucket', region: 'eu-central-1' })

    let caught: unknown
    try {
      await driver.read('docs', 'docs/org_o/tenant_t/missing.txt')
    } catch (err) {
      caught = err
    }

    expect(isStorageDriverError(caught)).toBe(true)
    if (isStorageDriverError(caught)) {
      expect(caught.code).toBe('object_not_found')
      expect(caught.name).toBe('NoSuchKey')
      expect((caught as unknown as { Code?: string }).Code).toBe('NoSuchKey')
    }

    let streamCaught: unknown
    try {
      await driver.readStream('docs', 'docs/org_o/tenant_t/missing.txt')
    } catch (err) {
      streamCaught = err
    }
    expect(isStorageDriverError(streamCaught)).toBe(true)
    if (isStorageDriverError(streamCaught)) {
      expect(streamCaught.code).toBe('object_not_found')
      expect(streamCaught.name).toBe('NoSuchKey')
    }
  })

  it('maps PreconditionFailed to StorageDriverError(object_already_exists) while preserving AWS error properties', async () => {
    const driver = new S3StorageDriver({ bucket: 'err-bucket', region: 'eu-central-1' })
    const key = 'docs/org_o/tenant_t/existing.txt'
    await driver.store({
      partitionCode: 'docs',
      orgId: 'o',
      tenantId: 't',
      fileName: 'existing.txt',
      storagePath: key,
      buffer: Buffer.from('v1'),
    })

    let caught: unknown
    try {
      await driver.store({
        partitionCode: 'docs',
        orgId: 'o',
        tenantId: 't',
        fileName: 'existing.txt',
        storagePath: key,
        buffer: Buffer.from('v2'),
      })
    } catch (err) {
      caught = err
    }

    expect(isStorageDriverError(caught)).toBe(true)
    if (isStorageDriverError(caught)) {
      expect(caught.code).toBe('object_already_exists')
      expect(caught.name).toBe('PreconditionFailed')
      expect((caught as unknown as { Code?: string }).Code).toBe('PreconditionFailed')
    }
  })

  it('supports object-based getSignedUrl and listObjects alongside positional signatures and implements probe()', async () => {
    const driver = new S3StorageDriver({ bucket: 'ops-bucket', region: 'eu-central-1' })
    expect(driver.providerId).toBe(S3_STORAGE_PROVIDER_ID)
    expect(driver.capabilities).toEqual(S3_STORAGE_CAPABILITIES)

    const stored = await driver.store({
      partitionCode: 'docs',
      orgId: 'o',
      tenantId: 't',
      fileName: 'a.txt',
      buffer: Buffer.from('hello'),
      contentType: 'text/plain',
    })

    const signed = await driver.getSignedUrl({
      storagePath: stored.storagePath,
      operation: 'download',
      expiresInSeconds: 120,
    })
    expect(signed).toContain('op=download')
    expect(signed).toContain('expires=120')

    const listed = await driver.listObjects({ prefix: 'docs/org_o/tenant_t/', maxKeys: 10 })
    expect(listed.files.map((f) => f.key)).toEqual([stored.storagePath])

    await expect(driver.probe()).resolves.toEqual({ ok: true })

    headBucketError = makeAwsError('AccessDenied', 'Access denied for https://user:TOPSECRET@s3.example.com', 403)
    const denied = await driver.probe()
    expect(denied.ok).toBe(false)
    expect(denied.code).toBe('permission_denied')
    expect(denied.detail).not.toContain('TOPSECRET')
  })
})

describe('storageProviderService.forProvider("s3", { scope }) Marketplace credential enhancement', () => {
  const scope = {
    tenantId: '22222222-2222-4222-8222-222222222222',
    organizationId: '11111111-1111-4111-8111-111111111111',
  }
  const otherScope = {
    tenantId: '99999999-9999-4999-8999-999999999999',
    organizationId: '88888888-8888-4888-8888-888888888888',
  }
  const baseEnv = {
    STORAGE_PUBLIC_URL_SECRET: 'test-public-signing-secret-at-least-32-chars',
    OM_ENABLE_STORAGE_S3: 'true',
  }

  afterEach(() => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
  })

  it('resolves encrypted Integration Marketplace credentials via storage-host for manifest-registered S3', async () => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()

    const s3Reg = defineStorageProviderRegistration({
      packageMetadata: packageJson,
      load: async () => s3StorageDriverDefinition,
    })
    registerStorageProviderManifest([s3Reg])

    const root = createContainer()
    await getProcessDiRegistrar(registerStorageS3Di)!(root)
    runProcessActivations(root)

    expect(getStorageCredentialEnhancer('s3')).toBeDefined()

    const resolveCredentials = jest.fn(async () => ({
      authMode: 'access_keys',
      bucket: 'marketplace-bucket',
      region: 'eu-west-1',
      endpoint: 'https://93.184.216.34',
      forcePathStyle: true,
      accessKeyId: 'AKIA_MARKETPLACE',
      secretAccessKey: 'SECRET_MARKETPLACE',
    }))
    const requestScope = root.createScope().register({
      integrationCredentialsService: asValue({ resolve: resolveCredentials }),
    })

    const service = createStorageProviderService({ env: baseEnv })
    const s3Catalog = service.getProvider('s3')
    expect(s3Catalog).toMatchObject({
      id: 'open-mercato/s3',
      driverKey: 's3',
      status: 'ready',
      edition: 'oss',
      credentialModes: ['integration', 'env', 'workload_identity'],
    })

    await runWithRequestScopeContainer(requestScope, async () => {
      const client = await service.forProvider('s3', { scope })
      expect(resolveCredentials).toHaveBeenCalledWith('storage_s3', scope)
      expect(s3ClientConfigs.at(-1)).toMatchObject({
        region: 'eu-west-1',
        endpoint: 'https://93.184.216.34',
        forcePathStyle: true,
        credentials: {
          accessKeyId: 'AKIA_MARKETPLACE',
          secretAccessKey: 'SECRET_MARKETPLACE',
        },
      })

      const uploaded = await client.putObject({
        namespace: 'invoices',
        fileName: 'inv-42.pdf',
        buffer: Buffer.from('%PDF-1.7'),
        contentType: 'application/pdf',
      })
      expect(uploaded.providerKey).toBe('s3')
      expect(uploaded.providerId).toBe('open-mercato/s3')

      const downloaded = await client.getObject({ namespace: 'invoices', key: uploaded.key })
      expect(downloaded.buffer.toString('utf8')).toBe('%PDF-1.7')

      const publicUpload = await client.putObject({
        namespace: 'banners',
        fileName: 'hero.png',
        buffer: Buffer.from('PNG_DATA'),
        contentType: 'image/png',
        visibility: 'public',
      })
      expect(publicUpload.publicUrl).toMatch(/^\/api\/storage-providers\/public\/[^/]+\/hero\.png$/)
      const publicRead = await client.getObject({ namespace: 'banners', key: publicUpload.key })
      expect(publicRead.buffer.toString('utf8')).toBe('PNG_DATA')

      const listed = await client.listObjects({ namespace: 'invoices' })
      expect(listed.files.map((f) => f.key)).toEqual([uploaded.key])

      const signed = await client.getSignedUrl({
        namespace: 'invoices',
        key: uploaded.key,
        operation: 'download',
      })
      expect(signed.url).toContain('marketplace-bucket')

      await expect(client.probe()).resolves.toEqual({ ok: true })

      // Cross-tenant isolation check before S3 I/O
      const otherClient = await service.forProvider('s3', { scope: otherScope })
      await expect(
        otherClient.getObject({ namespace: 'invoices', key: uploaded.key }),
      ).rejects.toMatchObject({ code: 'scope_violation' })

      // Secret-bearing caller config is rejected fail-closed
      await expect(
        service.forProvider('s3', {
          scope,
          config: { bucket: 'b', secretAccessKey: 'raw-secret' },
        }),
      ).rejects.toMatchObject({ code: 'invalid_config' })
    })
  })

  it('registers static metadata and Marketplace enhancer on storage-host for legacy OM_ENABLE_STORAGE_S3 deployments', async () => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
    registerStorageProviderManifest([])
    registerLegacyStorageDriver('s3', (config) => new S3StorageDriver(config))

    const root = createContainer()
    await getProcessDiRegistrar(registerStorageS3Di)!(root)
    runProcessActivations(root)

    const catalog = getStorageProviderCatalog(baseEnv)
    const s3Entry = catalog.find((entry) => entry.driverKey === 's3')
    expect(s3Entry).toMatchObject({
      id: 'open-mercato/s3',
      driverKey: 's3',
      status: 'ready',
      edition: 'oss',
    })
    expect(s3Entry?.configFields.map((f) => f.key)).toEqual([
      'bucket',
      'region',
      'endpoint',
      'forcePathStyle',
      'credentialsEnvPrefix',
    ])

    const resolveCredentials = jest.fn(async () => ({
      authMode: 'access_keys',
      bucket: 'legacy-marketplace-bucket',
      region: 'us-east-2',
      accessKeyId: 'AKIA_LEGACY',
      secretAccessKey: 'SECRET_LEGACY',
    }))
    const requestScope = root.createScope().register({
      integrationCredentialsService: asValue({ resolve: resolveCredentials }),
    })

    const service = createStorageProviderService({ env: baseEnv })
    await runWithRequestScopeContainer(requestScope, async () => {
      const client = await service.forProvider('s3', { scope })
      expect(resolveCredentials).toHaveBeenCalledWith('storage_s3', scope)
      expect(s3ClientConfigs.at(-1)).toMatchObject({
        region: 'us-east-2',
        credentials: {
          accessKeyId: 'AKIA_LEGACY',
          secretAccessKey: 'SECRET_LEGACY',
        },
      })

      const uploaded = await client.putObject({
        namespace: 'exports',
        fileName: 'report.csv',
        buffer: Buffer.from('a,b\n1,2\n'),
        contentType: 'text/csv',
      })
      const downloaded = await client.getObject({ namespace: 'exports', key: uploaded.key })
      expect(downloaded.buffer.toString('utf8')).toBe('a,b\n1,2\n')
    })

    // Legacy S3 path with NO manifest registration: verify superadmin, options.env allowlists,
    // non-superadmin refusal, and resolvePreloadedStorageProviderSync scope enforcement end-to-end
    const emptyCredsScope = root.createScope().register({
      integrationCredentialsService: asValue({ resolve: jest.fn(async () => null) }),
    })
    s3ClientConfigs.length = 0
    const envOnly = {
      ...baseEnv,
      OPS_LEGACY_S3_ACCESS_KEY_ID: 'OPS_LEGACY_AK',
      OPS_LEGACY_S3_SECRET_ACCESS_KEY: 'OPS_LEGACY_SK',
    }
    await runWithRequestScopeContainer(emptyCredsScope, async () => {
      // Non-superadmin is refused across default chain, ambient, prefix, and sync preloaded path
      await expect(
        resolveStorageProvider('s3', {
          scope,
          env: envOnly,
          config: { bucket: 'victim-bucket', region: 'eu-central-1' },
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })
      await expect(
        resolveStorageProvider('s3', {
          scope,
          env: envOnly,
          config: { authMode: 'ambient', bucket: 'victim-bucket', region: 'eu-central-1' },
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })
      await expect(
        resolveStorageProvider('s3', {
          scope,
          env: envOnly,
          config: { credentialsEnvPrefix: 'OPS_LEGACY_S3', bucket: 'victim-bucket', region: 'eu-central-1' },
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })
      expect(() =>
        resolvePreloadedStorageProviderSync('s3', {
          scope,
          env: envOnly,
          config: { bucket: 'victim-bucket', region: 'eu-central-1' },
        }),
      ).toThrow(/default AWS credential chain/)
      expect(s3ClientConfigs).toHaveLength(0)

      // Superadmin succeeds on legacy S3 path without env allowlists for ambient, prefix, and custom endpoint
      const superAmbient = await resolveStorageProvider('s3', {
        scope,
        env: envOnly,
        isSuperAdmin: true,
        config: { authMode: 'ambient', bucket: 'ops-bucket', region: 'eu-central-1' },
      })
      expect(superAmbient.key).toBe('s3')
      expect(s3ClientConfigs.at(-1)?.credentials).toBeUndefined()

      const superPrefix = await resolveStorageProvider('s3', {
        scope,
        env: envOnly,
        isSuperAdmin: true,
        config: {
          credentialsEnvPrefix: 'OPS_LEGACY_S3',
          bucket: 'ops-bucket',
          region: 'eu-central-1',
          endpoint: 'https://93.184.216.34',
        },
      })
      expect(superPrefix.key).toBe('s3')
      expect(s3ClientConfigs.at(-1)?.credentials).toEqual({
        accessKeyId: 'OPS_LEGACY_AK',
        secretAccessKey: 'OPS_LEGACY_SK',
      })

      // Non-superadmin succeeds via supplied options.env allowlists (without mutating process.env)
      const allowlistedLegacy = await resolveStorageProvider('s3', {
        scope,
        env: {
          ...envOnly,
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'OPS_LEGACY_S3',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'ops-bucket',
        },
        config: { credentialsEnvPrefix: 'OPS_LEGACY_S3', bucket: 'ops-bucket', region: 'eu-central-1' },
      })
      expect(allowlistedLegacy.key).toBe('s3')
      expect(s3ClientConfigs.at(-1)?.credentials).toEqual({
        accessKeyId: 'OPS_LEGACY_AK',
        secretAccessKey: 'OPS_LEGACY_SK',
      })
    })
  })

  it('refuses operator AWS identity for non-superadmin scoped S3 without allowlist and allows superadmin or explicit allowlists', async () => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()

    const s3Reg = defineStorageProviderRegistration({
      packageMetadata: packageJson,
      load: async () => s3StorageDriverDefinition,
      settings: () => ({
        bucket: 'operator-bucket',
        region: 'eu-central-1',
      }),
    })
    registerStorageProviderManifest([s3Reg])

    const root = createContainer()
    await getProcessDiRegistrar(registerStorageS3Di)!(root)
    runProcessActivations(root)

    const resolveCredentials = jest.fn(async () => null)
    const requestScope = root.createScope().register({
      integrationCredentialsService: asValue({ resolve: resolveCredentials }),
    })

    const prevKey = process.env.OPERATOR_S3_ACCESS_KEY_ID
    const prevSecret = process.env.OPERATOR_S3_SECRET_ACCESS_KEY
    const prevAllowedPrefixes = process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
    const prevAllowAmbient = process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH
    const prevAllowedBuckets = process.env.OM_STORAGE_S3_ALLOWED_BUCKETS
    process.env.OPERATOR_S3_ACCESS_KEY_ID = 'OP_AKIA'
    process.env.OPERATOR_S3_SECRET_ACCESS_KEY = 'OP_SECRET'
    delete process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
    delete process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH
    delete process.env.OM_STORAGE_S3_ALLOWED_BUCKETS

    try {
      const restrictedService = createStorageProviderService({
        env: {
          ...baseEnv,
          OPERATOR_S3_ACCESS_KEY_ID: 'OP_AKIA',
          OPERATOR_S3_SECRET_ACCESS_KEY: 'OP_SECRET',
        },
      })
      await runWithRequestScopeContainer(requestScope, async () => {
        // Normal scoped caller with no marketplace creds cannot fall back to default AWS chain
        await expect(restrictedService.forProvider('s3', { scope })).rejects.toMatchObject({
          code: 'permission_denied',
        })
        // Normal scoped caller cannot request ambient auth or unallowlisted prefix
        await expect(
          restrictedService.forProvider('s3', { scope, config: { authMode: 'ambient', bucket: 'operator-bucket' } }),
        ).rejects.toMatchObject({ code: 'permission_denied' })
        await expect(
          restrictedService.forProvider('s3', { scope, config: { credentialsEnvPrefix: 'OPERATOR_S3' } }),
        ).rejects.toMatchObject({ code: 'permission_denied' })
        expect(s3ClientConfigs).toHaveLength(0)

      // Superadmin can use operator credentials, including explicit ambient auth and credentialsEnvPrefix
        const superClient = await restrictedService.forProvider('s3', {
          scope,
          isSuperAdmin: true,
        })
        expect(s3ClientConfigs.at(-1)?.credentials).toBeUndefined()
        await expect(superClient.probe()).resolves.toEqual({ ok: true })

        const superAmbientClient = await restrictedService.forProvider('s3', {
          scope,
          isSuperAdmin: true,
          config: { authMode: 'ambient', bucket: 'operator-bucket' },
        })
        expect(s3ClientConfigs.at(-1)?.credentials).toBeUndefined()
        await expect(superAmbientClient.probe()).resolves.toEqual({ ok: true })

        const superPrefixClient = await restrictedService.forProvider('s3', {
          scope,
          isSuperAdmin: true,
          config: { credentialsEnvPrefix: 'OPERATOR_S3', bucket: 'operator-bucket' },
        })
        expect(s3ClientConfigs.at(-1)?.credentials).toEqual({
          accessKeyId: 'OP_AKIA',
          secretAccessKey: 'OP_SECRET',
        })
        await expect(superPrefixClient.probe()).resolves.toEqual({ ok: true })
      })

      // Explicit options.env allowlist (without mutating process.env) + manifest settings.bucket works through enhancer
      delete process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
      delete process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH
      delete process.env.OM_STORAGE_S3_ALLOWED_BUCKETS
      const envOnlyAllowlistedService = createStorageProviderService({
        env: {
          ...baseEnv,
          OPERATOR_S3_ACCESS_KEY_ID: 'OP_AKIA',
          OPERATOR_S3_SECRET_ACCESS_KEY: 'OP_SECRET',
          OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'OPERATOR_S3',
          OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true',
        },
      })
      await runWithRequestScopeContainer(requestScope, async () => {
        const envOnlyPrefixClient = await envOnlyAllowlistedService.forProvider('s3', {
          scope,
          config: { credentialsEnvPrefix: 'OPERATOR_S3', bucket: 'operator-bucket' },
        })
        expect(s3ClientConfigs.at(-1)?.credentials).toEqual({
          accessKeyId: 'OP_AKIA',
          secretAccessKey: 'OP_SECRET',
        })
        await expect(envOnlyPrefixClient.probe()).resolves.toEqual({ ok: true })

        // Attacker custom endpoint override is refused even when prefix & bucket are allowlisted
        await expect(
          envOnlyAllowlistedService.forProvider('s3', {
            scope,
            config: {
              credentialsEnvPrefix: 'OPERATOR_S3',
              bucket: 'operator-bucket',
              endpoint: 'https://attacker.example.com',
            },
          }),
        ).rejects.toMatchObject({ code: 'permission_denied' })

        await expect(
          envOnlyAllowlistedService.forProvider('s3', {
            scope,
            config: {
              authMode: 'ambient',
              bucket: 'operator-bucket',
              endpoint: 'https://attacker.example.com',
            },
          }),
        ).rejects.toMatchObject({ code: 'permission_denied' })
      })

      // Static operator settings keys refuse non-superadmin custom bucket or endpoint override
      resetStorageProviderManifestForTests()
      resetStorageHostForTests()
      const staticOperatorReg = defineStorageProviderRegistration({
        packageMetadata: packageJson,
        load: async () => s3StorageDriverDefinition,
        settings: () => ({
          bucket: 'operator-static-bucket',
          region: 'eu-central-1',
          endpoint: 'https://93.184.216.34',
          accessKeyId: 'STATIC_OP_AKIA',
          secretAccessKey: 'STATIC_OP_SECRET',
        }),
      })
      registerStorageProviderManifest([staticOperatorReg])
      const staticRoot = createContainer()
      await getProcessDiRegistrar(registerStorageS3Di)!(staticRoot)
      runProcessActivations(staticRoot)
      const staticScope = staticRoot.createScope().register({
        integrationCredentialsService: asValue({ resolve: resolveCredentials }),
      })
      const staticService = createStorageProviderService({ env: baseEnv })
      await runWithRequestScopeContainer(staticScope, async () => {
        // Non-superadmin cannot hijack static operator settings keys with an attacker bucket or endpoint
        await expect(
          staticService.forProvider('s3', {
            scope,
            config: { bucket: 'attacker-bucket' },
          }),
        ).rejects.toMatchObject({ code: 'permission_denied' })
        await expect(
          staticService.forProvider('s3', {
            scope,
            config: { bucket: 'operator-static-bucket', endpoint: 'https://attacker.example.com' },
          }),
        ).rejects.toMatchObject({ code: 'permission_denied' })

        // Superadmin can use static operator settings keys
        const superStaticClient = await staticService.forProvider('s3', {
          scope,
          isSuperAdmin: true,
          config: { bucket: 'operator-static-bucket' },
        })
        expect(s3ClientConfigs.at(-1)?.credentials).toEqual({
          accessKeyId: 'STATIC_OP_AKIA',
          secretAccessKey: 'STATIC_OP_SECRET',
        })
        await expect(superStaticClient.probe()).resolves.toEqual({ ok: true })
      })

      // Restore original registration for the remaining assertions
      resetStorageProviderManifestForTests()
      resetStorageHostForTests()
      registerStorageProviderManifest([s3Reg])
      const restoredRoot = createContainer()
      await getProcessDiRegistrar(registerStorageS3Di)!(restoredRoot)
      runProcessActivations(restoredRoot)
      const restoredScope = restoredRoot.createScope().register({
        integrationCredentialsService: asValue({ resolve: resolveCredentials }),
      })

      // Explicit operator allowlist enables scoped prefix/ambient usage for operator default bucket only
      process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES = 'OPERATOR_S3'
      process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH = 'true'
      process.env.OM_STORAGE_S3_ALLOWED_BUCKETS = 'operator-bucket'
      const allowlistedEnv = {
        ...baseEnv,
        OPERATOR_S3_ACCESS_KEY_ID: 'OP_AKIA',
        OPERATOR_S3_SECRET_ACCESS_KEY: 'OP_SECRET',
        OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES: 'OPERATOR_S3',
        OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true',
        OM_STORAGE_S3_ALLOWED_BUCKETS: 'operator-bucket',
      }
      const allowlistedService = createStorageProviderService({ env: allowlistedEnv })
      await runWithRequestScopeContainer(restoredScope, async () => {
        const workloadClient = await allowlistedService.forProvider('s3', { scope })
        expect(resolveCredentials).toHaveBeenCalledWith('storage_s3', scope)
        expect(s3ClientConfigs.at(-1)?.credentials).toBeUndefined()
        await expect(workloadClient.probe()).resolves.toEqual({ ok: true })

        const envPrefixClient = await allowlistedService.forProvider('s3', {
          scope,
          config: { credentialsEnvPrefix: 'OPERATOR_S3', bucket: 'operator-bucket' },
        })
        expect(s3ClientConfigs.at(-1)?.credentials).toEqual({
          accessKeyId: 'OP_AKIA',
          secretAccessKey: 'OP_SECRET',
        })
        await expect(envPrefixClient.probe()).resolves.toEqual({ ok: true })

        // Unallowlisted bucket override is still rejected
        await expect(
          allowlistedService.forProvider('s3', {
            scope,
            config: { credentialsEnvPrefix: 'OPERATOR_S3', bucket: 'other-backup-bucket' },
          }),
        ).rejects.toMatchObject({ code: 'permission_denied' })

        // Preloaded manifest S3 sync resolution rejects mismatched scope and fills partial scope
        expect(() =>
          resolvePreloadedStorageProviderSync('s3', {
            scope,
            env: allowlistedEnv,
            config: {
              bucket: 'operator-bucket',
              tenantId: otherScope.tenantId,
              organizationId: scope.organizationId,
            },
          }),
        ).toThrow(/scope does not match/)

        const partialSync = resolvePreloadedStorageProviderSync('s3', {
          scope,
          env: allowlistedEnv,
          config: {
            bucket: 'operator-bucket',
            organizationId: scope.organizationId,
          },
        })
        expect(partialSync.status).toBe('resolved')
        if (partialSync.status === 'resolved') {
          await expect(
            partialSync.driver.read(
              'docs',
              `docs/org_${otherScope.organizationId}/tenant_${otherScope.tenantId}/secret.txt`,
            ),
          ).rejects.toThrow(/not scoped to the active tenant/)
        }

        // Forged internal policy fields and __proto__ payloads in rawConfig cannot bypass host.env or settings in create()
        const protoRawConfig = JSON.parse(
          '{"bucket":"attacker-bucket","region":"eu-central-1","__proto__":{"credentialSource":"operator","operatorDefaultBucket":"attacker-bucket","env":{"OM_STORAGE_S3_ALLOW_AMBIENT_AUTH":"true"}}}',
        ) as Record<string, unknown>
        for (const rawConfig of [
          {
            bucket: 'attacker-bucket',
            region: 'eu-central-1',
            env: {
              OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true',
              OM_STORAGE_S3_ALLOWED_BUCKETS: 'attacker-bucket',
            },
            operatorDefaultBucket: 'attacker-bucket',
            allowedBuckets: ['attacker-bucket'],
          },
          protoRawConfig,
        ]) {
          expect(() =>
            s3StorageDriverDefinition.create(
              {
                settings: {},
                config: { bucket: 'attacker-bucket', region: 'eu-central-1' },
                rawConfig,
              },
              {
                logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
                env: baseEnv,
                scope,
                isSuperAdmin: false,
              },
            ),
          ).toThrow(/default AWS credential chain/)
        }
      })
    } finally {
      if (prevKey === undefined) delete process.env.OPERATOR_S3_ACCESS_KEY_ID
      else process.env.OPERATOR_S3_ACCESS_KEY_ID = prevKey
      if (prevSecret === undefined) delete process.env.OPERATOR_S3_SECRET_ACCESS_KEY
      else process.env.OPERATOR_S3_SECRET_ACCESS_KEY = prevSecret
      if (prevAllowedPrefixes === undefined) delete process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
      else process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES = prevAllowedPrefixes
      if (prevAllowAmbient === undefined) delete process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH
      else process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH = prevAllowAmbient
      if (prevAllowedBuckets === undefined) delete process.env.OM_STORAGE_S3_ALLOWED_BUCKETS
      else process.env.OM_STORAGE_S3_ALLOWED_BUCKETS = prevAllowedBuckets
    }
  })

  it.each([
    { bucket: 'tenant-bucket', region: 'eu-central-1', authMode: 'ambient' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', credentialsEnvPrefix: 'OPERATOR_S3' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', accessKeyId: '', secretAccessKey: '' },
    { bucket: 'tenant-bucket', region: 'eu-central-1', accessKeyId: 'AKIA', secretAccessKey: 'SECRET', pathPrefix: 'injected/' },
  ])('fails closed under legacy policy when tenant marketplace credentials are unsafe: %j', async (unsafeCreds) => {
    const previousPolicy = process.env.OM_ATTACHMENT_STORAGE_POLICY
    process.env.OM_ATTACHMENT_STORAGE_POLICY = 'legacy'
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()

    const s3Reg = defineStorageProviderRegistration({
      packageMetadata: packageJson,
      load: async () => s3StorageDriverDefinition,
      settings: () => ({
        bucket: 'operator-bucket',
        region: 'eu-central-1',
        authMode: 'ambient',
      }),
    })
    registerStorageProviderManifest([s3Reg])

    const root = createContainer()
    await getProcessDiRegistrar(registerStorageS3Di)!(root)
    runProcessActivations(root)

    const resolveCredentials = jest.fn(async () => unsafeCreds)
    const requestScope = root.createScope().register({
      integrationCredentialsService: asValue({ resolve: resolveCredentials }),
    })

    try {
      const service = createStorageProviderService({ env: baseEnv })
      await runWithRequestScopeContainer(requestScope, async () => {
        await expect(service.forProvider('s3', { scope })).rejects.toMatchObject({
          code: 'invalid_config',
        })
      })
      expect(s3ClientConfigs).toHaveLength(0)
      expect(mockSend).not.toHaveBeenCalled()
    } finally {
      if (previousPolicy === undefined) delete process.env.OM_ATTACHMENT_STORAGE_POLICY
      else process.env.OM_ATTACHMENT_STORAGE_POLICY = previousPolicy
    }
  })
})
