/** @jest-environment node */

import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  StorageDriverError,
  defineStorageDriver,
  defineStorageProviderRegistration,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
  type StorageDriverInstance,
} from '@open-mercato/shared/lib/storage/storage-driver'
import { resetStorageHostForTests } from '@open-mercato/shared/lib/storage/storage-host'
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  createStorageProviderService,
  signStoragePublicToken,
} from '@open-mercato/shared/lib/storage/storage-service'
import { AttachmentQuotaError } from '../../lib/quota-service'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockResolveAuthorizedOrg = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => mockResolveAuthorizedOrg(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: jest.fn() }),
  reportTelemetryError: jest.fn(),
}))

import { GET as getCatalog } from '../get/storage-providers'
import { POST as postObject } from '../post/storage-providers/[provider]/objects'
import { GET as listObjects } from '../get/storage-providers/[provider]/objects'
import { DELETE as deleteObject } from '../delete/storage-providers/[provider]/objects'
import { GET as downloadObject } from '../get/storage-providers/[provider]/objects/download'
import { POST as postPublicUrl } from '../post/storage-providers/[provider]/objects/public-url'
import { GET as getPublicObject } from '../get/storage-providers/public/[token]/[slug]'
import { POST as postSignedUrl } from '../post/storage-providers/[provider]/objects/signed-url'
import { PUT as putSignedUpload } from '../put/storage-providers/[provider]/objects/signed-upload/[token]'
import { POST as postProbe } from '../post/storage-providers/[provider]/probe'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'

function createMemoryDriver(
  key: string,
  providerId: string,
  options?: { signedUrls?: boolean; streamingDownload?: boolean; probeOk?: boolean },
): StorageDriverInstance & { storeMap: Map<string, { buffer: Buffer; contentType?: string }> } {
  const storeMap = new Map<string, { buffer: Buffer; contentType?: string }>()
  return {
    key,
    providerId,
    storeMap,
    capabilities: {
      streamingUpload: false,
      streamingDownload: options?.streamingDownload ?? false,
      conditionalCreateOnly: true,
      signedUrls: options?.signedUrls ?? false,
      listObjects: true,
      pendingUploadCleanup: true,
    },
    prepareStoragePath: ({ orgId, tenantId, fileName }) => `org_${orgId}/tenant_${tenantId}/${fileName}`,
    async store(input) {
      const storagePath = input.storagePath ?? `${input.partitionCode}/${input.fileName}`
      storeMap.set(storagePath, { buffer: Buffer.from(input.buffer), contentType: input.contentType })
      return { storagePath }
    },
    async read(_partitionCode, storagePath) {
      const entry = storeMap.get(storagePath)
      if (!entry) throw new StorageDriverError('object_not_found', 'Not found')
      return { buffer: Buffer.from(entry.buffer), contentType: entry.contentType }
    },
    async readStream(_partitionCode, storagePath) {
      const entry = storeMap.get(storagePath)
      if (!entry) throw new StorageDriverError('object_not_found', 'Not found')
      return Readable.from([Buffer.from(entry.buffer)])
    },
    async delete(_partitionCode, storagePath) {
      storeMap.delete(storagePath)
    },
    async deleteStrict(_partitionCode, storagePath) {
      storeMap.delete(storagePath)
    },
    async toLocalPath(_partitionCode, storagePath) {
      if (!storeMap.has(storagePath)) throw new StorageDriverError('object_not_found', 'Not found')
      return { filePath: `/tmp/${storagePath}`, cleanup: async () => undefined }
    },
    async listObjects({ prefix, maxKeys }) {
      const files = [...storeMap.entries()]
        .filter(([k]) => !prefix || k.startsWith(prefix))
        .slice(0, maxKeys ?? 100)
        .map(([k, v]) => ({ key: k, size: v.buffer.length, lastModified: new Date('2026-12-14T10:00:00.000Z') }))
      return { files, truncated: false }
    },
    ...(options?.signedUrls
      ? {
          async getSignedUrl({ storagePath, operation }) {
            return `https://signed.example.com/${encodeURIComponent(storagePath)}?op=${operation}`
          },
        }
      : {}),
    async probe() {
      if (options?.probeOk === false) {
        return { ok: false, code: 'probe_failed', detail: 'Upstream unreachable' }
      }
      return { ok: true }
    },
  }
}

