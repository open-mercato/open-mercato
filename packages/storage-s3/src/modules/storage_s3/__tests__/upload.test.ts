/** @jest-environment node */

const mockGetAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId: string } }) => auth.orgId,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string) => `translated:${key}`,
  }),
}))

const mockResolveCredentials = jest.fn()
const mockReserve = jest.fn()
const mockReconcileStandaloneObjects = jest.fn()
const mockRelease = jest.fn()
const mockMarkStored = jest.fn()
let quotaServiceRegistered = false
const mockCreateRequestContainer = jest.fn(async () => ({
  resolve: (key: string) => {
    if (key === 'integrationCredentialsService') return { resolve: mockResolveCredentials }
    if (quotaServiceRegistered && key === 'attachmentQuotaService') {
      return {
        reserve: (...args: unknown[]) => mockReserve(...args),
        reconcileStandaloneObjects: (...args: unknown[]) => mockReconcileStandaloneObjects(...args),
        release: (...args: unknown[]) => mockRelease(...args),
        beginStorage: async () => undefined,
        markStored: (...args: unknown[]) => mockMarkStored(...args),
        completeStandalone: async () => undefined,
      }
    }
    if (quotaServiceRegistered && key === 'storageS3QuotaRecoveryScheduler') return jest.fn()
    if (key === 'attachmentRawObjectGuard') return null
    throw new Error(`Unexpected dependency: ${key}`)
  },
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

const mockListObjects = jest.fn()
const mockPutObject = jest.fn()
const mockDeleteStrict = jest.fn()
let configuredPathPrefix = ''
jest.mock('../lib/s3-driver', () => ({
  S3StorageDriver: jest.fn().mockImplementation(() => ({
    getBucket: () => 'test-bucket',
    getPathPrefix: () => configuredPathPrefix,
    listObjects: (...args: unknown[]) => mockListObjects(...args),
    putObject: (...args: unknown[]) => mockPutObject(...args),
    deleteStrict: (...args: unknown[]) => mockDeleteStrict(...args),
  })),
}))

import { StorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { POST } from '../api/post/storage-providers/s3/upload'

describe('storage_s3 direct upload route', () => {
  const originalMaxUploadMb = process.env.OM_ATTACHMENT_MAX_UPLOAD_MB
  const originalTenantQuotaMb = process.env.OM_ATTACHMENT_TENANT_QUOTA_MB

  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 'tenant-1', orgId: 'org-1', sub: 'user-1' })
    mockResolveCredentials.mockResolvedValue({
      bucket: 'test-bucket',
      region: 'eu-central-1',
      accessKeyId: 'tenant-key',
      secretAccessKey: 'tenant-secret',
    })
    mockListObjects.mockResolvedValue({ files: [], truncated: false })
    mockPutObject.mockResolvedValue(undefined)
    mockReconcileStandaloneObjects.mockResolvedValue(undefined)
    configuredPathPrefix = ''
    quotaServiceRegistered = false
    delete process.env.OM_ATTACHMENT_MAX_UPLOAD_MB
    delete process.env.OM_ATTACHMENT_TENANT_QUOTA_MB
  })

  afterAll(() => {
    if (originalMaxUploadMb === undefined) delete process.env.OM_ATTACHMENT_MAX_UPLOAD_MB
    else process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = originalMaxUploadMb
    if (originalTenantQuotaMb === undefined) delete process.env.OM_ATTACHMENT_TENANT_QUOTA_MB
    else process.env.OM_ATTACHMENT_TENANT_QUOTA_MB = originalTenantQuotaMb
  })

  it('rejects oversized streamed metadata without trusting content length', async () => {
    process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = '0.000001'
    const boundary = 'oversized-key'
    const body = new TextEncoder().encode([
      `--${boundary}\r\nContent-Disposition: form-data; name="key"\r\n\r\n`,
      'x'.repeat(1024 * 1024),
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="small.txt"\r\n`,
      'Content-Type: text/plain\r\n\r\ns\r\n',
      `--${boundary}--\r\n`,
    ].join(''))
    const request = new Request('http://example.test/api/storage-providers/s3/upload', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    })

    expect(request.headers.get('content-length')).toBeNull()
    const response = await POST(request)

    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toEqual({
      error: 'translated:storage_s3.errors.maxUploadSize',
    })
    expect(mockResolveCredentials).not.toHaveBeenCalled()
    expect(mockPutObject).not.toHaveBeenCalled()
  })

  it('preserves valid multipart parsing for a normal upload', async () => {
    const form = new FormData()
    form.set('file', new File([new TextEncoder().encode('safe')], 'safe.txt', { type: 'text/plain' }))
    const response = await POST(new Request('http://example.test/api/storage-providers/s3/upload', {
      method: 'POST',
      body: form,
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ bucket: 'test-bucket', size: 4 })
    expect(mockPutObject).toHaveBeenCalledTimes(1)
  })

  describe('cleanup after a failed write', () => {
    const key = 'uploads/org_org-1/tenant_tenant-1/report.txt'

    beforeEach(() => {
      quotaServiceRegistered = true
      mockReserve.mockResolvedValue({ id: 'reservation-1', leaseToken: 'lease-1', expiresAt: new Date(Date.now() + 60_000) })
      mockDeleteStrict.mockResolvedValue(undefined)
      mockRelease.mockResolvedValue(undefined)
      mockMarkStored.mockResolvedValue(undefined)
    })

    function uploadRequest(): Request {
      const form = new FormData()
      form.set('file', new File([new TextEncoder().encode('safe')], 'report.txt', { type: 'text/plain' }))
      form.set('key', key)
      return new Request('http://example.test/api/storage-providers/s3/upload', { method: 'POST', body: form })
    }

    it('keeps an object that existed before the upload and releases the reservation', async () => {
      mockPutObject.mockRejectedValueOnce(new StorageDriverError('object_already_exists', 'exists'))

      const response = await POST(uploadRequest())

      expect(response.status).toBe(500)
      expect(mockDeleteStrict).not.toHaveBeenCalled()
      expect(mockRelease).toHaveBeenCalledWith('reservation-1', 'lease-1')
    })

    it.each([
      ['the write fails', () => mockPutObject.mockRejectedValueOnce(new Error('connection reset'))],
      ['the stored object cannot be recorded', () => mockMarkStored.mockRejectedValueOnce(new Error('database down'))],
    ])('removes its own object before it releases the reservation when %s', async (_case, fail) => {
      fail()

      const response = await POST(uploadRequest())

      expect(response.status).toBe(500)
      expect(mockDeleteStrict).toHaveBeenCalledWith('', key)
      expect(mockRelease).toHaveBeenCalledWith('reservation-1', 'lease-1')
      expect(mockDeleteStrict.mock.invocationCallOrder[0]).toBeLessThan(mockRelease.mock.invocationCallOrder[0])
    })
  })

  // Regression guards for the quota-admission responses #4076 shipped unlocalized
  // (#4926, #4995, #5000). The suite mocks `resolveTranslations`, so a localized
  // body reads `translated:<key>` while a hardcoded English string does not.
  describe('quota-admission error responses', () => {
    function uploadRequest(): Request {
      const form = new FormData()
      form.set('file', new File([new TextEncoder().encode('safe')], 'safe.txt', { type: 'text/plain' }))
      return new Request('http://example.test/api/storage-providers/s3/upload', { method: 'POST', body: form })
    }

    it('localizes the persist failure response', async () => {
      mockPutObject.mockRejectedValueOnce(new Error('s3 unreachable'))

      const response = await POST(uploadRequest())

      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.persistFailed',
      })
    })

    it('localizes the exceeded tenant quota response', async () => {
      quotaServiceRegistered = true
      mockReserve.mockRejectedValueOnce(Object.assign(new Error('quota'), { code: 'quota_exceeded' }))

      const response = await POST(uploadRequest())

      expect(response.status).toBe(413)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.quotaExceeded',
      })
      expect(mockPutObject).not.toHaveBeenCalled()
    })

    it('localizes the existing target key response', async () => {
      quotaServiceRegistered = true
      mockReserve.mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'quota_target_exists' }))

      const response = await POST(uploadRequest())

      expect(response.status).toBe(409)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.quotaTargetExists',
      })
    })

    it('localizes the reservation failure response', async () => {
      quotaServiceRegistered = true
      mockReserve.mockRejectedValueOnce(new Error('reservation backend down'))

      const response = await POST(uploadRequest())

      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.quotaUnavailable',
      })
    })
  })

  describe('tenant quota prefix scoping (#2387)', () => {
    function uploadRequest(options?: { bytes?: number; key?: string; name?: string }): Request {
      const form = new FormData()
      const payload = new Uint8Array(options?.bytes ?? 4).fill(97)
      form.set('file', new File([payload], options?.name ?? 'safe.txt', { type: 'text/plain' }))
      if (options?.key !== undefined) form.set('key', options.key)
      return new Request('http://example.test/api/storage-providers/s3/upload', { method: 'POST', body: form })
    }

    it('scans tenant-and-org-scoped uploads and legacy prefixes instead of an empty bucket prefix', async () => {
      const response = await POST(uploadRequest())

      expect(response.status).toBe(200)
      const prefixes = mockListObjects.mock.calls.map(([prefix]) => prefix)
      expect(prefixes).toEqual([
        'uploads/org_org-1/tenant_tenant-1/',
        'org_org-1/tenant_tenant-1/',
      ])
      expect(prefixes).not.toContain('')
      for (const call of mockListObjects.mock.calls) {
        expect(call[1]).toBe(1000)
      }
    })

    it('paginates scoped listObjects calls across uploads and legacy prefixes and blocks uploads over quota', async () => {
      process.env.OM_ATTACHMENT_TENANT_QUOTA_MB = '0.0001' // ~104 bytes
      mockListObjects.mockImplementation(async (prefix: string, _maxKeys: number, token?: string) => {
        if (prefix === 'uploads/org_org-1/tenant_tenant-1/' && !token) {
          return {
            files: [{ key: 'uploads/org_org-1/tenant_tenant-1/part-1.bin', size: 40, lastModified: new Date() }],
            truncated: true,
            nextContinuationToken: 'page-2',
          }
        }
        if (prefix === 'uploads/org_org-1/tenant_tenant-1/' && token === 'page-2') {
          return {
            files: [{ key: 'uploads/org_org-1/tenant_tenant-1/part-2.bin', size: 22, lastModified: new Date() }],
            truncated: false,
          }
        }
        if (prefix === 'org_org-1/tenant_tenant-1/' && !token) {
          return {
            files: [{ key: 'org_org-1/tenant_tenant-1/legacy-1.bin', size: 20, lastModified: new Date() }],
            truncated: true,
            nextContinuationToken: 'legacy-2',
          }
        }
        if (prefix === 'org_org-1/tenant_tenant-1/' && token === 'legacy-2') {
          return {
            files: [{ key: 'org_org-1/tenant_tenant-1/legacy-2.bin', size: 20, lastModified: new Date() }],
            truncated: false,
          }
        }
        return { files: [], truncated: false }
      })

      const response = await POST(uploadRequest({ bytes: 4 }))

      expect(response.status).toBe(413)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.quotaExceeded',
      })
      expect(mockListObjects).toHaveBeenCalledWith('uploads/org_org-1/tenant_tenant-1/', 1000, undefined)
      expect(mockListObjects).toHaveBeenCalledWith('uploads/org_org-1/tenant_tenant-1/', 1000, 'page-2')
      expect(mockListObjects).toHaveBeenCalledWith('org_org-1/tenant_tenant-1/', 1000, undefined)
      expect(mockListObjects).toHaveBeenCalledWith('org_org-1/tenant_tenant-1/', 1000, 'legacy-2')
      expect(mockPutObject).not.toHaveBeenCalled()
    })

    it('fails closed with 500 when pagination is truncated without a next token or repeats a token', async () => {
      mockListObjects.mockResolvedValueOnce({
        files: [{ key: 'uploads/org_org-1/tenant_tenant-1/part-1.bin', size: 10, lastModified: new Date() }],
        truncated: true,
        nextContinuationToken: undefined,
      })

      const missingToken = await POST(uploadRequest({ bytes: 4 }))
      expect(missingToken.status).toBe(500)
      await expect(missingToken.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.quotaUnavailable',
      })
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'storage_s3',
        code: 'storage_s3.upload_quota_scan_failed',
      })
      expect(mockPutObject).not.toHaveBeenCalled()

      mockReportError.mockClear()
      mockListObjects.mockReset()
      mockListObjects.mockResolvedValue({
        files: [],
        truncated: true,
        nextContinuationToken: 'stuck-token',
      })

      const repeatedToken = await POST(uploadRequest({ bytes: 4 }))
      expect(repeatedToken.status).toBe(500)
      await expect(repeatedToken.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.quotaUnavailable',
      })
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'storage_s3',
        code: 'storage_s3.upload_quota_scan_failed',
      })
      expect(mockListObjects).toHaveBeenCalledTimes(2)
      expect(mockPutObject).not.toHaveBeenCalled()
    })

    it('reports quota scan provider errors and preserves the 500 response when telemetry throws', async () => {
      const scanError = new Error('s3 listObjects failed')
      mockListObjects.mockRejectedValueOnce(scanError)
      mockReportError.mockImplementationOnce(() => {
        throw new Error('telemetry sink down')
      })

      const response = await POST(uploadRequest({ bytes: 4 }))
      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.quotaUnavailable',
      })
      expect(mockReportError).toHaveBeenCalledWith(scanError, {
        module: 'storage_s3',
        code: 'storage_s3.upload_quota_scan_failed',
      })
      expect(mockPutObject).not.toHaveBeenCalled()
    })

    it('enforces trailing-slash boundaries against sibling tenant and organization prefixes', async () => {
      process.env.OM_ATTACHMENT_TENANT_QUOTA_MB = '0.0001' // ~104 bytes
      const bucket = [
        { key: 'uploads/org_org-1/tenant_tenant-10/big.bin', size: 1000, lastModified: new Date() },
        { key: 'uploads/org_org-10/tenant_tenant-1/big.bin', size: 1000, lastModified: new Date() },
        { key: 'org_org-1/tenant_tenant-10/legacy-big.bin', size: 1000, lastModified: new Date() },
        { key: 'org_org-10/tenant_tenant-1/legacy-big.bin', size: 1000, lastModified: new Date() },
        { key: 'uploads/org_org-1/tenant_tenant-1/own.bin', size: 20, lastModified: new Date() },
      ]
      mockListObjects.mockImplementation(async (prefix: string) => ({
        // Include sibling tenant and org keys even if the driver were misbehaving to confirm defense in depth.
        files: prefix === 'uploads/org_org-1/tenant_tenant-1/'
          ? bucket.filter((item) => item.key.startsWith(prefix) || item.key.includes('tenant_tenant-10') || item.key.includes('org_org-10'))
          : bucket.filter((item) => item.key.startsWith(prefix)),
        truncated: false,
      }))

      const response = await POST(uploadRequest({ bytes: 10 }))

      expect(response.status).toBe(200)
      expect(mockListObjects.mock.calls.map(([prefix]) => prefix)).toEqual([
        'uploads/org_org-1/tenant_tenant-1/',
        'org_org-1/tenant_tenant-1/',
      ])
    })

    it('counts legacy unnamespaced tenant objects and avoids double-counting duplicate keys', async () => {
      process.env.OM_ATTACHMENT_TENANT_QUOTA_MB = '0.0001' // ~104 bytes
      mockListObjects.mockImplementation(async (prefix: string) => {
        if (prefix === 'uploads/org_org-1/tenant_tenant-1/') {
          return {
            files: [{ key: 'org_org-1/tenant_tenant-1/legacy.bin', size: 60, lastModified: new Date() }],
            truncated: false,
          }
        }
        if (prefix === 'org_org-1/tenant_tenant-1/') {
          return {
            files: [{ key: 'org_org-1/tenant_tenant-1/legacy.bin', size: 60, lastModified: new Date() }],
            truncated: false,
          }
        }
        return { files: [], truncated: false }
      })

      const allowed = await POST(uploadRequest({ bytes: 40 }))
      expect(allowed.status).toBe(200)

      mockPutObject.mockClear()
      mockListObjects.mockImplementation(async (prefix: string) => ({
        files: prefix === 'org_org-1/tenant_tenant-1/'
          ? [{ key: 'org_org-1/tenant_tenant-1/legacy.bin', size: 102, lastModified: new Date() }]
          : [],
        truncated: false,
      }))
      const blocked = await POST(uploadRequest({ bytes: 4 }))
      expect(blocked.status).toBe(413)
      expect(mockPutObject).not.toHaveBeenCalled()
    })

    it('handles configured pathPrefix without undercounting uploads or legacy keys and places new uploads under it', async () => {
      configuredPathPrefix = '/backups'
      process.env.OM_ATTACHMENT_TENANT_QUOTA_MB = '0.0001' // ~104 bytes
      const bucket = [
        { key: 'backups/uploads/org_org-1/tenant_tenant-1/existing.bin', size: 60, lastModified: new Date() },
        { key: 'backups/org_org-1/tenant_tenant-1/legacy.bin', size: 42, lastModified: new Date() },
        { key: 'backups/uploads/org_org-1/tenant_tenant-10/other.bin', size: 500, lastModified: new Date() },
      ]
      mockListObjects.mockImplementation(async (prefix: string) => ({
        files: bucket.filter((item) => item.key.startsWith(prefix)),
        truncated: false,
      }))

      const blocked = await POST(uploadRequest({ bytes: 4 }))
      expect(blocked.status).toBe(413)
      expect(mockListObjects.mock.calls.map(([prefix]) => prefix)).toEqual([
        'backups/uploads/org_org-1/tenant_tenant-1/',
        'backups/org_org-1/tenant_tenant-1/',
      ])
      expect(mockPutObject).not.toHaveBeenCalled()

      mockListObjects.mockClear()
      mockListObjects.mockResolvedValue({ files: [], truncated: false })
      const ok = await POST(uploadRequest({ bytes: 4 }))
      expect(ok.status).toBe(200)
      expect(mockPutObject.mock.calls[0]?.[0]).toMatch(/^backups\/uploads\/org_org-1\/tenant_tenant-1\//)
    })

    it('supports pathPrefix values containing org_/tenant_ segments and fails closed on invalid prefix or scope', async () => {
      configuredPathPrefix = 'org_ops/tenant_platform/'
      const ok = await POST(uploadRequest({ key: 'org_ops/tenant_platform/uploads/org_org-1/tenant_tenant-1/ok.txt' }))
      expect(ok.status).toBe(200)
      expect(mockListObjects.mock.calls.map(([prefix]) => prefix)).toEqual([
        'org_ops/tenant_platform/uploads/org_org-1/tenant_tenant-1/',
        'org_ops/tenant_platform/org_org-1/tenant_tenant-1/',
      ])

      configuredPathPrefix = '../bad'
      mockListObjects.mockClear()
      mockPutObject.mockClear()
      mockReportError.mockClear()
      const badPrefix = await POST(uploadRequest())
      expect(badPrefix.status).toBe(400)
      await expect(badPrefix.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.integrationNotConfigured',
      })
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'storage_s3',
        code: 'storage_s3.upload_path_prefix_invalid',
      })
      expect(mockListObjects).not.toHaveBeenCalled()
      expect(mockPutObject).not.toHaveBeenCalled()

      configuredPathPrefix = ''
      mockReportError.mockClear()
      mockGetAuthFromRequest.mockResolvedValueOnce({ tenantId: 'tenant-1/evil', orgId: 'org-1', sub: 'user-1' })
      const badScope = await POST(uploadRequest())
      expect(badScope.status).toBe(403)
      await expect(badScope.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.keyAccessDenied',
      })
      expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
        module: 'storage_s3',
        code: 'storage_s3.upload_prefix_scope_invalid',
      })
      expect(mockListObjects).not.toHaveBeenCalled()
      expect(mockPutObject).not.toHaveBeenCalled()
    })

    it('allows valid uploads-scoped key overrides and rejects overrides that could bypass quota', async () => {
      const allowed = await POST(uploadRequest({ key: 'uploads/org_org-1/tenant_tenant-1/sub/report.txt' }))
      expect(allowed.status).toBe(200)
      expect(mockPutObject).toHaveBeenCalledWith(
        'uploads/org_org-1/tenant_tenant-1/sub/report.txt',
        expect.any(Buffer),
        'text/plain',
      )

      const rejectedKeys = [
        'docs/org_org-1/tenant_tenant-1/bypass.txt',
        '/uploads/org_org-1/tenant_tenant-1/leading-slash.txt',
        'uploads/org_org-1/tenant_tenant-1/../tenant_tenant-2/traversal.txt',
        'uploads/org_org-1/tenant_tenant-1/./dot.txt',
        'uploads/org_org-1/tenant_tenant-1\\backslash.txt',
        'uploads/org_org-1/tenant_tenant-1/',
        'uploads/org_org-1/tenant_tenant-10/sibling.txt',
      ]
      for (const key of rejectedKeys) {
        mockListObjects.mockClear()
        mockPutObject.mockClear()
        const response = await POST(uploadRequest({ key }))
        expect(response.status).toBe(403)
        await expect(response.json()).resolves.toEqual({
          error: 'translated:storage_s3.errors.keyOverrideAccessDenied',
        })
        expect(mockListObjects).not.toHaveBeenCalled()
        expect(mockPutObject).not.toHaveBeenCalled()
      }

      configuredPathPrefix = 'backups/'
      mockListObjects.mockClear()
      mockPutObject.mockClear()
      const missingPrefix = await POST(uploadRequest({ key: 'uploads/org_org-1/tenant_tenant-1/no-pfx.txt' }))
      expect(missingPrefix.status).toBe(403)
      expect(mockListObjects).not.toHaveBeenCalled()
      expect(mockPutObject).not.toHaveBeenCalled()

      const withPrefix = await POST(uploadRequest({ key: 'backups/uploads/org_org-1/tenant_tenant-1/ok.txt' }))
      expect(withPrefix.status).toBe(200)
      expect(mockPutObject).toHaveBeenCalledWith(
        'backups/uploads/org_org-1/tenant_tenant-1/ok.txt',
        expect.any(Buffer),
        'text/plain',
      )
    })
  })

  it('refuses key overrides targeting reserved system partitions (#13882)', async () => {
    for (const key of [
      'data_exit/org_org-1/tenant_tenant-1/fake-export.zip',
      'prod/data_exit/org_org-1/tenant_tenant-1/fake-export.zip',
      'formLogos/org_org-1/tenant_tenant-1/logo.png',
    ]) {
      const form = new FormData()
      form.set('file', new File([new TextEncoder().encode('safe')], 'safe.txt', { type: 'text/plain' }))
      form.set('key', key)
      const response = await POST(
        new Request('http://example.test/api/storage-providers/s3/upload', { method: 'POST', body: form }),
      )

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.reservedPartitionDenied',
      })
    }
    expect(mockResolveCredentials).not.toHaveBeenCalled()
    expect(mockPutObject).not.toHaveBeenCalled()
  })
})
