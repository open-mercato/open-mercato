/** @jest-environment node */

import { Readable } from 'node:stream'
import {
  StorageDriverError,
  defineStorageDriver,
  defineStorageProviderRegistration,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
  type StorageDriverInstance,
} from '../storage-driver'
import { resetStorageHostForTests } from '../storage-host'
import {
  createStorageProviderService,
  isPublicStorageKey,
  verifyStoragePublicToken,
} from '../storage-service'

function createInMemoryDriver(opts: { key: string; providerId: string; signedUrls: boolean }): StorageDriverInstance {
  const store = new Map<string, { buffer: Buffer; contentType?: string }>()
  return {
    key: opts.key,
    providerId: opts.providerId,
    capabilities: {
      streamingUpload: true,
      streamingDownload: true,
      conditionalCreateOnly: true,
      signedUrls: opts.signedUrls,
      listObjects: true,
      pendingUploadCleanup: true,
    },
    prepareStoragePath: ({ orgId, tenantId, fileName }) => `org_${orgId}/tenant_${tenantId}/${fileName}`,
    async store({ storagePath, buffer, contentType, fileName }) {
      const key = storagePath ?? fileName
      if (store.has(key)) throw new StorageDriverError('object_already_exists', 'Already exists')
      store.set(key, { buffer: Buffer.from(buffer), contentType })
      return { storagePath: key }
    },
    async storeStream({ storagePath, stream, contentType, fileName }) {
      const chunks: Buffer[] = []
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const key = storagePath ?? fileName
      if (store.has(key)) throw new StorageDriverError('object_already_exists', 'Already exists')
      store.set(key, { buffer: Buffer.concat(chunks), contentType })
      return { storagePath: key }
    },
    async read(_pc, key) {
      const item = store.get(key)
      if (!item) throw new StorageDriverError('object_not_found', 'Missing')
      return item
    },
    async readStream(_pc, key) {
      const item = store.get(key)
      if (!item) throw new StorageDriverError('object_not_found', 'Missing')
      return Readable.from(item.buffer)
    },
    async delete(_pc, key) {
      store.delete(key)
    },
    async deleteStrict(_pc, key) {
      store.delete(key)
    },
    async toLocalPath(_pc, key) {
      if (!store.has(key)) throw new StorageDriverError('object_not_found', 'Missing')
      return { filePath: `/tmp/${key}`, cleanup: async () => undefined }
    },
    async listObjects({ prefix }) {
      const files = [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => ({ key: k, size: v.buffer.length, lastModified: new Date() }))
      return { files, truncated: false }
    },
    ...(opts.signedUrls
      ? {
          async getSignedUrl({ storagePath, operation }) {
            return `https://signed.example/${operation}/${encodeURIComponent(storagePath)}`
          },
        }
      : {}),
    async probe() {
      return { ok: true }
    },
  }
}

