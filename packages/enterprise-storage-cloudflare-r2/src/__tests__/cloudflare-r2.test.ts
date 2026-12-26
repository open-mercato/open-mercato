import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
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
import cloudflareR2StorageDriver, {
  CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV,
  CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV_ALIAS,
  CLOUDFLARE_R2_DRIVER_KEY,
  CLOUDFLARE_R2_PROVIDER_ID,
  CloudflareR2StorageDriver,
  cloudflareR2ConfigSchema,
  cloudflareR2SettingsSchema,
  normalizeCloudflareR2Binding,
  readCloudflareR2SettingsFromEnv,
  resolveCloudflareR2Credentials,
  resolveCloudflareR2Endpoint,
} from '../index'

const TEST_ACCOUNT_ID = '0123456789abcdef0123456789abcdef'
const TEST_ORG_ID = '11111111-1111-4111-8111-111111111111'
const TEST_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const SILENT_LOGGER = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

interface StoredObject {
  body: Buffer
  contentType: string
  etag: string
  lastModified: Date
}

interface MockR2Server {
  readonly baseUrl: string
  readonly objects: Map<string, StoredObject>
  readonly multipartUploads: Map<
    string,
    { key: string; contentType: string; parts: Map<number, { body: Buffer; etag: string }> }
  >
  readonly abortedUploadIds: string[]
  readonly requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }>
  nextStatusOverride: {
    method?: string
    pathIncludes?: string
    status: number
    body?: string
    location?: string
  } | null
  close(): Promise<void>
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

