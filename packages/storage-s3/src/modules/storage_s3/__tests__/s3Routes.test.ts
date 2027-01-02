/** @jest-environment node */

const mockGetAuthFromRequest = jest.fn()
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId: string } }) => auth.orgId,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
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
const mockClaimPendingByUploadTokenHash = jest.fn()
let quotaServiceRegistered = false
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'integrationCredentialsService') {
        return { resolve: mockResolveCredentials }
      }
      if (quotaServiceRegistered && name === 'attachmentQuotaService') {
        return {
          reserve: (...args: unknown[]) => mockReserve(...args),
          reconcileStandaloneObjects: (...args: unknown[]) => mockReconcileStandaloneObjects(...args),
          release: (...args: unknown[]) => mockRelease(...args),
          claimPendingByUploadTokenHash: (...args: unknown[]) => mockClaimPendingByUploadTokenHash(...args),
        }
      }
      if (quotaServiceRegistered && name === 'storageS3QuotaRecoveryScheduler') {
        return jest.fn()
      }
      if (name === 'attachmentRawObjectGuard') return null
      throw new Error(`Unexpected dependency: ${name}`)
    },
  })),
}))

const mockRead = jest.fn()
const mockDelete = jest.fn()
const mockGetSignedUrl = jest.fn()
const mockListObjects = jest.fn()
jest.mock('../lib/s3-driver', () => ({
  S3StorageDriver: jest.fn().mockImplementation(() => ({
    read: (...args: unknown[]) => mockRead(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
    getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...args),
    listObjects: (...args: unknown[]) => mockListObjects(...args),
  })),
}))

import { DELETE } from '../api/delete/storage-providers/s3/delete'
import { GET } from '../api/get/storage-providers/s3/download'
import { POST } from '../api/post/storage-providers/s3/signed-url'
import { PUT as PUT_SIGNED_UPLOAD } from '../api/put/storage-providers/s3/signed-upload/[token]'

const AUTH = { tenantId: 'tenant-1', orgId: 'org-1', sub: 'user-1' }
const SHARED_KEY = 'docs/org_shared/tenant_shared/shared.txt'
const FOREIGN_KEY = 'docs/org_other/tenant_tenant-1/private.txt'
const NESTED_FOREIGN_KEY = 'docs/org_other/tenant_tenant-1/org_org-1/tenant_tenant-1/private.txt'