describe('storage-service (storageProviderService & ScopedStorageClient)', () => {
  const scopeA = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
  const scopeB = { tenantId: '33333333-3333-4333-8333-333333333333', organizationId: '44444444-4444-4444-8444-444444444444' }
  const baseEnv = { STORAGE_PUBLIC_URL_SECRET: 'test-public-signing-secret-at-least-32-chars' }

  beforeEach(() => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()

    const localDriver = createInMemoryDriver({ key: 'local', providerId: 'open-mercato/local', signedUrls: false })
    const localReg = defineStorageProviderRegistration({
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
      load: async () =>
        defineStorageDriver({
          contractVersion: 1,
          id: 'open-mercato/local',
          driverKey: 'local',
          mode: 'local',
          edition: 'oss',
          capabilities: localDriver.capabilities,
          settingsSchema: { safeParse: (v) => ({ success: true, data: v }) },
          configSchema: { safeParse: (v) => ({ success: true, data: v as Record<string, unknown> }) },
          validateConfig: () => true,
          create: () => localDriver,
        }),
    })
    registerStorageProviderManifest([localReg])
  })

  it('rejects partial scopes fail-closed', async () => {
    const svc = createStorageProviderService({ env: baseEnv })
    await expect(
      svc.forDefault({ scope: { tenantId: scopeA.tenantId, organizationId: '' } }),
    ).rejects.toMatchObject({ code: 'scope_violation' })
    await expect(
      svc.forDefault({ scope: { tenantId: '', organizationId: scopeA.organizationId } }),
    ).rejects.toMatchObject({ code: 'scope_violation' })
  })

  it('fails closed when OM_DEFAULT_STORAGE_PROVIDER points to an unregistered provider (never falls back to local)', async () => {
    const svc = createStorageProviderService({
      env: { ...baseEnv, OM_DEFAULT_STORAGE_PROVIDER: 'cloudflare-r2' },
    })
    expect(svc.getDefaultProviderKey()).toBe('cloudflare-r2')
    await expect(svc.forDefault({ scope: scopeA })).rejects.toMatchObject({
      code: 'not_registered',
    })
  })

  it('stores private objects without publicUrl and enforces tenant isolation before driver I/O', async () => {
    const svc = createStorageProviderService({ env: baseEnv })
    const clientA = await svc.forDefault({ scope: scopeA })
    const clientB = await svc.forDefault({ scope: scopeB })

    const uploaded = await clientA.putObject({
      namespace: 'invoices',
      fileName: 'inv-001.pdf',
      buffer: Buffer.from('%PDF-1.7'),
      contentType: 'application/pdf',
    })
    expect(uploaded.visibility).toBe('private')
    expect(uploaded.publicUrl).toBeUndefined()
    expect(uploaded.downloadUrl).toContain('/api/storage-providers/local/objects/download?key=')
    expect(isPublicStorageKey(uploaded.key)).toBe(false)

    // Same tenant reads cleanly
    const readA = await clientA.getObject({ key: uploaded.key })
    expect(readA.buffer.toString('utf8')).toBe('%PDF-1.7')

    // Requesting public URL for private object fails closed
    expect(() => clientA.getPublicUrl({ key: uploaded.key })).toThrow(StorageDriverError)

    // Cross-tenant read and delete fail closed with scope_violation
    await expect(clientB.getObject({ key: uploaded.key })).rejects.toMatchObject({ code: 'scope_violation' })
    await expect(clientB.deleteObject({ key: uploaded.key })).rejects.toMatchObject({ code: 'scope_violation' })

    // Capability unsupported on local signed URL
    await expect(clientA.getSignedUrl({ key: uploaded.key, operation: 'download' })).rejects.toMatchObject({
      code: 'capability_unsupported',
    })
  })

  it('uploads public objects with verified HMAC publicUrl (zero raw tenant/org in URL) and rejects tampered/expired tokens', async () => {
    const svc = createStorageProviderService({ env: baseEnv })
    const clientA = await svc.forDefault({ scope: scopeA })

    const banner = await clientA.putObject({
      namespace: 'banners',
      fileName: 'hero.webp',
      buffer: Buffer.from('WEBP_BYTES'),
      contentType: 'image/webp',
      visibility: 'public',
    })
    expect(banner.visibility).toBe('public')
    expect(banner.publicUrl).toBeDefined()
    expect(banner.publicUrl).toMatch(/^\/api\/storage-providers\/public\/[^/]+\/hero\.webp$/)
    expect(banner.publicUrl).not.toContain(scopeA.tenantId)
    expect(banner.publicUrl).not.toContain(scopeA.organizationId)
    expect(isPublicStorageKey(banner.key)).toBe(true)

    const token = banner.publicUrl!.split('/')[4]!
    const verified = verifyStoragePublicToken(token, baseEnv)
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.payload.p).toBe('local')
      expect(verified.payload.k).toBe(banner.key)
      expect(verified.payload.t).toBe(scopeA.tenantId)
      expect(verified.payload.o).toBe(scopeA.organizationId)
    }

    // Tampered token fails closed
    const tampered = `${token.slice(0, -4)}AAAA`
    expect(verifyStoragePublicToken(tampered, baseEnv)).toEqual({ ok: false, reason: 'invalid' })

    // Expired token fails closed
    const timedLink = clientA.getPublicUrl({ key: banner.key, expiresInSeconds: 60 })
    const timedToken = timedLink.url.split('/')[4]!
    expect(verifyStoragePublicToken(timedToken, baseEnv, Date.now() + 120_000)).toEqual({
      ok: false,
      reason: 'expired',
    })
  })

  it('supports optional deployment-env CDN override via OM_STORAGE_<PROVIDER>_PUBLIC_BASE_URL', async () => {
    const envWithCdn = {
      ...baseEnv,
      OM_STORAGE_LOCAL_PUBLIC_BASE_URL: 'https://cdn.acme.example/assets/',
    }
    const svc = createStorageProviderService({ env: envWithCdn })
    const client = await svc.forDefault({ scope: scopeA })

    const banner = await client.putObject({
      namespace: 'banners',
      fileName: 'logo.png',
      buffer: Buffer.from('PNG'),
      visibility: 'public',
    })
    expect(banner.publicUrl).toMatch(/^https:\/\/cdn\.acme\.example\/assets\/public\/banners\//)

    const appLink = client.getPublicUrl({ key: banner.key, mode: 'app' })
    expect(appLink.mode).toBe('app')
    expect(appLink.url).toMatch(/^\/api\/storage-providers\/public\//)
  })

  it('rejects private upload into public/ prefix, fails closed before write if signing secret is missing, and never deletes colliding objects on object_already_exists', async () => {
    const svc = createStorageProviderService({ env: baseEnv })
    const client = await svc.forDefault({ scope: scopeA })

    await expect(
      client.putObject({
        namespace: 'docs',
        key: `public/docs/org_${scopeA.organizationId}/tenant_${scopeA.tenantId}/leak.txt`,
        fileName: 'leak.txt',
        buffer: Buffer.from('secret'),
        visibility: 'private',
      }),
    ).rejects.toMatchObject({ code: 'scope_violation' })

    // Missing signing secret must fail BEFORE storing any bytes
    const svcNoSecret = createStorageProviderService({ env: {} })
    const clientNoSecret = await svcNoSecret.forDefault({ scope: scopeA })
    const unstoredKey = `public/banners/org_${scopeA.organizationId}/tenant_${scopeA.tenantId}/never-written.txt`
    await expect(
      clientNoSecret.putObject({
        namespace: 'banners',
        key: unstoredKey,
        fileName: 'never-written.txt',
        buffer: Buffer.from('should-not-persist'),
        visibility: 'public',
      }),
    ).rejects.toMatchObject({ code: 'invalid_settings' })
    await expect(
      clientNoSecret.getObject({ key: unstoredKey }),
    ).rejects.toMatchObject({ code: 'object_not_found' })

    // Pre-populate an object and force a conditional collision — original object MUST survive
    const existing = await client.putObject({
      namespace: 'docs',
      fileName: 'keep.txt',
      buffer: Buffer.from('original-bytes'),
    })
    await expect(
      client.putObject({
        namespace: 'docs',
        key: existing.key,
        fileName: 'keep.txt',
        buffer: Buffer.from('attacker-overwrite'),
      }),
    ).rejects.toMatchObject({ code: 'object_already_exists' })

    const stillIntact = await client.getObject({ key: existing.key })
    expect(stillIntact.buffer.toString('utf8')).toBe('original-bytes')
  })
})