async function startMockR2Server(bucket: string): Promise<MockR2Server> {
  const objects = new Map<string, StoredObject>()
  const multipartUploads = new Map<
    string,
    { key: string; contentType: string; parts: Map<number, { body: Buffer; etag: string }> }
  >()
  const abortedUploadIds: string[] = []
  const requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = []
  let uploadSeq = 0
  const state: { nextStatusOverride: MockR2Server['nextStatusOverride'] } = {
    nextStatusOverride: null,
  }

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET'
    const rawUrl = req.url ?? '/'
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1')
    requests.push({ method, url: rawUrl, headers: req.headers })

    const body = await readRequestBody(req)

    if (
      state.nextStatusOverride &&
      (!state.nextStatusOverride.method || state.nextStatusOverride.method === method) &&
      (!state.nextStatusOverride.pathIncludes ||
        rawUrl.includes(state.nextStatusOverride.pathIncludes))
    ) {
      const override = state.nextStatusOverride
      state.nextStatusOverride = null
      const headers: Record<string, string> = {}
      if (override.location) headers.location = override.location
      res.writeHead(override.status, headers)
      res.end(override.body ?? '')
      return
    }

    const hasSigV4Header =
      typeof req.headers.authorization === 'string' &&
      req.headers.authorization.startsWith('AWS4-HMAC-SHA256 ')
    const hasPresignQuery = parsedUrl.searchParams.has('X-Amz-Signature')
    if (!hasSigV4Header && !hasPresignQuery) {
      res.writeHead(401, { 'content-type': 'application/xml' })
      res.end('<Error><Code>InvalidAccessKeyId</Code><Message>Missing SigV4 auth</Message></Error>')
      return
    }

    const bucketPrefix = `/${encodeURIComponent(bucket)}`
    if (!parsedUrl.pathname.startsWith(bucketPrefix)) {
      res.writeHead(404, { 'content-type': 'application/xml' })
      res.end('<Error><Code>NoSuchBucket</Code></Error>')
      return
    }

    const rawKey = parsedUrl.pathname.slice(bucketPrefix.length).replace(/^\/+/, '')
    const key = rawKey
      .split('/')
      .filter(Boolean)
      .map((seg) => decodeURIComponent(seg))
      .join('/')

    // HeadBucket
    if (method === 'HEAD' && !key) {
      res.writeHead(200)
      res.end()
      return
    }

    // ListMultipartUploads
    if (method === 'GET' && !key && parsedUrl.searchParams.has('uploads')) {
      const filterPrefix = parsedUrl.searchParams.get('prefix') ?? ''
      const keyMarker = parsedUrl.searchParams.get('key-marker') ?? ''
      const uploadIdMarker = parsedUrl.searchParams.get('upload-id-marker') ?? ''
      const allMatching = Array.from(multipartUploads.entries())
        .filter(([, u]) => u.key.startsWith(filterPrefix))
        .sort(([idA, a], [idB, b]) =>
          a.key !== b.key ? a.key.localeCompare(b.key) : idA.localeCompare(idB),
        )
        .filter(([id, u]) => {
          if (!keyMarker) return true
          if (u.key > keyMarker) return true
          return u.key === keyMarker && id > uploadIdMarker
        })
      const pageItems = allMatching.slice(0, 1)
      const truncated = allMatching.length > 1
      const last = pageItems.at(-1)
      const xml =
        '<ListMultipartUploadsResult>' +
        `<IsTruncated>${truncated ? 'true' : 'false'}</IsTruncated>` +
        (truncated && last
          ? `<NextKeyMarker>${escapeXml(last[1].key)}</NextKeyMarker><NextUploadIdMarker>${escapeXml(last[0])}</NextUploadIdMarker>`
          : '') +
        pageItems
          .map(
            ([id, u]) =>
              `<Upload><Key>${escapeXml(u.key)}</Key><UploadId>${escapeXml(id)}</UploadId></Upload>`,
          )
          .join('') +
        '</ListMultipartUploadsResult>'
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(xml)
      return
    }

    // ListObjectsV2
    if (method === 'GET' && !key && parsedUrl.searchParams.get('list-type') === '2') {
      const filterPrefix = parsedUrl.searchParams.get('prefix') ?? ''
      const maxKeys = Number.parseInt(parsedUrl.searchParams.get('max-keys') ?? '1000', 10)
      const continuationToken = parsedUrl.searchParams.get('continuation-token') ?? ''
      const startIndex = continuationToken ? Number.parseInt(continuationToken, 10) : 0

      const matched = Array.from(objects.entries())
        .filter(([k]) => k.startsWith(filterPrefix))
        .sort(([a], [b]) => a.localeCompare(b))
      const slice = matched.slice(startIndex, startIndex + maxKeys)
      const truncated = startIndex + maxKeys < matched.length
      const xml =
        '<ListBucketResult>' +
        `<IsTruncated>${truncated ? 'true' : 'false'}</IsTruncated>` +
        (truncated ? `<NextContinuationToken>${startIndex + maxKeys}</NextContinuationToken>` : '') +
        slice
          .map(
            ([k, rec]) =>
              `<Contents><Key>${escapeXml(k)}</Key><Size>${rec.body.byteLength}</Size><LastModified>${rec.lastModified.toISOString()}</LastModified></Contents>`,
          )
          .join('') +
        '</ListBucketResult>'
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(xml)
      return
    }

    // CreateMultipartUpload
    if (method === 'POST' && key && parsedUrl.searchParams.has('uploads')) {
      uploadSeq += 1
      const uploadId = `r2-upload-${uploadSeq}`
      multipartUploads.set(uploadId, {
        key,
        contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
        parts: new Map(),
      })
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(
        `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
      )
      return
    }

    // UploadPart
    if (method === 'PUT' && key && parsedUrl.searchParams.has('uploadId')) {
      const uploadId = parsedUrl.searchParams.get('uploadId')!
      const partNumber = Number.parseInt(parsedUrl.searchParams.get('partNumber') ?? '0', 10)
      const upload = multipartUploads.get(uploadId)
      if (!upload || upload.key !== key) {
        res.writeHead(404, { 'content-type': 'application/xml' })
        res.end('<Error><Code>NoSuchUpload</Code></Error>')
        return
      }
      const etag = `"${createHash('md5').update(body).digest('hex')}"`
      upload.parts.set(partNumber, { body, etag })
      res.writeHead(200, { etag })
      res.end()
      return
    }

    // CompleteMultipartUpload
    if (method === 'POST' && key && parsedUrl.searchParams.has('uploadId')) {
      const uploadId = parsedUrl.searchParams.get('uploadId')!
      const upload = multipartUploads.get(uploadId)
      if (!upload || upload.key !== key) {
        res.writeHead(404, { 'content-type': 'application/xml' })
        res.end('<Error><Code>NoSuchUpload</Code></Error>')
        return
      }
      if (req.headers['if-none-match'] === '*' && objects.has(key)) {
        res.writeHead(412, { 'content-type': 'application/xml' })
        res.end(
          '<Error><Code>PreconditionFailed</Code><Message>Object already exists</Message></Error>',
        )
        return
      }
      const orderedParts = Array.from(upload.parts.entries())
        .sort(([a], [b]) => a - b)
        .map(([, p]) => p.body)
      const combined = Buffer.concat(orderedParts)
      const etag = `"${createHash('md5').update(combined).digest('hex')}-${orderedParts.length}"`
      objects.set(key, {
        body: combined,
        contentType: upload.contentType,
        etag,
        lastModified: new Date(),
      })
      multipartUploads.delete(uploadId)
      res.writeHead(200, { 'content-type': 'application/xml', etag })
      res.end(
        `<CompleteMultipartUploadResult><ETag>${escapeXml(etag)}</ETag></CompleteMultipartUploadResult>`,
      )
      return
    }

    // AbortMultipartUpload
    if (method === 'DELETE' && key && parsedUrl.searchParams.has('uploadId')) {
      const uploadId = parsedUrl.searchParams.get('uploadId')!
      multipartUploads.delete(uploadId)
      abortedUploadIds.push(uploadId)
      res.writeHead(204)
      res.end()
      return
    }

    // PutObject
    if (method === 'PUT' && key) {
      if (req.headers['if-none-match'] === '*' && objects.has(key)) {
        res.writeHead(412, { 'content-type': 'application/xml' })
        res.end(
          '<Error><Code>PreconditionFailed</Code><Message>Object already exists</Message></Error>',
        )
        return
      }
      const etag = `"${createHash('md5').update(body).digest('hex')}"`
      objects.set(key, {
        body,
        contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
        etag,
        lastModified: new Date(),
      })
      res.writeHead(200, { etag })
      res.end()
      return
    }

    // GetObject
    if (method === 'GET' && key) {
      const rec = objects.get(key)
      if (!rec) {
        res.writeHead(404, { 'content-type': 'application/xml' })
        res.end('<Error><Code>NoSuchKey</Code><Message>Object not found</Message></Error>')
        return
      }
      res.writeHead(200, {
        'content-type': rec.contentType,
        etag: rec.etag,
        'content-length': String(rec.body.byteLength),
      })
      res.end(rec.body)
      return
    }

    // DeleteObject
    if (method === 'DELETE' && key) {
      objects.delete(key)
      res.writeHead(204)
      res.end()
      return
    }

    res.writeHead(400)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    objects,
    multipartUploads,
    abortedUploadIds,
    requests,
    get nextStatusOverride() {
      return state.nextStatusOverride
    },
    set nextStatusOverride(val) {
      state.nextStatusOverride = val
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

describe('@open-mercato/enterprise-storage-cloudflare-r2', () => {
  afterEach(() => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
  })

  describe('Enterprise packaging & static metadata contract', () => {
    it('declares commercial Enterprise packaging and valid openMercato.storageDriver metadata with zero AWS SDK deps', () => {
      expect(packageJson.name).toBe('@open-mercato/enterprise-storage-cloudflare-r2')
      expect(packageJson.private).toBe(true)
      expect(packageJson.license).toBe('SEE LICENSE IN LICENSE.md')
      expect(packageJson.publishConfig).toEqual({ access: 'restricted' })
      expect(packageJson.repository.directory).toBe('packages/enterprise-storage-cloudflare-r2')
      expect(packageJson.exports['.']).toEqual({
        types: './src/index.ts',
        default: './dist/index.js',
      })
      expect(packageJson.exports['./package.json']).toBe('./package.json')

      const allDeps = {
        ...packageJson.dependencies,
        ...packageJson.devDependencies,
      }
      expect(Object.keys(allDeps).some((dep) => dep.startsWith('@aws-sdk/'))).toBe(false)

      const validated = validateStorageDriverPackageMetadata(packageJson)
      expect(validated.driver.contractVersion).toBe(1)
      expect(validated.driver.id).toBe(CLOUDFLARE_R2_PROVIDER_ID)
      expect(validated.driver.driverKey).toBe(CLOUDFLARE_R2_DRIVER_KEY)
      expect(validated.driver.mode).toBe('remote')
      expect(validated.driver.edition).toBe('enterprise')
      expect(validated.driver.credentialModes).toEqual(['env'])
      expect(validated.driver.capabilities).toEqual({
        streamingUpload: true,
        streamingDownload: true,
        conditionalCreateOnly: true,
        signedUrls: true,
        listObjects: true,
        pendingUploadCleanup: true,
      })

      const fieldKeys = validated.driver.configFields.map((f) => f.key)
      expect(fieldKeys).toEqual(['bucket', 'jurisdiction', 'pathPrefix', 'credentialsEnvPrefix'])
      const bucketField = validated.driver.configFields.find((f) => f.key === 'bucket')
      expect(bucketField?.superAdminOrAllowlistedOnly).toBe(true)
      const credsPrefixField = validated.driver.configFields.find(
        (f) => f.key === 'credentialsEnvPrefix',
      )
      expect(credsPrefixField?.superAdminOrAllowlistedOnly).toBe(true)

      const requiredEnvVars = validated.driver.requiredEnv.map((e) => e.envVar)
      expect(requiredEnvVars).toEqual([
        'OM_STORAGE_R2_ACCOUNT_ID',
        'OM_STORAGE_R2_ACCESS_KEY_ID',
        'OM_STORAGE_R2_SECRET_ACCESS_KEY',
      ])
    })
  })

  describe('Jurisdiction endpoints, env parsing & binding normalization', () => {
    it('resolves default, eu, and fedramp R2 endpoints and custom endpoint override', () => {
      const upperAcct = TEST_ACCOUNT_ID.toUpperCase()
      expect(resolveCloudflareR2Endpoint({ accountId: upperAcct })).toBe(
        `https://${TEST_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      )
      expect(
        resolveCloudflareR2Endpoint({ accountId: upperAcct, jurisdiction: 'default' }),
      ).toBe(`https://${TEST_ACCOUNT_ID}.r2.cloudflarestorage.com`)
      expect(resolveCloudflareR2Endpoint({ accountId: upperAcct, jurisdiction: 'eu' })).toBe(
        `https://${TEST_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`,
      )
      expect(
        resolveCloudflareR2Endpoint({ accountId: upperAcct, jurisdiction: 'fedramp' }),
      ).toBe(`https://${TEST_ACCOUNT_ID}.fedramp.r2.cloudflarestorage.com`)
      expect(
        resolveCloudflareR2Endpoint({
          accountId: upperAcct,
          jurisdiction: 'eu',
          endpoint: 'https://r2-proxy.example.com///',
        }),
      ).toBe('https://r2-proxy.example.com')

      expect(() => resolveCloudflareR2Endpoint({ accountId: 'not-32-hex' })).toThrow(
        /32-hex/i,
      )
    })

    it('parses OM_STORAGE_R2_* env settings and normalizes bindings deterministically', () => {
      const raw = readCloudflareR2SettingsFromEnv({
        OM_STORAGE_R2_ACCOUNT_ID: TEST_ACCOUNT_ID.toUpperCase(),
        OM_STORAGE_R2_BUCKET: 'prod-r2',
        OM_STORAGE_R2_ACCESS_KEY_ID: 'R2_AK',
        OM_STORAGE_R2_SECRET_ACCESS_KEY: 'R2_SK',
        OM_STORAGE_R2_JURISDICTION: 'EU',
        OM_STORAGE_R2_PATH_PREFIX: '/exports/',
        OM_STORAGE_R2_ALLOWED_CREDENTIAL_PREFIXES: 'TENANT_A, TENANT_B',
        OM_STORAGE_R2_TIMEOUT_MS: '45000',
      })
      const parsed = cloudflareR2SettingsSchema.safeParse(raw)
      expect(parsed.success).toBe(true)
      if (!parsed.success) return

      expect(parsed.data.jurisdiction).toBe('eu')
      expect(parsed.data.allowedCredentialPrefixes).toEqual(['TENANT_A', 'TENANT_B'])
      expect(parsed.data.timeoutMs).toBe(45000)

      const b1 = normalizeCloudflareR2Binding({
        settings: parsed.data,
        config: { pathPrefix: '/exports/' },
      })
      const b2 = normalizeCloudflareR2Binding({
        settings: parsed.data,
        config: { pathPrefix: 'exports', jurisdiction: 'eu', bucket: 'prod-r2' },
      })
      expect(b1).toEqual(b2)
      expect(b1.endpoint).toBe(`https://${TEST_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`)

      const bDifferentJurisdiction = normalizeCloudflareR2Binding({
        settings: parsed.data,
        config: { jurisdiction: 'fedramp' },
      })
      expect(bDifferentJurisdiction).not.toEqual(b1)
      expect(bDifferentJurisdiction.endpoint).toBe(
        `https://${TEST_ACCOUNT_ID}.fedramp.r2.cloudflarestorage.com`,
      )

      const bDifferentCreds = normalizeCloudflareR2Binding({
        settings: parsed.data,
        config: { credentialsEnvPrefix: 'TENANT_A' },
      })
      expect(bDifferentCreds).not.toEqual(b1)
    })
  })

  describe('Fail-closed config, SSRF & Enterprise edition gates', () => {
    it('rejects secret keys, endpoint, publicBaseUrl, and pathPrefix traversal in config', () => {
      const forbiddenConfigs: Array<Record<string, unknown>> = [
        { secretAccessKey: 'SENTINEL_SECRET' },
        { accessKeyId: 'AKIA123' },
        { sessionToken: 'TOK123' },
        { password: 'pw' },
        { endpoint: 'https://evil.example.com' },
        { publicBaseUrl: 'https://cdn.evil.example.com' },
        { pathPrefix: '../escape' },
        { jurisdiction: 'mars' },
        { unknownKey: 'nope' },
      ]

      for (const badConfig of forbiddenConfigs) {
        expect(cloudflareR2ConfigSchema.safeParse(badConfig).success).toBe(false)
        expect(
          cloudflareR2StorageDriver.validateConfig({
            config: badConfig,
            settings: {
              accountId: TEST_ACCOUNT_ID,
              bucket: 'r2-bucket',
              accessKeyId: 'ak',
              secretAccessKey: 'sk',
            },
            stage: 'configured',
          }),
        ).toBe(false)
      }

      const env = { [ENTERPRISE_MODULES_ENV]: 'true' }
      for (const badConfig of [
        { secretAccessKey: 'SENTINEL' },
        { endpoint: 'https://evil.example.com' },
        { publicBaseUrl: 'https://cdn.example.com' },
      ]) {
        let caught: unknown
        try {
          new CloudflareR2StorageDriver({
            settings: {
              accountId: TEST_ACCOUNT_ID,
              bucket: 'r2-bucket',
              accessKeyId: 'ak',
              secretAccessKey: 'sk',
            },
            config: badConfig,
            env,
          })
        } catch (err) {
          caught = err
        }
        expect(isStorageDriverError(caught)).toBe(true)
        if (isStorageDriverError(caught)) {
          expect(caught.code).toBe('invalid_config')
        }
      }
    })

    it('fails closed with edition_unavailable when OM_ENABLE_ENTERPRISE_MODULES is not true', async () => {
      const registration = defineStorageProviderRegistration({
        packageMetadata: packageJson,
        load: async () => cloudflareR2StorageDriver,
        settings: readCloudflareR2SettingsFromEnv,
      })
      registerStorageProviderManifest([registration])

      const disabledEnv = {
        [ENTERPRISE_MODULES_ENV]: 'false',
        OM_STORAGE_R2_ACCOUNT_ID: TEST_ACCOUNT_ID,
        OM_STORAGE_R2_BUCKET: 'r2-bucket',
        OM_STORAGE_R2_ACCESS_KEY_ID: 'ak',
        OM_STORAGE_R2_SECRET_ACCESS_KEY: 'sk',
      }

      const catalog = getStorageProviderCatalog(disabledEnv)
      const r2Entry = catalog.find((entry) => entry.driverKey === CLOUDFLARE_R2_DRIVER_KEY)
      expect(r2Entry?.status).toBe('enterprise_required')
      expect(r2Entry?.configFields).toEqual([])

      await expect(
        resolveStorageProvider(CLOUDFLARE_R2_DRIVER_KEY, { env: disabledEnv }),
      ).rejects.toMatchObject({ code: 'edition_unavailable' })

      // Direct create() also enforces edition_unavailable defense-in-depth
      expect(() =>
        cloudflareR2StorageDriver.create(
          {
            settings: {
              accountId: TEST_ACCOUNT_ID,
              bucket: 'r2-bucket',
              accessKeyId: 'ak',
              secretAccessKey: 'sk',
            },
            config: {},
            rawConfig: {},
          },
          { logger: SILENT_LOGGER, env: disabledEnv },
        ),
      ).toThrow(/OM_ENABLE_ENTERPRISE_MODULES=true/)
    })

    it('blocks SSRF internal/metadata endpoints and DNS rebinding with unsafe_endpoint', async () => {
      const registration = defineStorageProviderRegistration({
        packageMetadata: packageJson,
        load: async () => cloudflareR2StorageDriver,
        settings: readCloudflareR2SettingsFromEnv,
      })
      registerStorageProviderManifest([registration])

      for (const unsafeEndpoint of [
        'http://127.0.0.1:9000',
        'http://169.254.169.254/latest/meta-data/',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://10.0.0.10:9000',
        'http://metadata.google.internal',
      ]) {
        const env = {
          [ENTERPRISE_MODULES_ENV]: 'true',
          OM_STORAGE_R2_BUCKET: 'r2-bucket',
          OM_STORAGE_R2_ACCESS_KEY_ID: 'ak',
          OM_STORAGE_R2_SECRET_ACCESS_KEY: 'sk',
          OM_STORAGE_R2_ENDPOINT: unsafeEndpoint,
        }
        await expect(
          resolveStorageProvider(CLOUDFLARE_R2_DRIVER_KEY, { env }),
        ).rejects.toMatchObject({ code: 'unsafe_endpoint' })
      }

      // DNS resolution to private IP blocked at request time
      const dnsDriver = new CloudflareR2StorageDriver({
        settings: {
          accountId: TEST_ACCOUNT_ID,
          bucket: 'r2-bucket',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
        },
        env: { [ENTERPRISE_MODULES_ENV]: 'true' },
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        lookupHost: async () => [{ address: '169.254.169.254', family: 4 }],
      })

      await expect(
        dnsDriver.store({
          partitionCode: 'docs',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'blocked.txt',
          buffer: Buffer.from('blocked'),
        }),
      ).rejects.toMatchObject({ code: 'unsafe_endpoint' })
    })
  })

  describe('HTTP mock R2 integration: SigV4 region:auto, multipart abort, credentialsEnvPrefix, secret scrub & StorageProviderService', () => {
    const bucket = 'om-r2-test-bucket'
    let mockServer: MockR2Server

    beforeEach(async () => {
      mockServer = await startMockR2Server(bucket)
    })

    afterEach(async () => {
      await mockServer.close()
    })

    function registerR2Manifest() {
      const registration = defineStorageProviderRegistration({
        packageMetadata: packageJson,
        load: async () => cloudflareR2StorageDriver,
        settings: readCloudflareR2SettingsFromEnv,
      })
      registerStorageProviderManifest([registration])
    }

    function createBaseEnv(extra: Record<string, string | undefined> = {}) {
      return {
        [ENTERPRISE_MODULES_ENV]: 'true',
        [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true',
        OM_STORAGE_R2_ACCOUNT_ID: TEST_ACCOUNT_ID,
        OM_STORAGE_R2_BUCKET: bucket,
        OM_STORAGE_R2_ACCESS_KEY_ID: 'R2_DEFAULT_AK',
        OM_STORAGE_R2_SECRET_ACCESS_KEY: 'R2_DEFAULT_SK_SENTINEL',
        OM_STORAGE_R2_ENDPOINT: mockServer.baseUrl,
        STORAGE_PUBLIC_URL_SECRET: 'test-public-url-hmac-secret-1234567890',
        ...extra,
      }
    }

    it('signs requests with region:auto and If-None-Match:*, scrubs secrets, and blocks redirects', async () => {
      const driver = new CloudflareR2StorageDriver({
        settings: {
          accountId: TEST_ACCOUNT_ID,
          bucket,
          accessKeyId: 'R2_AK_AUTO',
          secretAccessKey: 'R2_SK_AUTO_SECRET',
          endpoint: mockServer.baseUrl,
          allowInternalEndpoints: true,
        },
        env: createBaseEnv(),
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
      })

      const stored = await driver.store({
        partitionCode: 'invoices',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'invoice-1.pdf',
        buffer: Buffer.from('pdf-content'),
        contentType: 'application/pdf',
      })
      expect(stored.driverMeta).toMatchObject({ bucket, jurisdiction: 'default' })

      const putReq = mockServer.requests[0]
      expect(putReq.headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=R2_AK_AUTO\/\d{8}\/auto\/s3\/aws4_request, /,
      )
      expect(putReq.headers['if-none-match']).toBe('*')

      // Redirects blocked fail-closed
      mockServer.nextStatusOverride = {
        method: 'GET',
        status: 302,
        location: 'http://169.254.169.254/latest/meta-data/',
      }
      await expect(driver.read('invoices', stored.storagePath)).rejects.toMatchObject({
        code: 'unsafe_endpoint',
      })

      // Secret scrubbing on upstream error body
      mockServer.nextStatusOverride = {
        method: 'GET',
        status: 500,
        body: '<Error><Code>InternalError</Code><Message>Failed https://u:SENTINEL_PW@r2.example?X-Amz-Signature=SENTINEL_SIG AccountKey=SENTINEL_ACCT;</Message></Error>',
      }
      let caught: unknown
      try {
        await driver.read('invoices', stored.storagePath)
      } catch (err) {
        caught = err
      }
      expect(isStorageDriverError(caught)).toBe(true)
      if (isStorageDriverError(caught)) {
        expect(caught.code).toBe('download_failed')
        expect(caught.message).not.toContain('SENTINEL_PW')
        expect(caught.message).not.toContain('SENTINEL_SIG')
        expect(caught.message).not.toContain('SENTINEL_ACCT')
      }
    })

    it('streams multipart uploads with abort-on-error and cleans pending uploads via deletePendingUpload', async () => {
      const driver = new CloudflareR2StorageDriver({
        settings: {
          accountId: TEST_ACCOUNT_ID,
          bucket,
          accessKeyId: 'R2_MULTI_AK',
          secretAccessKey: 'R2_MULTI_SK',
          endpoint: mockServer.baseUrl,
          partSizeBytes: 64,
          allowInternalEndpoints: true,
        },
        env: createBaseEnv(),
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
      })

      const payload = Buffer.alloc(160, 0x52) // 3 parts: 64 + 64 + 32
      const stored = await driver.storeStream({
        partitionCode: 'exports',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'big-export.bin',
        stream: Readable.from([
          payload.subarray(0, 40),
          payload.subarray(40, 120),
          payload.subarray(120),
        ]),
        contentType: 'application/octet-stream',
      })
      expect(stored.driverMeta).toMatchObject({ multipart: true, bytes: 160 })
      expect(mockServer.multipartUploads.size).toBe(0)

      const readStream = await driver.readStream('exports', stored.storagePath)
      expect((await readStreamToBuffer(readStream)).equals(payload)).toBe(true)

      // Mid-stream UploadPart failure must trigger AbortMultipartUpload
      mockServer.nextStatusOverride = {
        method: 'PUT',
        pathIncludes: 'partNumber=2',
        status: 500,
        body: '<Error><Code>InternalError</Code><Message>SecretAccessKey=LEAKED_PART_SECRET</Message></Error>',
      }
      let partErr: unknown
      try {
        await driver.storeStream({
          partitionCode: 'exports',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'abort-on-error.bin',
          stream: Readable.from([Buffer.alloc(140, 0x41)]),
        })
      } catch (err) {
        partErr = err
      }
      expect(isStorageDriverError(partErr)).toBe(true)
      if (isStorageDriverError(partErr)) {
        expect(partErr.code).toBe('upload_failed')
        expect(partErr.message).not.toContain('LEAKED_PART_SECRET')
      }
      expect(mockServer.abortedUploadIds.length).toBeGreaterThanOrEqual(1)
      expect(mockServer.multipartUploads.size).toBe(0)

      // deletePendingUpload aborts paginated uploads for target key without touching sibling
      const pendingKey = driver.prepareStoragePath({
        partitionCode: 'exports',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'pending.bin',
      })
      const siblingKey = `${pendingKey}.sibling`
      mockServer.multipartUploads.set('pend-1', {
        key: pendingKey,
        contentType: 'application/octet-stream',
        parts: new Map(),
      })
      mockServer.multipartUploads.set('pend-2', {
        key: pendingKey,
        contentType: 'application/octet-stream',
        parts: new Map(),
      })
      mockServer.multipartUploads.set('pend-sibling', {
        key: siblingKey,
        contentType: 'application/octet-stream',
        parts: new Map(),
      })
      await driver.deletePendingUpload('exports', pendingKey)
      expect(mockServer.abortedUploadIds).toEqual(expect.arrayContaining(['pend-1', 'pend-2']))
      expect(mockServer.multipartUploads.has('pend-sibling')).toBe(true)
    })

    it('enforces superadmin / allowlisted credentialsEnvPrefix policy and resolves prefixed credentials', async () => {
      registerR2Manifest()

      // Non-superadmin without allowlist -> permission_denied
      const noAllowEnv = createBaseEnv({
        TENANT_A_ACCESS_KEY_ID: 'TENANT_A_AK',
        TENANT_A_SECRET_ACCESS_KEY: 'TENANT_A_SK',
      })
      await expect(
        resolveStorageProvider(CLOUDFLARE_R2_DRIVER_KEY, {
          env: noAllowEnv,
          config: { credentialsEnvPrefix: 'TENANT_A' },
          isSuperAdmin: false,
          scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      // Direct driver constructor with isSuperAdmin: false OR omitted (undefined) fails closed
      for (const superAdminFlag of [false, undefined] as const) {
        expect(
          () =>
            new CloudflareR2StorageDriver({
              settings: {
                accountId: TEST_ACCOUNT_ID,
                bucket,
                endpoint: mockServer.baseUrl,
                allowInternalEndpoints: true,
              },
              config: { credentialsEnvPrefix: 'TENANT_A' },
              env: noAllowEnv,
              ...(superAdminFlag !== undefined ? { isSuperAdmin: superAdminFlag } : {}),
            }),
        ).toThrow(/not allowlisted/i)
      }

      // Direct resolveCloudflareR2Credentials with isSuperAdmin undefined also fails closed
      expect(() =>
        resolveCloudflareR2Credentials({
          settings: { accountId: TEST_ACCOUNT_ID, bucket },
          credentialsEnvPrefix: 'TENANT_A',
          env: noAllowEnv,
        }),
      ).toThrow(/not allowlisted/i)

      // Direct driver create() without host privilege also fails closed
      expect(() =>
        cloudflareR2StorageDriver.create(
          {
            settings: {
              accountId: TEST_ACCOUNT_ID,
              bucket,
              endpoint: mockServer.baseUrl,
              allowInternalEndpoints: true,
            },
            config: { credentialsEnvPrefix: 'TENANT_A' },
            rawConfig: { credentialsEnvPrefix: 'TENANT_A' },
          },
          { logger: SILENT_LOGGER, env: noAllowEnv },
        ),
      ).toThrow(/not allowlisted/i)

      // Allowlisted prefix succeeds via OM_STORAGE_R2_ALLOWED_CREDENTIAL_PREFIXES
      const allowEnv = createBaseEnv({
        [CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV]: 'TENANT_A',
        TENANT_A_ACCESS_KEY_ID: 'TENANT_A_AK',
        TENANT_A_SECRET_ACCESS_KEY: 'TENANT_A_SK',
      })
      const allowDriver = await resolveStorageProvider(CLOUDFLARE_R2_DRIVER_KEY, {
        env: allowEnv,
        config: { credentialsEnvPrefix: 'TENANT_A' },
        isSuperAdmin: false,
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
      })
      await allowDriver.store({
        partitionCode: 'docs',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'allowlisted.txt',
        buffer: Buffer.from('ok'),
      })
      expect(mockServer.requests.at(-1)?.headers.authorization).toContain(
        'Credential=TENANT_A_AK/',
      )

      // Allowlisted prefix ALSO succeeds via OM_STORAGE_CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES
      const aliasAllowEnv = createBaseEnv({
        [CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV_ALIAS]: 'TENANT_ALIAS',
        TENANT_ALIAS_ACCESS_KEY_ID: 'TENANT_ALIAS_AK',
        TENANT_ALIAS_SECRET_ACCESS_KEY: 'TENANT_ALIAS_SK',
      })
      const aliasSettings = cloudflareR2SettingsSchema.parse(
        readCloudflareR2SettingsFromEnv(aliasAllowEnv),
      )
      expect(aliasSettings.allowedCredentialPrefixes).toEqual(['TENANT_ALIAS'])
      const aliasDriver = await resolveStorageProvider(CLOUDFLARE_R2_DRIVER_KEY, {
        env: aliasAllowEnv,
        config: { credentialsEnvPrefix: 'TENANT_ALIAS' },
        isSuperAdmin: false,
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
      })
      await aliasDriver.store({
        partitionCode: 'docs',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'alias-allowlisted.txt',
        buffer: Buffer.from('ok-alias'),
      })
      expect(mockServer.requests.at(-1)?.headers.authorization).toContain(
        'Credential=TENANT_ALIAS_AK/',
      )

      // Superadmin succeeds without allowlist and signs with ADMIN_R2_AK
      const adminEnv = createBaseEnv({
        OM_STORAGE_R2_ACCESS_KEY_ID: undefined,
        OM_STORAGE_R2_SECRET_ACCESS_KEY: undefined,
        ADMIN_R2_ACCESS_KEY_ID: 'ADMIN_R2_AK',
        ADMIN_R2_SECRET_ACCESS_KEY: 'ADMIN_R2_SK',
      })
      const superDriver = await cloudflareR2StorageDriver.create(
        {
          settings: cloudflareR2SettingsSchema.parse(readCloudflareR2SettingsFromEnv(adminEnv)),
          config: { credentialsEnvPrefix: 'ADMIN_R2' },
          rawConfig: { credentialsEnvPrefix: 'ADMIN_R2' },
        },
        {
          logger: SILENT_LOGGER,
          env: adminEnv,
          scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
          isSuperAdmin: true,
        } as Parameters<typeof cloudflareR2StorageDriver.create>[1],
      )
      await superDriver.store({
        partitionCode: 'docs',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'superadmin.txt',
        buffer: Buffer.from('super'),
      })
      expect(mockServer.requests.at(-1)?.headers.authorization).toContain(
        'Credential=ADMIN_R2_AK/',
      )

      // Missing prefixed env vars fails closed with invalid_config
      await expect(
        resolveStorageProvider(CLOUDFLARE_R2_DRIVER_KEY, {
          env: createBaseEnv({
            [CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES_ENV]: 'MISSING_PREF',
          }),
          config: { credentialsEnvPrefix: 'MISSING_PREF' },
          isSuperAdmin: false,
          scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        }),
      ).rejects.toMatchObject({
        code: 'invalid_config',
        missing: ['MISSING_PREF_ACCESS_KEY_ID', 'MISSING_PREF_SECRET_ACCESS_KEY'],
      })
    })

    it('restricts tenant-chosen bucket overrides when using operator credentials', async () => {
      registerR2Manifest()
      const baseEnv = createBaseEnv()

      // Non-superadmin cannot pick an arbitrary bucket via storage-host or direct constructor
      await expect(
        resolveStorageProvider(CLOUDFLARE_R2_DRIVER_KEY, {
          env: baseEnv,
          config: { bucket: 'operator-backup-bucket' },
          isSuperAdmin: false,
          scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
        }),
      ).rejects.toMatchObject({ code: 'permission_denied' })

      for (const superAdminFlag of [false, undefined] as const) {
        expect(
          () =>
            new CloudflareR2StorageDriver({
              settings: {
                accountId: TEST_ACCOUNT_ID,
                bucket,
                accessKeyId: 'R2_DEFAULT_AK',
                secretAccessKey: 'R2_DEFAULT_SK',
                endpoint: mockServer.baseUrl,
                allowInternalEndpoints: true,
              },
              config: { bucket: 'operator-backup-bucket' },
              env: baseEnv,
              ...(superAdminFlag !== undefined ? { isSuperAdmin: superAdminFlag } : {}),
            }),
        ).toThrow(expect.objectContaining({ code: 'permission_denied' }))
      }

      // Definition create() does not elevate trustedPartitionConfig to isSuperAdmin
      expect(() =>
        cloudflareR2StorageDriver.create(
          {
            settings: {
              accountId: TEST_ACCOUNT_ID,
              bucket,
              accessKeyId: 'R2_DEFAULT_AK',
              secretAccessKey: 'R2_DEFAULT_SK',
              endpoint: mockServer.baseUrl,
              allowInternalEndpoints: true,
            },
            config: { bucket: 'operator-backup-bucket' },
            rawConfig: { bucket: 'operator-backup-bucket' },
          },
          {
            logger: SILENT_LOGGER,
            env: baseEnv,
            trustedPartitionConfig: true,
          } as Parameters<typeof cloudflareR2StorageDriver.create>[1],
        ),
      ).toThrow(expect.objectContaining({ code: 'permission_denied' }))

      // Default bucket, allowlisted bucket (both primary & alias env vars), and superadmin succeed
      const sameBucketDriver = new CloudflareR2StorageDriver({
        settings: {
          accountId: TEST_ACCOUNT_ID,
          bucket,
          accessKeyId: 'R2_DEFAULT_AK',
          secretAccessKey: 'R2_DEFAULT_SK',
          endpoint: mockServer.baseUrl,
          allowInternalEndpoints: true,
        },
        config: { bucket },
        env: baseEnv,
        isSuperAdmin: false,
      })
      expect(sameBucketDriver.getBucket()).toBe(bucket)

      const allowEnv = createBaseEnv({
        OM_STORAGE_R2_ALLOWED_BUCKETS: 'tenant-approved-r2',
      })
      const allowDriver = await resolveStorageProvider(CLOUDFLARE_R2_DRIVER_KEY, {
        env: allowEnv,
        config: { bucket: 'tenant-approved-r2' },
        isSuperAdmin: false,
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
      })
      expect((allowDriver as CloudflareR2StorageDriver).getBucket()).toBe('tenant-approved-r2')

      const superDriver = await resolveStorageProvider(CLOUDFLARE_R2_DRIVER_KEY, {
        env: baseEnv,
        config: { bucket: 'superadmin-r2-bucket' },
        isSuperAdmin: true,
        scope: { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID },
      })
      expect((superDriver as CloudflareR2StorageDriver).getBucket()).toBe('superadmin-r2-bucket')
    })

    it('supports getSignedUrl, tenant-filtered listObjects, probe, normalizeStorageProviderBinding, and StorageProviderService end-to-end', async () => {
      registerR2Manifest()
      const env = createBaseEnv()
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }

      // Seed a foreign-tenant object directly in mock bucket to prove listObjects filters it out
      mockServer.objects.set(
        `exports/invoices/org_${TEST_ORG_ID}/tenant_other-tenant/1700_foreign_secret.pdf`,
        {
          body: Buffer.from('foreign'),
          contentType: 'application/pdf',
          etag: '"foreign"',
          lastModified: new Date(),
        },
      )

      const service = createStorageProviderService({ env })
      const client = await service.forProvider(CLOUDFLARE_R2_DRIVER_KEY, {
        scope,
        config: { pathPrefix: 'exports' },
      })

      const uploaded = await client.putObject({
        namespace: 'invoices',
        fileName: 'inv-42.pdf',
        buffer: Buffer.from('invoice-42-bytes'),
        contentType: 'application/pdf',
      })
      expect(uploaded.key).toMatch(/^exports\/invoices\/org_/)
      expect(uploaded.publicUrl).toBeUndefined()

      // Presigned download URL works directly against mock R2 server
      const signedDownload = await client.getSignedUrl({
        namespace: 'invoices',
        key: uploaded.key,
        operation: 'download',
        expiresInSeconds: 300,
      })
      expect(signedDownload.url).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256')
      expect(signedDownload.url).toContain('%2Fauto%2Fs3%2Faws4_request')
      const signedRes = await fetch(signedDownload.url)
      expect(signedRes.ok).toBe(true)
      expect(await signedRes.text()).toBe('invoice-42-bytes')

      // listObjects returns only caller's tenant objects
      const listed = await client.listObjects({ namespace: 'invoices' })
      expect(listed.files.map((f) => f.key)).toEqual([uploaded.key])

      // toLocalPath materializes 0600 file and cleans up
      const local = await client.toLocalPath({ namespace: 'invoices', key: uploaded.key })
      try {
        const stat = await fs.lstat(local.filePath)
        expect(stat.mode & 0o177).toBe(0)
        expect(await fs.readFile(local.filePath, 'utf8')).toBe('invoice-42-bytes')
      } finally {
        await local.cleanup()
      }

      // Probe 200 / 401 / 403
      await expect(client.probe()).resolves.toMatchObject({ ok: true })
      mockServer.nextStatusOverride = { method: 'HEAD', status: 401 }
      await expect(client.probe()).resolves.toMatchObject({ ok: false, code: 'auth_failed' })
      mockServer.nextStatusOverride = { method: 'HEAD', status: 403 }
      await expect(client.probe()).resolves.toMatchObject({ ok: false, code: 'permission_denied' })

      // Public upload returns publicUrl
      const publicAsset = await client.putObject({
        namespace: 'banners',
        fileName: 'hero.webp',
        buffer: Buffer.from('webp-data'),
        contentType: 'image/webp',
        visibility: 'public',
      })
      expect(publicAsset.publicUrl).toMatch(/^\/api\/storage-providers\/public\//)

      // Host binding normalization delegates to driver.normalizeBinding
      const normA = await normalizeStorageProviderBinding(
        CLOUDFLARE_R2_DRIVER_KEY,
        { pathPrefix: '/exports/' },
        env,
      )
      const normB = await normalizeStorageProviderBinding(
        CLOUDFLARE_R2_DRIVER_KEY,
        { pathPrefix: 'exports', jurisdiction: 'default' },
        env,
      )
      expect(normA).toEqual(normB)

      await client.deleteObject({ namespace: 'invoices', key: uploaded.key })
      await client.deleteObject({ namespace: 'banners', key: publicAsset.key })
    })

    it('enforces defaultNamespace across all object operations and rejects empty/foreign partitionCode bypasses', async () => {
      const scope = { organizationId: TEST_ORG_ID, tenantId: TEST_TENANT_ID }
      const driver = new CloudflareR2StorageDriver({
        settings: {
          accountId: TEST_ACCOUNT_ID,
          bucket,
          accessKeyId: 'R2_NS_AK',
          secretAccessKey: 'R2_NS_SK',
          endpoint: mockServer.baseUrl,
          allowInternalEndpoints: true,
        },
        env: createBaseEnv(),
        scope,
        namespace: 'invoices',
      })

      const ownStored = await driver.store({
        partitionCode: 'invoices',
        orgId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        fileName: 'own.txt',
        buffer: Buffer.from('own-ns'),
      })
      const foreignNsKey = `other/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}/1700_abc123456789_secret.txt`
      mockServer.objects.set(foreignNsKey, {
        body: Buffer.from('other-ns'),
        contentType: 'text/plain',
        etag: '"other"',
        lastModified: new Date(),
      })

      // Empty partitionCode defaults to defaultNamespace ('invoices'): own key succeeds, foreign-ns key fails
      const ownRead = await driver.read('', ownStored.storagePath)
      expect(ownRead.buffer.toString('utf8')).toBe('own-ns')
      await expect(driver.read('', foreignNsKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.readStream('', foreignNsKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.toLocalPath('', foreignNsKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.delete('', foreignNsKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.deleteStrict('', foreignNsKey)).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.deletePendingUpload('', foreignNsKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })

      // Foreign partitionCode fails closed across ALL object operations
      expect(() =>
        driver.prepareStoragePath({
          partitionCode: 'other',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.txt',
        }),
      ).toThrow(/namespace/i)
      await expect(
        driver.store({
          partitionCode: 'other',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.txt',
          buffer: Buffer.from('x'),
        }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(
        driver.storeStream({
          partitionCode: 'other',
          orgId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          fileName: 'x.txt',
          stream: Readable.from([Buffer.from('x')]),
        }),
      ).rejects.toMatchObject({ code: 'scope_violation' })
      await expect(driver.read('other', foreignNsKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.readStream('other', foreignNsKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.toLocalPath('other', foreignNsKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.delete('other', foreignNsKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.deleteStrict('other', foreignNsKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.deletePendingUpload('other', foreignNsKey)).rejects.toMatchObject({
        code: 'scope_violation',
      })

      // listObjects requires tenant/org scope segments on scoped driver
      await expect(driver.listObjects({ prefix: '' })).rejects.toMatchObject({
        code: 'scope_violation',
      })
      await expect(driver.listObjects({ prefix: 'invoices/' })).rejects.toMatchObject({
        code: 'scope_violation',
      })
      const validList = await driver.listObjects({
        prefix: `invoices/org_${TEST_ORG_ID}/tenant_${TEST_TENANT_ID}`,
      })
      expect(validList.files.map((f) => f.key)).toEqual([ownStored.storagePath])
    })

    it('passes explicit allowInternal in validateConfig without reading ambient process.env', () => {
      const prev = process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]
      process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV] = 'true'
      try {
        expect(() =>
          cloudflareR2StorageDriver.validateConfig({
            config: {},
            settings: {
              endpoint: 'http://127.0.0.1:9000',
              bucket: 'r2-bucket',
              accessKeyId: 'ak',
              secretAccessKey: 'sk',
            },
            stage: 'resolved',
          }),
        ).toThrow(/not allowed|private|reserved/i)

        expect(
          cloudflareR2StorageDriver.validateConfig({
            config: {},
            settings: {
              endpoint: 'http://127.0.0.1:9000',
              bucket: 'r2-bucket',
              accessKeyId: 'ak',
              secretAccessKey: 'sk',
              allowInternalEndpoints: true,
            },
            stage: 'resolved',
          }),
        ).toBe(true)
      } finally {
        if (prev === undefined) delete process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]
        else process.env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV] = prev
      }
    })
  })

  describe('Enterprise StorageDriver conformance suite', () => {
    const bucket = 'conformance-r2-bucket'
    let mockServer: MockR2Server

    describeEnterpriseStorageDriverContract({
      name: '@open-mercato/enterprise-storage-cloudflare-r2',
      partitionCode: 'conformance',
      orgId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      foreignTenantStoragePath: 'conformance/org_other/tenant_other/1700_abc_secret.txt',
      createDriver: async (): Promise<StorageDriverInstance> => {
        mockServer = await startMockR2Server(bucket)
        const env = {
          [ENTERPRISE_MODULES_ENV]: 'true',
          [ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV]: 'true',
          OM_STORAGE_R2_ACCOUNT_ID: TEST_ACCOUNT_ID,
          OM_STORAGE_R2_BUCKET: bucket,
          OM_STORAGE_R2_ACCESS_KEY_ID: 'CONF_R2_AK',
          OM_STORAGE_R2_SECRET_ACCESS_KEY: 'CONF_R2_SK',
          OM_STORAGE_R2_ENDPOINT: mockServer.baseUrl,
        }
        const parsedSettings = cloudflareR2SettingsSchema.parse({
          ...readCloudflareR2SettingsFromEnv(env),
          partSizeBytes: 16,
        })
        return cloudflareR2StorageDriver.create(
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
        await mockServer?.close()
      },
      createWithEnterpriseDisabled: () => {
        const disabledEnv = { [ENTERPRISE_MODULES_ENV]: 'false' }
        return cloudflareR2StorageDriver.create(
          {
            settings: {
              accountId: TEST_ACCOUNT_ID,
              bucket,
              accessKeyId: 'CONF_R2_AK',
              secretAccessKey: 'CONF_R2_SK',
            },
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
        return cloudflareR2StorageDriver.create(
          {
            settings: {
              accountId: TEST_ACCOUNT_ID,
              bucket,
              accessKeyId: 'CONF_R2_AK',
              secretAccessKey: 'CONF_R2_SK',
              endpoint: 'http://169.254.169.254/latest/meta-data/',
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
    })
  })
})