describe('storage-providers HTTP API routes', () => {
  const originalEnv = { ...process.env }
  let localDriver: ReturnType<typeof createMemoryDriver>
  let remoteDriver: ReturnType<typeof createMemoryDriver>
  let mockRbac: { userHasAllFeatures: jest.Mock }
  let mockQuotaService: {
    reserve: jest.Mock
    markStored: jest.Mock
    completeStandalone: jest.Mock
    release: jest.Mock
    claimPendingByUploadTokenHash: jest.Mock
  }
  let mockRecoveryScheduler: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...originalEnv,
      STORAGE_PUBLIC_URL_SECRET: 'test-public-url-secret-32-bytes-minimum-ok',
      OM_ENABLE_ENTERPRISE_MODULES: 'false',
    }
    resetStorageHostForTests()
    resetStorageProviderManifestForTests()

    localDriver = createMemoryDriver('local', 'open-mercato/local', { signedUrls: false, streamingDownload: false, probeOk: true })
    remoteDriver = createMemoryDriver('s3', 'open-mercato/s3', { signedUrls: true, streamingDownload: true, probeOk: true })

    const emptySchema = z.object({}).passthrough()

    const localDef = defineStorageDriver({
      contractVersion: 1,
      id: 'open-mercato/local',
      driverKey: 'local',
      labelKey: 'attachments.storage.drivers.local.label',
      defaultLabel: 'Local Filesystem',
      mode: 'local',
      edition: 'oss',
      capabilities: localDriver.capabilities,
      credentialModes: ['none'],
      settingsSchema: emptySchema,
      configSchema: emptySchema,
      validateConfig: () => true,
      create: () => localDriver,
    })

    const s3Def = defineStorageDriver({
      contractVersion: 1,
      id: 'open-mercato/s3',
      driverKey: 's3',
      labelKey: 'attachments.storage.drivers.s3.label',
      defaultLabel: 'Amazon S3',
      mode: 'remote',
      edition: 'oss',
      capabilities: remoteDriver.capabilities,
      credentialModes: ['env'],
      settingsSchema: emptySchema,
      configSchema: emptySchema,
      validateConfig: () => true,
      create: () => remoteDriver,
    })

    const r2Def = defineStorageDriver({
      contractVersion: 1,
      id: 'open-mercato/enterprise-r2',
      driverKey: 'cloudflare-r2',
      labelKey: 'attachments.storage.drivers.cloudflareR2.label',
      defaultLabel: 'Cloudflare R2',
      mode: 'remote',
      edition: 'enterprise',
      capabilities: remoteDriver.capabilities,
      credentialModes: ['env'],
      settingsSchema: emptySchema,
      configSchema: emptySchema,
      validateConfig: () => true,
      create: () => remoteDriver,
    })

    registerStorageProviderManifest([
      defineStorageProviderRegistration({
        packageMetadata: {
          name: '@open-mercato/storage-provider-local',
          openMercato: {
            storageDriver: {
              contractVersion: 1,
              id: 'open-mercato/local',
              driverKey: 'local',
              mode: 'local',
              edition: 'oss',
              capabilities: localDriver.capabilities,
            },
          },
        },
        load: async () => localDef,
      }),
      defineStorageProviderRegistration({
        packageMetadata: {
          name: '@open-mercato/storage-s3',
          openMercato: {
            storageDriver: {
              contractVersion: 1,
              id: 'open-mercato/s3',
              driverKey: 's3',
              mode: 'remote',
              edition: 'oss',
              capabilities: remoteDriver.capabilities,
            },
          },
        },
        load: async () => s3Def,
      }),
      defineStorageProviderRegistration({
        packageMetadata: {
          name: '@open-mercato/enterprise-storage-cloudflare-r2',
          openMercato: {
            storageDriver: {
              contractVersion: 1,
              id: 'open-mercato/enterprise-r2',
              driverKey: 'cloudflare-r2',
              mode: 'remote',
              edition: 'enterprise',
              capabilities: remoteDriver.capabilities,
            },
          },
        },
        load: async () => r2Def,
      }),
    ])

    mockRbac = { userHasAllFeatures: jest.fn(async () => true) }
    mockQuotaService = {
      reserve: jest.fn(async (input) => ({
        id: 'res-1',
        leaseToken: 'lease-1',
        expiresAt: new Date(Date.now() + (input.ttlMs ?? 60_000)),
      })),
      markStored: jest.fn(async () => undefined),
      completeStandalone: jest.fn(async () => undefined),
      release: jest.fn(async () => undefined),
      claimPendingByUploadTokenHash: jest.fn(async () => null),
    }
    mockRecoveryScheduler = jest.fn(async () => undefined)

    const storageService = createStorageProviderService({
      env: process.env,
      quota: {
        reserve: async (input) => {
          const res = await mockQuotaService.reserve(input)
          return { reservationId: res.id }
        },
        finalize: async (input) => {
          await mockQuotaService.markStored(input.reservationId, 'lease-1')
          await mockQuotaService.completeStandalone(input.reservationId, 'lease-1', input.actualBytes)
        },
        release: async (input) => {
          await mockQuotaService.release(input.reservationId, 'lease-1')
        },
      },
    })

    const container = {
      resolve: (token: string) => {
        if (token === STORAGE_PROVIDER_SERVICE_DI_KEY) return storageService
        if (token === 'rbacService') return mockRbac
        if (token === 'attachmentRawObjectGuard') return null
        if (token === 'attachmentQuotaService') return mockQuotaService
        if (token === 'attachmentQuotaRecoveryScheduler') return mockRecoveryScheduler
        throw new Error(`Unexpected token: ${token}`)
      },
    }

    mockCreateRequestContainer.mockResolvedValue(container)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      isSuperAdmin: false,
    })
    mockResolveAuthorizedOrg.mockResolvedValue(ORG_ID)
  })

  afterAll(() => {
    process.env = originalEnv
    resetStorageHostForTests()
    resetStorageProviderManifestForTests()
  })

  describe('GET /api/storage-providers', () => {
    it('returns 401 when unauthenticated', async () => {
      mockGetAuthFromRequest.mockResolvedValueOnce(null)
      const res = await getCatalog(new Request('http://localhost/api/storage-providers'))
      expect(res.status).toBe(401)
    })

    it('returns 403 when user lacks view/manage features', async () => {
      mockRbac.userHasAllFeatures.mockResolvedValue(false)
      const res = await getCatalog(new Request('http://localhost/api/storage-providers'))
      expect(res.status).toBe(403)
    })

    it('returns sanitized provider catalog with enterprise gating metadata', async () => {
      const res = await getCatalog(new Request('http://localhost/api/storage-providers'))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.enterpriseEnabled).toBe(false)
      expect(body.defaultProviderKey).toBe('local')
      const keys = body.items.map((item: { driverKey: string }) => item.driverKey)
      expect(keys).toEqual(expect.arrayContaining(['local', 's3', 'cloudflare-r2']))
      const r2 = body.items.find((item: { driverKey: string }) => item.driverKey === 'cloudflare-r2')
      expect(r2.status).toBe('enterprise_required')
    })
  })

  describe('POST/GET/DELETE /api/storage-providers/[provider]/objects & download', () => {
    it('uploads a private object, lists, downloads with nosniff, and deletes it', async () => {
      const form = new FormData()
      form.append('namespace', 'exports')
      form.append('file', new File([Buffer.from('hello world')], 'report.txt', { type: 'text/plain' }))

      const uploadRes = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
        { params: { provider: 'local' } },
      )
      expect(uploadRes.status).toBe(201)
      const uploaded = await uploadRes.json()
      expect(uploaded.visibility).toBe('private')
      expect(uploaded.publicUrl).toBeUndefined()
      expect(uploaded.key).toContain(`exports/org_${ORG_ID}/tenant_${TENANT_ID}/`)

      // List
      const listRes = await listObjects(
        new Request('http://localhost/api/storage-providers/local/objects?namespace=exports'),
        { params: { provider: 'local' } },
      )
      expect(listRes.status).toBe(200)
      const listed = await listRes.json()
      expect(listed.files).toHaveLength(1)
      expect(listed.files[0].key).toBe(uploaded.key)

      // Download
      const dlRes = await downloadObject(
        new Request(`http://localhost/api/storage-providers/local/objects/download?key=${encodeURIComponent(uploaded.key)}`),
        { params: { provider: 'local' } },
      )
      expect(dlRes.status).toBe(200)
      expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(dlRes.headers.get('cache-control')).toBe('private, no-store')
      expect(await dlRes.text()).toBe('hello world')

      // Delete
      const delRes = await deleteObject(
        new Request('http://localhost/api/storage-providers/local/objects', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: uploaded.key }),
        }),
        { params: { provider: 'local' } },
      )
      expect(delRes.status).toBe(200)

      // Missing after delete -> 404 STORAGE_FILE_MISSING
      const missingRes = await downloadObject(
        new Request(`http://localhost/api/storage-providers/local/objects/download?key=${encodeURIComponent(uploaded.key)}`),
        { params: { provider: 'local' } },
      )
      expect(missingRes.status).toBe(404)
      const missingBody = await missingRes.json()
      expect(missingBody.code).toBe('STORAGE_FILE_MISSING')
    })

    it('rejects dangerous executables, active SVG content, and reserved namespace "public"', async () => {
      const exeForm = new FormData()
      exeForm.append('namespace', 'exports')
      exeForm.append('file', new File([Buffer.from('MZ')], 'malware.exe', { type: 'application/octet-stream' }))
      const exeRes = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: exeForm }),
        { params: { provider: 'local' } },
      )
      expect(exeRes.status).toBe(400)

      const svgForm = new FormData()
      svgForm.append('namespace', 'exports')
      svgForm.append(
        'file',
        new File([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')], 'xss.svg', {
          type: 'image/svg+xml',
        }),
      )
      const svgRes = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: svgForm }),
        { params: { provider: 'local' } },
      )
      expect(svgRes.status).toBe(400)

      const reservedNsForm = new FormData()
      reservedNsForm.append('namespace', 'public')
      reservedNsForm.append('file', new File([Buffer.from('ok')], 'a.txt', { type: 'text/plain' }))
      const nsRes = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: reservedNsForm }),
        { params: { provider: 'local' } },
      )
      expect(nsRes.status).toBe(400)
    })

    it('rejects cross-tenant download/delete with 403 and Enterprise disabled provider with 503', async () => {
      const otherTenantKey = `exports/org_${ORG_ID}/tenant_${OTHER_TENANT_ID}/secret.txt`
      const dlRes = await downloadObject(
        new Request(`http://localhost/api/storage-providers/local/objects/download?key=${encodeURIComponent(otherTenantKey)}`),
        { params: { provider: 'local' } },
      )
      expect(dlRes.status).toBe(403)

      const delRes = await deleteObject(
        new Request('http://localhost/api/storage-providers/local/objects', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: otherTenantKey }),
        }),
        { params: { provider: 'local' } },
      )
      expect(delRes.status).toBe(403)

      const form = new FormData()
      form.append('namespace', 'exports')
      form.append('file', new File([Buffer.from('hello')], 'ok.txt', { type: 'text/plain' }))
      const entRes = await postObject(
        new Request('http://localhost/api/storage-providers/cloudflare-r2/objects', { method: 'POST', body: form }),
        { params: { provider: 'cloudflare-r2' } },
      )
      expect(entRes.status).toBe(503)
      const entBody = await entRes.json()
      expect(entBody.reason).toBe('edition_unavailable')
    })

    it('maps quota exceeded to 413', async () => {
      mockQuotaService.reserve.mockRejectedValueOnce(new AttachmentQuotaError('quota_exceeded', 'Quota exceeded'))
      const form = new FormData()
      form.append('namespace', 'exports')
      form.append('file', new File([Buffer.from('hello')], 'ok.txt', { type: 'text/plain' }))
      const res = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
        { params: { provider: 'local' } },
      )
      expect(res.status).toBe(413)
    })
  })

  describe('Public objects & anonymous GET /api/storage-providers/public/[token]/[slug]', () => {
    it('serves verified public objects anonymously and rejects private, tampered, and expired tokens', async () => {
      const form = new FormData()
      form.append('namespace', 'avatars')
      form.append('visibility', 'public')
      form.append('file', new File([Buffer.from('avatar-bytes')], 'avatar.txt', { type: 'text/plain' }))

      const uploadRes = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
        { params: { provider: 'local' } },
      )
      expect(uploadRes.status).toBe(201)
      const uploaded = await uploadRes.json()
      expect(uploaded.visibility).toBe('public')
      expect(uploaded.key).toContain('public/avatars/')
      expect(uploaded.publicUrl).toMatch(/^\/api\/storage-providers\/public\/[^/]+\/avatar\.txt$/)

      const [, , , , token, slug] = uploaded.publicUrl.split('/')

      // Anonymous fetch succeeds with nosniff + immutable cache
      const anonRes = await getPublicObject(
        new Request(`http://localhost${uploaded.publicUrl}`),
        { params: { token, slug } },
      )
      expect(anonRes.status).toBe(200)
      expect(anonRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(anonRes.headers.get('cache-control')).toContain('public')
      expect(await anonRes.text()).toBe('avatar-bytes')

      // Tampered token -> 403
      const tamperedRes = await getPublicObject(
        new Request('http://localhost/api/storage-providers/public/bad-token/avatar.txt'),
        { params: { token: `${token}tampered`, slug } },
      )
      expect(tamperedRes.status).toBe(403)

      // Expired token -> 410
      const expiredToken = signStoragePublicToken(
        { p: 'local', k: uploaded.key, t: TENANT_ID, o: ORG_ID, exp: Math.floor(Date.now() / 1000) - 10 },
        process.env,
      )
      const expiredRes = await getPublicObject(
        new Request(`http://localhost/api/storage-providers/public/${expiredToken}/avatar.txt`),
        { params: { token: expiredToken, slug } },
      )
      expect(expiredRes.status).toBe(410)

      // POST .../public-url works for public key and rejects private key with 403
      const pubUrlRes = await postPublicUrl(
        new Request('http://localhost/api/storage-providers/local/objects/public-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: uploaded.key, expiresInSeconds: 300 }),
        }),
        { params: { provider: 'local' } },
      )
      expect(pubUrlRes.status).toBe(200)
      const pubUrlBody = await pubUrlRes.json()
      expect(pubUrlBody.mode).toBe('app')
      expect(pubUrlBody.expiresAt).toBeDefined()

      const privUrlRes = await postPublicUrl(
        new Request('http://localhost/api/storage-providers/local/objects/public-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: `exports/org_${ORG_ID}/tenant_${TENANT_ID}/private.txt` }),
        }),
        { params: { provider: 'local' } },
      )
      expect(privUrlRes.status).toBe(403)
    })
  })

  describe('Signed URLs & fenced signed upload relay', () => {
    it('returns 501 for local provider without signedUrls capability', async () => {
      const res = await postSignedUrl(
        new Request('http://localhost/api/storage-providers/local/objects/signed-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operation: 'upload', namespace: 'exports', fileName: 'doc.pdf', size: 100 }),
        }),
        { params: { provider: 'local' } },
      )
      expect(res.status).toBe(501)
      const body = await res.json()
      expect(body.code).toBe('STORAGE_CAPABILITY_UNSUPPORTED')
    })

    it('mints fenced relay upload URL for remote provider and completes PUT signed-upload', async () => {
      const res = await postSignedUrl(
        new Request('http://localhost/api/storage-providers/s3/objects/signed-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            operation: 'upload',
            namespace: 'exports',
            fileName: 'doc.txt',
            visibility: 'public',
            size: 16,
          }),
        }),
        { params: { provider: 's3' } },
      )
      expect(res.status).toBe(200)
      const signed = await res.json()
      expect(signed.url).toContain('/api/storage-providers/s3/objects/signed-upload/')
      expect(signed.reservationId).toBe('res-1')
      expect(mockRecoveryScheduler).toHaveBeenCalledTimes(1)

      const token = signed.url.split('/').pop()!
      const tokenHash = createHash('sha256').update(token).digest('hex')
      expect(mockQuotaService.reserve).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'storage_service',
          storageDriver: 's3',
          uploadTokenHash: tokenHash,
        }),
      )

      // Complete upload via PUT relay
      mockQuotaService.claimPendingByUploadTokenHash.mockResolvedValueOnce({
        id: 'res-1',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        reservedBytes: 16,
        actualBytes: null,
        status: 'storing',
        source: 'storage_service',
        storageDriver: 's3',
        partitionCode: 'exports',
        storagePath: signed.key,
        leaseToken: 'lease-1',
        uploadTokenHash: tokenHash,
        expiresAt: new Date(Date.now() + 60_000),
      })

      const putRes = await putSignedUpload(
        new Request(signed.url, {
          method: 'PUT',
          headers: { 'content-type': 'text/plain' },
          body: Buffer.from('fenced payload'),
        }),
        { params: { provider: 's3', token } },
      )
      expect(putRes.status).toBe(200)
      const putBody = await putRes.json()
      expect(putBody.key).toBe(signed.key)
      expect(putBody.visibility).toBe('public')
      expect(putBody.publicUrl).toMatch(/^\/api\/storage-providers\/public\//)
      expect(mockQuotaService.markStored).toHaveBeenCalledWith('res-1', 'lease-1')
      expect(mockQuotaService.completeStandalone).toHaveBeenCalledWith('res-1', 'lease-1', 14)

      // Oversized upload releases reservation with 413
      mockQuotaService.claimPendingByUploadTokenHash.mockResolvedValueOnce({
        id: 'res-2',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        reservedBytes: 4,
        actualBytes: null,
        status: 'storing',
        source: 'storage_service',
        storageDriver: 's3',
        partitionCode: 'exports',
        storagePath: signed.key,
        leaseToken: 'lease-2',
        uploadTokenHash: tokenHash,
        expiresAt: new Date(Date.now() + 60_000),
      })
      const tooBigRes = await putSignedUpload(
        new Request(signed.url, {
          method: 'PUT',
          headers: { 'content-type': 'text/plain' },
          body: Buffer.from('1234567890'),
        }),
        { params: { provider: 's3', token } },
      )
      expect(tooBigRes.status).toBe(413)
      expect(mockQuotaService.release).toHaveBeenCalledWith('res-2', 'lease-2')

      // Invalid token -> 410
      const invalidRes = await putSignedUpload(
        new Request(signed.url, { method: 'PUT', body: Buffer.from('x') }),
        { params: { provider: 's3', token: 'missing' } },
      )
      expect(invalidRes.status).toBe(410)
    })

    it('returns signed download URL for remote provider', async () => {
      const key = `exports/org_${ORG_ID}/tenant_${TENANT_ID}/file.txt`
      const res = await postSignedUrl(
        new Request('http://localhost/api/storage-providers/s3/objects/signed-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operation: 'download', key, expiresIn: 600 }),
        }),
        { params: { provider: 's3' } },
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.url).toContain('https://signed.example.com/')
      expect(body.key).toBe(key)
    })
  })

  describe('POST /api/storage-providers/[provider]/probe', () => {
    it('returns 200 for healthy provider and 503 for Enterprise disabled provider', async () => {
      const okRes = await postProbe(
        new Request('http://localhost/api/storage-providers/local/probe', { method: 'POST' }),
        { params: { provider: 'local' } },
      )
      expect(okRes.status).toBe(200)
      expect(await okRes.json()).toEqual({ providerKey: 'local', ok: true })

      const entRes = await postProbe(
        new Request('http://localhost/api/storage-providers/cloudflare-r2/probe', { method: 'POST' }),
        { params: { provider: 'cloudflare-r2' } },
      )
      expect(entRes.status).toBe(503)
    })
  })

  describe('Security regressions (org scope, expiring public Cache-Control, token claim filter)', () => {
    it('propagates 403/422 from resolveAuthorizedOrganizationIdForRequest instead of falling back to auth.orgId', async () => {
      const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')

      mockResolveAuthorizedOrg.mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden organization scope' }))
      const getForbidden = await getCatalog(new Request('http://localhost/api/storage-providers'))
      expect(getForbidden.status).toBe(403)

      mockResolveAuthorizedOrg.mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden organization scope' }))
      const forbiddenForm = new FormData()
      forbiddenForm.append('namespace', 'exports')
      forbiddenForm.append('file', new File([Buffer.from('data')], 'doc.txt', { type: 'text/plain' }))
      const postForbidden = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: forbiddenForm }),
        { params: { provider: 'local' } },
      )
      expect(postForbidden.status).toBe(403)

      mockResolveAuthorizedOrg.mockResolvedValueOnce(null)
      const form = new FormData()
      form.append('namespace', 'exports')
      form.append('file', new File([Buffer.from('data')], 'doc.txt', { type: 'text/plain' }))
      const missingOrg = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
        { params: { provider: 'local' } },
      )
      expect(missingOrg.status).toBe(403)
    })

    it('clamps Cache-Control max-age on expiring public links to remaining TTL', async () => {
      const form = new FormData()
      form.append('namespace', 'avatars')
      form.append('visibility', 'public')
      form.append('file', new File([Buffer.from('timed-avatar')], 'timed.txt', { type: 'text/plain' }))
      const uploadRes = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
        { params: { provider: 'local' } },
      )
      expect(uploadRes.status).toBe(201)
      const uploaded = await uploadRes.json()

      const shortExpToken = signStoragePublicToken(
        { p: 'local', k: uploaded.key, t: TENANT_ID, o: ORG_ID, exp: Math.floor(Date.now() / 1000) + 120 },
        process.env,
      )
      const res = await getPublicObject(
        new Request(`http://localhost/api/storage-providers/public/${shortExpToken}/timed.txt`),
        { params: { token: shortExpToken, slug: 'timed.txt' } },
      )
      expect(res.status).toBe(200)
      const cc = res.headers.get('cache-control') ?? ''
      expect(cc).toMatch(/^public, max-age=\d+$/)
      expect(cc).not.toContain('immutable')
      const maxAge = Number(cc.split('max-age=')[1])
      expect(maxAge).toBeGreaterThan(0)
      expect(maxAge).toBeLessThanOrEqual(120)
    })

    it('filters pending upload token claims by source and storageDriver', async () => {
      mockQuotaService.claimPendingByUploadTokenHash.mockClear()
      const res = await putSignedUpload(
        new Request('http://localhost/api/storage-providers/s3/objects/signed-upload/some-token', {
          method: 'PUT',
          body: Buffer.from('abc'),
        }),
        { params: { provider: 's3', token: 'some-token' } },
      )
      expect(res.status).toBe(410)
      expect(mockQuotaService.claimPendingByUploadTokenHash).toHaveBeenCalledWith(
        expect.any(String),
        undefined,
        { source: 'storage_service', storageDriver: 's3' },
      )
    })
  })

  describe('Reserved system partition refusal (#13882)', () => {
    const dataExitKey = `data_exit/org_${ORG_ID}/tenant_${TENANT_ID}/data-exit-run-1-part-1.zip`
    const prefixedDataExitKey = `prod/data_exit/org_${ORG_ID}/tenant_${TENANT_ID}/data-exit-run-1-part-1.zip`
    const publicDataExitKey = `public/data_exit/org_${ORG_ID}/tenant_${TENANT_ID}/data-exit-run-1-part-1.zip`
    const formLogosKey = `formLogos/org_${ORG_ID}/tenant_${TENANT_ID}/brand-logo.png`
    const normalKey = `exports/org_${ORG_ID}/tenant_${TENANT_ID}/data_exit/report.txt`

    beforeEach(() => {
      remoteDriver.storeMap.set(dataExitKey, { buffer: Buffer.from('sensitive-export-zip'), contentType: 'application/zip' })
      remoteDriver.storeMap.set(prefixedDataExitKey, { buffer: Buffer.from('sensitive-export-zip'), contentType: 'application/zip' })
      remoteDriver.storeMap.set(publicDataExitKey, { buffer: Buffer.from('sensitive-export-zip'), contentType: 'application/zip' })
      remoteDriver.storeMap.set(formLogosKey, { buffer: Buffer.from('logo-bytes'), contentType: 'image/png' })
      remoteDriver.storeMap.set(normalKey, { buffer: Buffer.from('normal-export-file'), contentType: 'text/plain' })
    })

    it('refuses listing reserved partitions via namespace for both admin and superadmin', async () => {
      for (const isSuperAdmin of [false, true]) {
        mockGetAuthFromRequest.mockResolvedValue({
          sub: 'user-1',
          tenantId: TENANT_ID,
          orgId: ORG_ID,
          isSuperAdmin,
        })
        for (const ns of ['data_exit', 'DATA_EXIT', 'formLogos', 'formlogos']) {
          const res = await listObjects(
            new Request(`http://localhost/api/storage-providers/s3/objects?namespace=${encodeURIComponent(ns)}`),
            { params: { provider: 's3' } },
          )
          expect(res.status).toBe(403)
          await expect(res.json()).resolves.toMatchObject({ code: 'STORAGE_ACCESS_DENIED' })
        }
      }
    })

    it('refuses downloading reserved partitions via key or namespace', async () => {
      for (const key of [dataExitKey, prefixedDataExitKey, publicDataExitKey, formLogosKey]) {
        const res = await downloadObject(
          new Request(`http://localhost/api/storage-providers/s3/objects/download?key=${encodeURIComponent(key)}`),
          { params: { provider: 's3' } },
        )
        expect(res.status).toBe(403)
        await expect(res.json()).resolves.toMatchObject({ code: 'STORAGE_ACCESS_DENIED' })
      }

      for (const ns of ['data_exit', 'formLogos']) {
        const res = await downloadObject(
          new Request(
            `http://localhost/api/storage-providers/s3/objects/download?key=${encodeURIComponent(normalKey)}&namespace=${encodeURIComponent(ns)}`,
          ),
          { params: { provider: 's3' } },
        )
        expect(res.status).toBe(403)
      }
    })

    it('refuses deleting reserved partitions via key or namespace and preserves the stored archive', async () => {
      for (const payload of [
        { key: dataExitKey },
        { key: prefixedDataExitKey },
        { key: formLogosKey },
        { key: normalKey, namespace: 'data_exit' },
        { key: normalKey, namespace: 'formLogos' },
      ]) {
        const res = await deleteObject(
          new Request('http://localhost/api/storage-providers/s3/objects', {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
          { params: { provider: 's3' } },
        )
        expect(res.status).toBe(403)
        await expect(res.json()).resolves.toMatchObject({ code: 'STORAGE_ACCESS_DENIED' })
      }

      expect(remoteDriver.storeMap.has(dataExitKey)).toBe(true)
      expect(remoteDriver.storeMap.has(formLogosKey)).toBe(true)
      expect(remoteDriver.storeMap.has(normalKey)).toBe(true)
    })

    it('refuses signed-url download and upload requests targeting reserved partitions via key or namespace', async () => {
      const requests = [
        { operation: 'download', key: dataExitKey },
        { operation: 'download', key: prefixedDataExitKey },
        { operation: 'download', key: formLogosKey },
        { operation: 'download', key: normalKey, namespace: 'data_exit' },
        { operation: 'upload', namespace: 'data_exit', fileName: 'archive.zip', size: 16 },
        { operation: 'upload', namespace: 'formLogos', fileName: 'logo.png', size: 16 },
      ]

      for (const body of requests) {
        const res = await postSignedUrl(
          new Request('http://localhost/api/storage-providers/s3/objects/signed-url', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          { params: { provider: 's3' } },
        )
        expect(res.status).toBe(403)
        await expect(res.json()).resolves.toMatchObject({ code: 'STORAGE_ACCESS_DENIED' })
      }
      expect(mockQuotaService.reserve).not.toHaveBeenCalled()
    })

    it('refuses uploads, public-url minting, public token reads, and signed-upload completion for reserved partitions', async () => {
      for (const ns of ['data_exit', 'formLogos']) {
        const form = new FormData()
        form.append('namespace', ns)
        form.append('file', new File([Buffer.from('payload')], 'file.txt', { type: 'text/plain' }))
        const uploadRes = await postObject(
          new Request('http://localhost/api/storage-providers/s3/objects', { method: 'POST', body: form }),
          { params: { provider: 's3' } },
        )
        expect(uploadRes.status).toBe(403)
      }

      const pubUrlRes = await postPublicUrl(
        new Request('http://localhost/api/storage-providers/s3/objects/public-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: publicDataExitKey }),
        }),
        { params: { provider: 's3' } },
      )
      expect(pubUrlRes.status).toBe(403)

      const forgedPublicToken = signStoragePublicToken(
        { p: 's3', k: publicDataExitKey, t: TENANT_ID, o: ORG_ID },
        process.env,
      )
      const pubGetRes = await getPublicObject(
        new Request(`http://localhost/api/storage-providers/public/${forgedPublicToken}/archive.zip`),
        { params: { token: forgedPublicToken, slug: 'archive.zip' } },
      )
      expect(pubGetRes.status).toBe(403)

      mockQuotaService.claimPendingByUploadTokenHash.mockResolvedValueOnce({
        id: 'res-reserved',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        reservedBytes: 32,
        actualBytes: null,
        status: 'storing',
        source: 'storage_service',
        storageDriver: 's3',
        partitionCode: 'data_exit',
        storagePath: dataExitKey,
        leaseToken: 'lease-reserved',
        uploadTokenHash: 'hash',
        expiresAt: new Date(Date.now() + 60_000),
      })
      const putRes = await putSignedUpload(
        new Request('http://localhost/api/storage-providers/s3/objects/signed-upload/tok', {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: Buffer.from('blocked'),
        }),
        { params: { provider: 's3', token: 'tok' } },
      )
      expect(putRes.status).toBe(403)
      expect(mockQuotaService.release).toHaveBeenCalledWith('res-reserved', 'lease-reserved')
    })

    it('still allows non-reserved namespaces even when object subpaths contain data_exit', async () => {
      const listRes = await listObjects(
        new Request('http://localhost/api/storage-providers/s3/objects?namespace=exports&prefix=data_exit'),
        { params: { provider: 's3' } },
      )
      expect(listRes.status).toBe(200)
      const listed = await listRes.json()
      expect(listed.files.map((f: { key: string }) => f.key)).toContain(normalKey)

      const dlRes = await downloadObject(
        new Request(`http://localhost/api/storage-providers/s3/objects/download?key=${encodeURIComponent(normalKey)}`),
        { params: { provider: 's3' } },
      )
      expect(dlRes.status).toBe(200)
      expect(await dlRes.text()).toBe('normal-export-file')

      const signedRes = await postSignedUrl(
        new Request('http://localhost/api/storage-providers/s3/objects/signed-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operation: 'download', key: normalKey }),
        }),
        { params: { provider: 's3' } },
      )
      expect(signedRes.status).toBe(200)

      const delRes = await deleteObject(
        new Request('http://localhost/api/storage-providers/s3/objects', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: normalKey }),
        }),
        { params: { provider: 's3' } },
      )
      expect(delRes.status).toBe(200)
      expect(remoteDriver.storeMap.has(normalKey)).toBe(false)
    })
  })

  describe('Safe Content-Type & sandbox CSP on storage-provider reads (#13959)', () => {
    const VALID_PNG_BYTES = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ])

    it('rejects .mjs and .cjs uploads on direct upload and signed-url endpoints', async () => {
      for (const fileName of ['lib.mjs', 'mod.cjs']) {
        const form = new FormData()
        form.append('namespace', 'exports')
        form.append('visibility', 'public')
        form.append('file', new File([Buffer.from('export const x = 1')], fileName, { type: 'text/javascript' }))
        const uploadRes = await postObject(
          new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
          { params: { provider: 'local' } },
        )
        expect(uploadRes.status).toBe(400)

        const signedRes = await postSignedUrl(
          new Request('http://localhost/api/storage-providers/s3/objects/signed-url', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ operation: 'upload', namespace: 'exports', fileName, size: 18 }),
          }),
          { params: { provider: 's3' } },
        )
        expect(signedRes.status).toBe(400)
      }
    })

    it('serves non-inline public objects (including pre-existing JS/text) as application/octet-stream with sandbox CSP', async () => {
      const legacyJsKey = `public/exports/org_${ORG_ID}/tenant_${TENANT_ID}/lib.mjs`
      localDriver.storeMap.set(legacyJsKey, {
        buffer: Buffer.from('console.log("hi")'),
        contentType: 'text/javascript',
      })
      const legacyToken = signStoragePublicToken(
        { p: 'local', k: legacyJsKey, t: TENANT_ID, o: ORG_ID, c: 'text/javascript', n: 'lib.mjs' },
        process.env,
      )
      const legacyRes = await getPublicObject(
        new Request(`http://localhost/api/storage-providers/public/${legacyToken}/lib.mjs`),
        { params: { token: legacyToken, slug: 'lib.mjs' } },
      )
      expect(legacyRes.status).toBe(200)
      expect(legacyRes.headers.get('content-type')).toBe('application/octet-stream')
      expect(legacyRes.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(legacyRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(legacyRes.headers.get('x-content-type-options')).toBe('nosniff')

      const form = new FormData()
      form.append('namespace', 'exports')
      form.append('visibility', 'public')
      form.append('file', new File([Buffer.from('export default 1')], 'payload.dat', { type: 'text/javascript' }))
      const uploadRes = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
        { params: { provider: 'local' } },
      )
      expect(uploadRes.status).toBe(201)
      const uploaded = await uploadRes.json()
      const [, , , , token, slug] = uploaded.publicUrl.split('/')

      const pubRes = await getPublicObject(
        new Request(`http://localhost${uploaded.publicUrl}`),
        { params: { token, slug } },
      )
      expect(pubRes.status).toBe(200)
      expect(pubRes.headers.get('content-type')).toBe('application/octet-stream')
      expect(pubRes.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(pubRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(pubRes.headers.get('x-content-type-options')).toBe('nosniff')

      // Tampering with the unsigned URL slug cannot spoof an inline image Content-Type or filename
      const spoofedSlugRes = await getPublicObject(
        new Request(`http://localhost/api/storage-providers/public/${token}/spoofed.png`),
        { params: { token, slug: 'spoofed.png' } },
      )
      expect(spoofedSlugRes.status).toBe(200)
      expect(spoofedSlugRes.headers.get('content-type')).toBe('application/octet-stream')
      expect(spoofedSlugRes.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(spoofedSlugRes.headers.get('content-disposition')).toContain('payload.dat')
      expect(spoofedSlugRes.headers.get('content-disposition')).not.toContain('spoofed.png')
      expect(spoofedSlugRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    })

    it('still renders safe inline images publicly with sandbox CSP', async () => {
      const form = new FormData()
      form.append('namespace', 'avatars')
      form.append('visibility', 'public')
      form.append('file', new File([VALID_PNG_BYTES], 'banner.png', { type: 'image/png' }))
      const uploadRes = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
        { params: { provider: 'local' } },
      )
      expect(uploadRes.status).toBe(201)
      const uploaded = await uploadRes.json()
      const [, , , , token, slug] = uploaded.publicUrl.split('/')

      const pubRes = await getPublicObject(
        new Request(`http://localhost${uploaded.publicUrl}`),
        { params: { token, slug } },
      )
      expect(pubRes.status).toBe(200)
      expect(pubRes.headers.get('content-type')).toBe('image/png')
      expect(pubRes.headers.get('content-disposition')).toMatch(/^inline;/)
      expect(pubRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(pubRes.headers.get('x-content-type-options')).toBe('nosniff')
    })

    it('clamps non-inline types to application/octet-stream and sets sandbox CSP on authenticated downloads', async () => {
      const scriptKey = `exports/org_${ORG_ID}/tenant_${TENANT_ID}/payload.dat`
      localDriver.storeMap.set(scriptKey, {
        buffer: Buffer.from('console.log(1)'),
        contentType: 'text/javascript',
      })
      const inlineAttempt = await downloadObject(
        new Request(`http://localhost/api/storage-providers/local/objects/download?key=${encodeURIComponent(scriptKey)}&download=0`),
        { params: { provider: 'local' } },
      )
      expect(inlineAttempt.status).toBe(200)
      expect(inlineAttempt.headers.get('content-type')).toBe('application/octet-stream')
      expect(inlineAttempt.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(inlineAttempt.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(inlineAttempt.headers.get('x-content-type-options')).toBe('nosniff')

      const pngKey = `exports/org_${ORG_ID}/tenant_${TENANT_ID}/photo.png`
      localDriver.storeMap.set(pngKey, { buffer: VALID_PNG_BYTES, contentType: 'image/png' })
      const inlinePng = await downloadObject(
        new Request(`http://localhost/api/storage-providers/local/objects/download?key=${encodeURIComponent(pngKey)}&download=0`),
        { params: { provider: 'local' } },
      )
      expect(inlinePng.status).toBe(200)
      expect(inlinePng.headers.get('content-type')).toBe('image/png')
      expect(inlinePng.headers.get('content-disposition')).toMatch(/^inline;/)
      expect(inlinePng.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")

      const forcedDownloadPng = await downloadObject(
        new Request(`http://localhost/api/storage-providers/local/objects/download?key=${encodeURIComponent(pngKey)}&download=1`),
        { params: { provider: 'local' } },
      )
      expect(forcedDownloadPng.status).toBe(200)
      expect(forcedDownloadPng.headers.get('content-type')).toBe('application/octet-stream')
      expect(forcedDownloadPng.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(forcedDownloadPng.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")

      const streamedKey = `exports/org_${ORG_ID}/tenant_${TENANT_ID}/stream.dat`
      remoteDriver.storeMap.set(streamedKey, { buffer: Buffer.from('streamed'), contentType: 'text/javascript' })
      const streamedRes = await downloadObject(
        new Request(`http://localhost/api/storage-providers/s3/objects/download?key=${encodeURIComponent(streamedKey)}`),
        { params: { provider: 's3' } },
      )
      expect(streamedRes.status).toBe(200)
      expect(streamedRes.headers.get('content-type')).toBe('application/octet-stream')
      expect(streamedRes.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(streamedRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    })

    it('blocks >180-char filenames whose truncated prefix ends in an executable or active extension', async () => {
      const payloads = [
        `${'a'.repeat(176)}.mjs_ok`,
        `${'a'.repeat(176)}.cjs_ok`,
        `${'a'.repeat(176)}.exe_ok`,
        `${'a'.repeat(175)}.html_ok`,
        `${'a'.repeat(176)}.svg_ok`,
      ]
      for (const fileName of payloads) {
        const form = new FormData()
        form.append('namespace', 'exports')
        form.append('visibility', 'public')
        form.append('file', new File([Buffer.from('payload')], fileName, { type: 'text/plain' }))
        const uploadRes = await postObject(
          new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
          { params: { provider: 'local' } },
        )
        expect(uploadRes.status).toBe(400)

        const signedRes = await postSignedUrl(
          new Request('http://localhost/api/storage-providers/s3/objects/signed-url', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ operation: 'upload', namespace: 'exports', fileName, size: 7 }),
          }),
          { params: { provider: 's3' } },
        )
        expect(signedRes.status).toBe(400)
      }
    })

    it('rejects .mjs/.cjs reservations on PUT signed-upload and releases quota', async () => {
      for (const fileName of ['lib.mjs', 'mod.cjs']) {
        mockQuotaService.release.mockClear()
        mockQuotaService.claimPendingByUploadTokenHash.mockResolvedValueOnce({
          id: 'res-js',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          reservedBytes: 32,
          actualBytes: null,
          status: 'storing',
          source: 'storage_service',
          storageDriver: 's3',
          partitionCode: 'exports',
          storagePath: `exports/org_${ORG_ID}/tenant_${TENANT_ID}/${fileName}`,
          leaseToken: 'lease-js',
          uploadTokenHash: 'hash',
          expiresAt: new Date(Date.now() + 60_000),
        })
        const putRes = await putSignedUpload(
          new Request('http://localhost/api/storage-providers/s3/objects/signed-upload/tok-js', {
            method: 'PUT',
            headers: { 'content-type': 'text/javascript' },
            body: Buffer.from('export const x = 1'),
          }),
          { params: { provider: 's3', token: 'tok-js' } },
        )
        expect(putRes.status).toBe(400)
        expect(mockQuotaService.release).toHaveBeenCalledWith('res-js', 'lease-js')
      }
    })

    it('validates public-url fileName overrides and classifies MIME from the stored object key', async () => {
      const form = new FormData()
      form.append('namespace', 'exports')
      form.append('visibility', 'public')
      form.append('file', new File([Buffer.from('not-an-image')], 'payload.dat', { type: 'text/javascript' }))
      const uploadRes = await postObject(
        new Request('http://localhost/api/storage-providers/local/objects', { method: 'POST', body: form }),
        { params: { provider: 'local' } },
      )
      expect(uploadRes.status).toBe(201)
      const uploaded = await uploadRes.json()
      expect(uploaded.contentType).toBe('application/octet-stream')
      expect(localDriver.storeMap.get(uploaded.key)?.contentType).toBe('application/octet-stream')

      for (const badName of ['lib.mjs', 'mod.cjs', 'setup.exe', 'phish.html', `${'a'.repeat(176)}.mjs_ok`]) {
        const badRes = await postPublicUrl(
          new Request('http://localhost/api/storage-providers/local/objects/public-url', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: uploaded.key, fileName: badName }),
          }),
          { params: { provider: 'local' } },
        )
        expect(badRes.status).toBe(400)
      }

      // Even if a benign .png display name is requested on a .dat object, stored key determines MIME
      const pngOverrideRes = await postPublicUrl(
        new Request('http://localhost/api/storage-providers/local/objects/public-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: uploaded.key, fileName: 'spoof.png' }),
        }),
        { params: { provider: 'local' } },
      )
      expect(pngOverrideRes.status).toBe(200)
      const { url: overrideUrl } = await pngOverrideRes.json()
      const [, , , , overrideToken, overrideSlug] = overrideUrl.split('/')
      const served = await getPublicObject(
        new Request(`http://localhost${overrideUrl}`),
        { params: { token: overrideToken, slug: overrideSlug } },
      )
      expect(served.status).toBe(200)
      expect(served.headers.get('content-type')).toBe('application/octet-stream')
      expect(served.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(served.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    })

    it('clamps non-inline contentType on signed download URLs to application/octet-stream', async () => {
      const getSignedUrlSpy = jest.spyOn(remoteDriver, 'getSignedUrl')
      const key = `exports/org_${ORG_ID}/tenant_${TENANT_ID}/payload.dat`

      const jsRes = await postSignedUrl(
        new Request('http://localhost/api/storage-providers/s3/objects/signed-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operation: 'download', key, contentType: 'text/javascript' }),
        }),
        { params: { provider: 's3' } },
      )
      expect(jsRes.status).toBe(200)
      expect(getSignedUrlSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ contentType: 'application/octet-stream' }),
      )

      const imgRes = await postSignedUrl(
        new Request('http://localhost/api/storage-providers/s3/objects/signed-url', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operation: 'download', key, contentType: 'image/png' }),
        }),
        { params: { provider: 's3' } },
      )
      expect(imgRes.status).toBe(200)
      expect(getSignedUrlSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ contentType: 'image/png' }),
      )
    })
  })
})