function jsonRequest(body: unknown): Request {
  return new Request('http://example.test/api/storage-providers/s3', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('storage_s3 standalone route key scope', () => {
  beforeEach(() => {
    mockGetAuthFromRequest.mockResolvedValue(AUTH)
    mockResolveCredentials.mockResolvedValue({
      bucket: 'test-bucket',
      region: 'eu-central-1',
      accessKeyId: 'tenant-key',
      secretAccessKey: 'tenant-secret',
    })
    mockRead.mockReset()
    mockDelete.mockReset()
    mockGetSignedUrl.mockReset()
    mockReserve.mockReset()
    mockRelease.mockReset()
    mockRelease.mockResolvedValue(undefined)
    mockClaimPendingByUploadTokenHash.mockReset()
    mockReconcileStandaloneObjects.mockReset()
    mockReconcileStandaloneObjects.mockResolvedValue(undefined)
    mockListObjects.mockResolvedValue({ files: [], truncated: false })
    quotaServiceRegistered = false
  })

  it('downloads shared namespace objects for an authorized storage manager', async () => {
    mockRead.mockResolvedValueOnce({
      buffer: Buffer.from('shared-bytes'),
      contentType: 'text/plain',
    })

    const response = await GET(
      new Request(`http://example.test/api/storage-providers/s3/download?key=${encodeURIComponent(SHARED_KEY)}`),
    )

    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe('shared-bytes')
    expect(mockRead).toHaveBeenCalledWith('', SHARED_KEY)
  })

  it('generates signed URLs for shared namespace objects', async () => {
    mockGetSignedUrl.mockResolvedValueOnce('https://s3.example.test/shared?sig=abc')

    const response = await POST(jsonRequest({
      key: SHARED_KEY,
      operation: 'download',
      expiresIn: 600,
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      url: 'https://s3.example.test/shared?sig=abc',
    })
    expect(mockGetSignedUrl).toHaveBeenCalledWith(SHARED_KEY, 'download', 600, undefined)
  })

  it('keeps shared namespace keys unavailable for signed upload URLs', async () => {
    const response = await POST(jsonRequest({
      key: SHARED_KEY,
      operation: 'upload',
      expiresIn: 600,
    }))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'translated:storage_s3.errors.keyAccessDenied',
    })
    expect(mockGetSignedUrl).not.toHaveBeenCalled()
  })

  // Regression guards for the quota-admission responses #4076 shipped unlocalized
  // (#4926, #4995, #5000 — the same shape three times). This suite mocks
  // `resolveTranslations`, so a localized body reads `translated:<key>` while a
  // hardcoded English string does not, which is what lets the guard live next to
  // the route instead of only in the app-level consumer suite one layer up.
  describe('signed upload URL quota-admission responses', () => {
    const OWN_KEY = 'docs/org_org-1/tenant_tenant-1/mine.txt'

    function uploadRequest(): Request {
      return jsonRequest({ key: OWN_KEY, operation: 'upload', expiresIn: 600 })
    }

    it('localizes the missing quota service response', async () => {
      const response = await POST(uploadRequest())

      expect(response.status).toBe(500)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.quotaUnavailable',
      })
      expect(mockReserve).not.toHaveBeenCalled()
    })

    it('localizes the exceeded tenant quota response', async () => {
      quotaServiceRegistered = true
      mockReserve.mockRejectedValueOnce(Object.assign(new Error('quota'), { code: 'quota_exceeded' }))

      const response = await POST(uploadRequest())

      expect(response.status).toBe(413)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.quotaExceeded',
      })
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

  it('localizes invalid delete payload errors', async () => {
    const response = await DELETE(new Request('http://example.test/api/storage-providers/s3/delete', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'translated:storage_s3.errors.invalidPayload',
    })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('deletes shared namespace objects for an authorized storage manager', async () => {
    mockDelete.mockResolvedValueOnce(undefined)

    const response = await DELETE(new Request('http://example.test/api/storage-providers/s3/delete', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: SHARED_KEY }),
    }))

    expect(response.status).toBe(204)
    expect(mockDelete).toHaveBeenCalledWith('', SHARED_KEY)
  })

  it('keeps rejecting keys scoped to another organization or tenant', async () => {
    for (const key of [FOREIGN_KEY, NESTED_FOREIGN_KEY]) {
      const response = await GET(
        new Request(`http://example.test/api/storage-providers/s3/download?key=${encodeURIComponent(key)}`),
      )

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.keyAccessDenied',
      })
    }
    expect(mockRead).not.toHaveBeenCalled()
  })

  describe('reserved system partition refusal (#13882)', () => {
    const reservedKeys = [
      'data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'DATA_EXIT/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'prod/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'public/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'org_fake/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'org_org-1/tenant_tenant-1/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'env/org_org-1/tenant_tenant-1/data_exit/org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'prod/data_exit/ org_org-1/tenant_tenant-1/data-exit-run-1.zip',
      'formLogos/org_org-1/tenant_tenant-1/logo.png',
      'formLogos/org_shared/tenant_shared/logo.png',
      'formlogos/org_org-1/tenant_tenant-1/logo.png',
    ]

    it('refuses downloading reserved partition keys before touching S3', async () => {
      for (const key of reservedKeys) {
        const response = await GET(
          new Request(`http://example.test/api/storage-providers/s3/download?key=${encodeURIComponent(key)}`),
        )
        expect(response.status).toBe(403)
        await expect(response.json()).resolves.toEqual({
          error: 'translated:storage_s3.errors.reservedPartitionDenied',
        })
      }
      expect(mockRead).not.toHaveBeenCalled()
    })

    it('refuses deleting reserved partition keys before touching S3', async () => {
      for (const key of reservedKeys) {
        const response = await DELETE(
          new Request('http://example.test/api/storage-providers/s3/delete', {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key }),
          }),
        )
        expect(response.status).toBe(403)
        await expect(response.json()).resolves.toEqual({
          error: 'translated:storage_s3.errors.reservedPartitionDenied',
        })
      }
      expect(mockDelete).not.toHaveBeenCalled()
    })

    it('refuses signing download and upload URLs for reserved partition keys', async () => {
      quotaServiceRegistered = true
      for (const key of reservedKeys) {
        for (const operation of ['download', 'upload'] as const) {
          const response = await POST(jsonRequest({ key, operation, expiresIn: 600 }))
          expect(response.status).toBe(403)
          await expect(response.json()).resolves.toEqual({
            error: 'translated:storage_s3.errors.reservedPartitionDenied',
          })
        }
      }
      expect(mockGetSignedUrl).not.toHaveBeenCalled()
      expect(mockReserve).not.toHaveBeenCalled()
    })

    it('refuses signed-upload completion and releases quota when a reservation targets a reserved partition', async () => {
      quotaServiceRegistered = true
      mockClaimPendingByUploadTokenHash.mockResolvedValueOnce({
        id: 'res-s3-reserved',
        tenantId: AUTH.tenantId,
        organizationId: AUTH.orgId,
        reservedBytes: 64,
        actualBytes: null,
        status: 'storing',
        source: 'storage_s3_signed',
        storageDriver: 's3',
        partitionCode: 'data_exit',
        storagePath: 'data_exit/org_org-1/tenant_tenant-1/archive.zip',
        leaseToken: 'lease-s3-reserved',
        uploadTokenHash: 'hash',
        expiresAt: new Date(Date.now() + 60_000),
      })

      const response = await PUT_SIGNED_UPLOAD(
        new Request('http://example.test/api/storage-providers/s3/signed-upload/tok', {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: Buffer.from('blocked'),
        }),
        { params: { token: 'tok' } },
      )
      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({
        error: 'translated:storage_s3.errors.reservedPartitionDenied',
      })
      expect(mockRelease).toHaveBeenCalledWith('res-s3-reserved', 'lease-s3-reserved')
    })
  })
})
