/** @jest-environment node */

jest.mock('../lib/s3-driver', () => ({
  S3StorageDriver: jest.fn().mockImplementation(() => ({
    listObjects: jest.fn(async () => ({ files: [], truncated: false })),
    getBucket: () => 'bucket',
  })),
}))

const mockQuotaService = {
  reconcileStandaloneObjects: jest.fn(async () => {}),
  reserve: jest.fn(async () => ({ id: 'reservation-1', leaseToken: 'lease-1', expiresAt: new Date(Date.now() + 60_000) })),
  release: jest.fn(async () => {}),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'integrationCredentialsService') {
        return {
          resolve: async () => ({
            bucket: 'bucket',
            region: 'us-east-1',
            accessKeyId: 'tenant-key',
            secretAccessKey: 'tenant-secret',
          }),
        }
      }
      if (key === 'attachmentQuotaService') return mockQuotaService
      if (key === 'storageS3QuotaRecoveryScheduler') return async () => {}
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId: string } }) => auth.orgId,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ tenantId: 'tenant-1', orgId: 'org-1', sub: 'user-1' })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ t: (key: string) => key })),
}))

import { matchRoutePattern } from '@open-mercato/shared/modules/registry'
import { POST, openApi } from '../api/post/storage-providers/s3/signed-url'
import { metadata } from '../api/put/storage-providers/s3/signed-upload/[token]'
import { createStorageService } from '../lib/storage-service'

const key = 'uploads/org_org-1/tenant_tenant-1/safe.pdf'

function matchUploadUrl(url: string) {
  const { pathname } = new URL(url, 'http://localhost')
  expect(pathname.startsWith('/api/')).toBe(true)
  return matchRoutePattern(metadata.path, pathname.slice('/api'.length))
}

describe('storage_s3 signed upload routing (#11678)', () => {
  it('captures the token from the request path', () => {
    expect(matchRoutePattern(metadata.path, '/storage-providers/s3/signed-upload/abc123')).toEqual({ token: 'abc123' })
  })

  it('routes the URL issued by the signed-url endpoint to the upload handler', async () => {
    const response = await POST(new Request('http://localhost/api/storage-providers/s3/signed-url', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, operation: 'upload', contentType: 'application/pdf', size: 3 }),
    }))
    const { url } = (await response.json()) as { url: string }

    expect(url.startsWith('http://localhost/api/storage-providers/s3/signed-upload/')).toBe(true)
    expect(matchUploadUrl(url)).toEqual({ token: url.split('/').pop() })
  })

  it('routes the URL issued by the storage service to the upload handler', async () => {
    const service = createStorageService({
      bucket: 'bucket',
      region: 'us-east-1',
      quotaService: mockQuotaService as never,
      quotaRecoveryScheduler: async () => {},
    })
    const { url } = await service.getSignedUrl({
      key,
      operation: 'upload',
      size: 3,
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    })

    expect(url.startsWith('/api/storage-providers/s3/signed-upload/')).toBe(true)
    expect(matchUploadUrl(url)).toEqual({ token: url.split('/').pop() })
  })

  it('documents the one-time upload proxy route in OpenAPI metadata', () => {
    expect(openApi.methods?.POST?.description).toContain('/api/storage-providers/s3/signed-upload/{token}')
    expect(openApi.methods?.POST?.description).not.toContain('directly upload or download a file from S3')
  })
})
