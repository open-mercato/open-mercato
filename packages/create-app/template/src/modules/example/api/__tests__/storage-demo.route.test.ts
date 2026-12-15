/** @jest-environment node */

import { StorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import type { ScopedStorageClient, StorageProviderService } from '@open-mercato/shared/lib/storage/storage-service'

const mockGetAuthFromRequest = jest.fn()
const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockGetStorageProviderCatalogAsync = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    mockResolveAuthorizedOrganizationIdForRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/storage/storage-host', () => ({
  getStorageProviderCatalogAsync: (...args: unknown[]) => mockGetStorageProviderCatalogAsync(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { DELETE, EXAMPLE_STORAGE_NAMESPACE, GET, POST } from '../storage-demo/route'

const AUTH = {
  sub: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  orgId: '33333333-3333-4333-8333-333333333333',
  isSuperAdmin: false,
}

function makeClient(): jest.Mocked<ScopedStorageClient> {
  return {
    providerKey: 'local',
    providerId: 'open-mercato/local',
    capabilities: {
      streamingUpload: true,
      streamingDownload: true,
      conditionalCreateOnly: true,
      signedUrls: false,
      listObjects: true,
      pendingUploadCleanup: true,
    },
    putObject: jest.fn(),
    putStream: jest.fn(),
    getObject: jest.fn(),
    getStream: jest.fn(),
    toLocalPath: jest.fn(),
    deleteObject: jest.fn(),
    deletePendingUpload: jest.fn(),
    listObjects: jest.fn(),
    getPublicUrl: jest.fn(),
    getSignedUrl: jest.fn(),
    probe: jest.fn(),
  }
}

function makeStorageService(client: ScopedStorageClient): jest.Mocked<StorageProviderService> {
  return {
    listProviders: jest.fn(() => [
      {
        id: 'open-mercato/local',
        driverKey: 'local',
        labelKey: 'attachments.storage.drivers.local',
        defaultLabel: 'Local filesystem',
        mode: 'local',
        edition: 'oss',
        status: 'ready',
        capabilities: client.capabilities,
        credentialModes: ['none'],
        configFields: [],
        missingEnv: [],
      },
    ]),
    getProvider: jest.fn(() => null),
    getDefaultProviderKey: jest.fn(() => 'local'),
    forDefault: jest.fn(async () => client),
    forProvider: jest.fn(async () => client),
    forPartition: jest.fn(async () => client),
    forObject: jest.fn(async () => client),
  }
}

describe('example storage-demo route', () => {
  let client: jest.Mocked<ScopedStorageClient>
  let storageService: jest.Mocked<StorageProviderService>

  beforeEach(() => {
    jest.clearAllMocks()
    client = makeClient()
    storageService = makeStorageService(client)
    mockGetAuthFromRequest.mockResolvedValue(AUTH)
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue(AUTH.orgId)
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'storageProviderService') return storageService
        throw new Error(`Unexpected DI token ${token}`)
      },
    })
    mockGetStorageProviderCatalogAsync.mockResolvedValue([])
  })

  it('rejects unauthenticated requests with 401', async () => {
    mockGetAuthFromRequest.mockResolvedValue(null)
    const response = await GET(new Request('http://localhost/api/example/storage-demo'))
    expect(response.status).toBe(401)
  })

  it('lists providers and scoped objects on GET', async () => {
    client.listObjects.mockResolvedValue({
      files: [
        {
          key: `${EXAMPLE_STORAGE_NAMESPACE}/org_${AUTH.orgId}/tenant_${AUTH.tenantId}/1700_abc_note.txt`,
          size: 12,
          lastModified: new Date('2026-12-14T12:00:00.000Z'),
        },
      ],
      truncated: false,
    })

    const response = await GET(new Request('http://localhost/api/example/storage-demo'))
    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload.namespace).toBe(EXAMPLE_STORAGE_NAMESPACE)
    expect(payload.defaultProviderKey).toBe('local')
    expect(payload.providers).toHaveLength(1)
    expect(payload.files).toHaveLength(1)
    expect(client.listObjects).toHaveBeenCalledWith({
      namespace: EXAMPLE_STORAGE_NAMESPACE,
      maxKeys: 50,
    })
  })

  it('previews a public object and includes its publicUrl on GET ?key=...', async () => {
    const publicKey = `public/${EXAMPLE_STORAGE_NAMESPACE}/org_${AUTH.orgId}/tenant_${AUTH.tenantId}/1700_abc_hello.txt`
    client.getObject.mockResolvedValue({
      buffer: Buffer.from('Hello public storage', 'utf8'),
      contentType: 'text/plain; charset=utf-8',
    })
    client.getPublicUrl.mockReturnValue({
      url: '/api/storage-providers/public/tok123/hello.txt',
      mode: 'app',
    })

    const response = await GET(
      new Request(`http://localhost/api/example/storage-demo?provider=local&key=${encodeURIComponent(publicKey)}`),
    )
    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload.visibility).toBe('public')
    expect(payload.content).toBe('Hello public storage')
    expect(payload.publicUrl).toBe('/api/storage-providers/public/tok123/hello.txt')
  })

  it('stores a public object through storageProviderService on POST', async () => {
    const storedKey = `public/${EXAMPLE_STORAGE_NAMESPACE}/org_${AUTH.orgId}/tenant_${AUTH.tenantId}/1700_abc_demo.txt`
    client.putObject.mockResolvedValue({
      providerKey: 'local',
      providerId: 'open-mercato/local',
      key: storedKey,
      namespace: EXAMPLE_STORAGE_NAMESPACE,
      fileName: 'demo.txt',
      size: 11,
      contentType: 'text/plain; charset=utf-8',
      visibility: 'public',
      downloadUrl: `/api/storage-providers/local/objects/download?key=${encodeURIComponent(storedKey)}`,
      publicUrl: '/api/storage-providers/public/tok123/demo.txt',
    })

    const response = await POST(
      new Request('http://localhost/api/example/storage-demo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'store',
          fileName: 'demo.txt',
          content: 'Hello world',
          visibility: 'public',
        }),
      }),
    )

    expect(response.status).toBe(201)
    expect(storageService.forDefault).toHaveBeenCalledWith({
      scope: { tenantId: AUTH.tenantId, organizationId: AUTH.orgId },
      namespace: EXAMPLE_STORAGE_NAMESPACE,
      isSuperAdmin: false,
    })
    expect(client.putObject).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: EXAMPLE_STORAGE_NAMESPACE,
        fileName: 'demo.txt',
        visibility: 'public',
        contentType: 'text/plain; charset=utf-8',
      }),
    )
    const payload = await response.json()
    expect(payload.item.publicUrl).toBe('/api/storage-providers/public/tok123/demo.txt')
  })

  it('rejects unsupported file extensions and empty content on POST', async () => {
    const badExt = await POST(
      new Request('http://localhost/api/example/storage-demo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'payload.html', content: '<script>x</script>' }),
      }),
    )
    expect(badExt.status).toBe(400)
    expect(client.putObject).not.toHaveBeenCalled()

    const empty = await POST(
      new Request('http://localhost/api/example/storage-demo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'empty.txt', content: '' }),
      }),
    )
    expect(empty.status).toBe(400)
  })

  it('probes the selected storage provider on POST { action: "probe" }', async () => {
    client.probe.mockResolvedValue({ ok: true })
    const response = await POST(
      new Request('http://localhost/api/example/storage-demo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'probe', providerKey: 'local' }),
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ providerKey: 'local', ok: true })
  })

  it('maps edition_unavailable to 503 and scope_violation to 403', async () => {
    storageService.forProvider.mockRejectedValueOnce(
      new StorageDriverError('edition_unavailable', 'Enterprise required'),
    )
    const enterpriseRes = await POST(
      new Request('http://localhost/api/example/storage-demo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'probe', providerKey: 'cloudflare-r2' }),
      }),
    )
    expect(enterpriseRes.status).toBe(503)

    client.deleteObject.mockRejectedValueOnce(new StorageDriverError('scope_violation', 'Cross-tenant'))
    const scopeRes = await DELETE(
      new Request('http://localhost/api/example/storage-demo', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'example-demo/org_other/tenant_other/secret.txt' }),
      }),
    )
    expect(scopeRes.status).toBe(403)
  })

  it('returns 503 when storageProviderService is not registered in DI', async () => {
    mockCreateRequestContainer.mockResolvedValueOnce({
      hasRegistration: () => false,
      resolve: jest.fn(),
    })
    const response = await GET(new Request('http://localhost/api/example/storage-demo'))
    expect(response.status).toBe(503)
  })

  it('deletes a scoped object on DELETE', async () => {
    const key = `${EXAMPLE_STORAGE_NAMESPACE}/org_${AUTH.orgId}/tenant_${AUTH.tenantId}/1700_abc_demo.txt`
    client.deleteObject.mockResolvedValue(undefined)
    const response = await DELETE(
      new Request('http://localhost/api/example/storage-demo', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerKey: 'local', key }),
      }),
    )
    expect(response.status).toBe(200)
    expect(client.deleteObject).toHaveBeenCalledWith({
      namespace: EXAMPLE_STORAGE_NAMESPACE,
      key,
    })
  })

  describe('DELETE optimistic version check', () => {
    const key = `${EXAMPLE_STORAGE_NAMESPACE}/org_${AUTH.orgId}/tenant_${AUTH.tenantId}/1700_abc_demo.txt`
    const currentVersion = '2026-12-14T12:00:00.000Z'

    function deleteWithVersion(expectedVersion: string) {
      return DELETE(
        new Request('http://localhost/api/example/storage-demo', {
          method: 'DELETE',
          headers: {
            'content-type': 'application/json',
            'x-om-ext-optimistic-lock-expected-updated-at': expectedVersion,
          },
          body: JSON.stringify({ providerKey: 'local', key }),
        }),
      )
    }

    beforeEach(() => {
      client.deleteObject.mockResolvedValue(undefined)
      client.listObjects.mockResolvedValue({
        files: [{ key, size: 12, lastModified: new Date(currentVersion) }],
        truncated: false,
      })
    })

    it('rejects a stale version with 409 and keeps the object', async () => {
      const response = await deleteWithVersion('2026-12-14T11:59:00.000Z')
      expect(response.status).toBe(409)
      const payload = await response.json()
      expect(payload).toMatchObject({
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: currentVersion,
        expectedUpdatedAt: '2026-12-14T11:59:00.000Z',
      })
      expect(client.listObjects).toHaveBeenCalledWith({
        namespace: EXAMPLE_STORAGE_NAMESPACE,
        prefix: '1700_abc_demo.txt',
        maxKeys: 1000,
      })
      expect(client.deleteObject).not.toHaveBeenCalled()
    })

    it('deletes when the expected version matches the current object', async () => {
      const response = await deleteWithVersion(currentVersion)
      expect(response.status).toBe(200)
      expect(client.deleteObject).toHaveBeenCalledWith({ namespace: EXAMPLE_STORAGE_NAMESPACE, key })
    })

    it('skips the check when the provider cannot list objects', async () => {
      storageService.forProvider.mockResolvedValue({ ...client, capabilities: { ...client.capabilities, listObjects: false } })
      const response = await deleteWithVersion('2026-12-14T11:59:00.000Z')
      expect(response.status).toBe(200)
      expect(client.listObjects).not.toHaveBeenCalled()
      expect(client.deleteObject).toHaveBeenCalledWith({ namespace: EXAMPLE_STORAGE_NAMESPACE, key })
    })
  })
})
