/** @jest-environment node */

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  defineStorageDriver,
  defineStorageProviderRegistration,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
  type StorageCapabilities,
  type StorageDriverInstance,
} from '@open-mercato/shared/lib/storage/storage-driver'
import { resetStorageHostForTests } from '@open-mercato/shared/lib/storage/storage-host'
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  createStorageProviderService,
  signStoragePublicToken,
} from '@open-mercato/shared/lib/storage/storage-service'
import { DefaultAttachmentRawObjectGuard } from '../../lib/raw-object-guard'
import { resolvePartitionedStorageKey } from '../../lib/raw-object-http'

const mockReportError = jest.fn()
let mockGuard: unknown = null
const mockQuotaService = {
  reserve: jest.fn(),
  claimPendingByUploadTokenHash: jest.fn(),
  markStored: jest.fn(),
  completeStandalone: jest.fn(),
  release: jest.fn(),
}
const mockStorageService = createStorageProviderService({ env: process.env })

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (token: string) => {
      if (token === 'storageProviderService') return mockStorageService
      if (token === 'attachmentQuotaService') return mockQuotaService
      if (token === 'attachmentQuotaRecoveryScheduler') return async () => undefined
      if (token === 'attachmentRawObjectGuard') {
        if (mockGuard instanceof Error) throw mockGuard
        return mockGuard
      }
      throw new Error(`Unexpected token: ${token}`)
    },
  }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId: string } }) => auth.orgId,
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))

import { DELETE as remove } from '../delete/storage-providers/[provider]/objects'
import { GET as list } from '../get/storage-providers/[provider]/objects'
import { GET as download } from '../get/storage-providers/[provider]/objects/download'
import { GET as readPublic } from '../get/storage-providers/public/[token]/[slug]'
import { POST as upload } from '../post/storage-providers/[provider]/objects'
import { POST as createPublicUrl } from '../post/storage-providers/[provider]/objects/public-url'
import { POST as sign } from '../post/storage-providers/[provider]/objects/signed-url'
import { PUT as signedUpload } from '../put/storage-providers/[provider]/objects/signed-upload/[token]'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const scopePath = 'org_org-1/tenant_tenant-1'
const base = 'http://localhost/api/storage-providers/s3'
const provider = { params: { provider: 's3' } }
const originalSecret = process.env.STORAGE_PUBLIC_URL_SECRET

const capabilities: StorageCapabilities = {
  streamingUpload: false,
  streamingDownload: false,
  conditionalCreateOnly: true,
  signedUrls: true,
  listObjects: true,
  pendingUploadCleanup: true,
}

const driver = {
  key: 's3',
  providerId: 'open-mercato/s3',
  capabilities,
  prepareStoragePath: jest.fn(),
  store: jest.fn(async (input: { storagePath?: string }) => ({ storagePath: input.storagePath ?? '' })),
  read: jest.fn(async (_partitionCode: string, _key: string) => ({ buffer: Buffer.from('content') })),
  delete: jest.fn(async () => undefined),
  deleteStrict: jest.fn(async (_partitionCode: string, _key: string) => undefined),
  toLocalPath: jest.fn(),
  listObjects: jest.fn(),
  getSignedUrl: jest.fn(async () => 'https://signed.example.com/object'),
}

function useAttachments(data: { partitions?: string[]; storagePaths?: string[] }) {
  const rowsOf = (table: string) => table === 'attachment_partitions'
    ? (data.partitions ?? []).map((code) => ({ code }))
    : (data.storagePaths ?? []).map((storagePath) => ({ storage_path: storagePath }))
  mockGuard = new DefaultAttachmentRawObjectGuard({
    getKysely: () => ({
      selectFrom: (table: string) => {
        const query = { select: () => query, where: () => query, execute: async () => rowsOf(table) }
        return query
      },
    }),
  } as unknown as EntityManager)
}

function jsonRequest(route: string, method: string, body: unknown): Request {
  return new Request(`${base}/${route}`, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
}

function listedFile(key: string) {
  return { key, size: 5, lastModified: new Date('2026-01-01T00:00:00Z') }
}

const callDownload = (key: string, namespace?: string) =>
  download(new Request(`${base}/objects/download?${new URLSearchParams({ key, ...(namespace ? { namespace } : {}) })}`), provider)
const callDelete = (key: string, namespace?: string) => remove(jsonRequest('objects', 'DELETE', { key, namespace }), provider)
const callSignDownload = (key: string, namespace?: string) =>
  sign(jsonRequest('objects/signed-url', 'POST', { operation: 'download', key, namespace }), provider)
const callSignUpload = (namespace: string) =>
  sign(jsonRequest('objects/signed-url', 'POST', { operation: 'upload', namespace, fileName: 'file.txt', size: 5 }), provider)
const callPublicUrl = (key: string) => createPublicUrl(jsonRequest('objects/public-url', 'POST', { key }), provider)
const callList = (namespace: string) => list(new Request(`${base}/objects?namespace=${namespace}`), provider)

function callUpload(namespace: string, visibility = 'private') {
  const form = new FormData()
  form.append('namespace', namespace)
  form.append('visibility', visibility)
  form.append('file', new File([Buffer.from('hello')], 'file.txt', { type: 'text/plain' }))
  return upload(new Request(`${base}/objects`, { method: 'POST', body: form }), provider)
}

function callReadPublic(key: string) {
  const token = signStoragePublicToken({ p: 's3', k: key, t: scope.tenantId, o: scope.organizationId }, process.env)
  return readPublic(new Request(`http://localhost/api/storage-providers/public/${token}/file`), { params: { token, slug: 'file' } })
}

function callSignedUpload(storagePath: string, partitionCode: string | null) {
  mockQuotaService.claimPendingByUploadTokenHash.mockResolvedValueOnce({
    id: 'reservation-1', leaseToken: 'lease-1', ...scope, reservedBytes: 5, source: 'storage_service',
    storageDriver: 's3', partitionCode, storagePath,
  })
  return signedUpload(
    new Request(`${base}/objects/signed-upload/token`, { method: 'PUT', body: Buffer.from('hello') }),
    { params: { provider: 's3', token: 'token' } },
  )
}

function expectNoStorageAccess() {
  for (const operation of Object.values(driver)) {
    if (jest.isMockFunction(operation)) expect(operation).not.toHaveBeenCalled()
  }
  expect(mockQuotaService.reserve).not.toHaveBeenCalled()
}

async function expectRefused(responses: Array<Promise<Response>>, status: number, code: string) {
  for (const response of await Promise.all(responses)) {
    expect(response.status).toBe(status)
    await expect(response.json()).resolves.toMatchObject({ code })
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGuard = null
  process.env.STORAGE_PUBLIC_URL_SECRET = 'test-public-url-secret-32-bytes-minimum-ok'
  mockQuotaService.reserve.mockResolvedValue({ id: 'reservation-1', leaseToken: 'lease-1', expiresAt: new Date(Date.now() + 60_000) })
  mockQuotaService.release.mockResolvedValue(undefined)
  driver.listObjects.mockResolvedValue({ files: [], truncated: false })
  resetStorageHostForTests()
  resetStorageProviderManifestForTests()
  const schema = z.object({}).passthrough()
  const identity = { contractVersion: 1 as const, id: 'open-mercato/s3', driverKey: 's3', mode: 'remote' as const, edition: 'oss' as const, capabilities }
  registerStorageProviderManifest([
    defineStorageProviderRegistration({
      packageMetadata: { name: '@open-mercato/storage-s3', openMercato: { storageDriver: identity } },
      load: async () => defineStorageDriver({
        ...identity,
        labelKey: 'attachments.storage.drivers.s3.label',
        defaultLabel: 'Amazon S3',
        credentialModes: ['env'],
        settingsSchema: schema,
        configSchema: schema,
        validateConfig: () => true,
        create: () => driver as unknown as StorageDriverInstance,
      }),
    }),
  ])
})

afterAll(() => {
  if (originalSecret === undefined) delete process.env.STORAGE_PUBLIC_URL_SECRET
  else process.env.STORAGE_PUBLIC_URL_SECRET = originalSecret
  resetStorageHostForTests()
  resetStorageProviderManifestForTests()
})

describe('generic storage provider routes and objects that belong to attachments', () => {
  it.each([
    ['recorded on an attachment', { storagePaths: [`exports/${scopePath}/attached.pdf`] }, `exports/${scopePath}/attached.pdf`],
    ['in an attachment partition', { partitions: ['contracts'] }, `contracts/${scopePath}/file.pdf`],
    ['in a partition declared in code', {}, `privateAttachments/${scopePath}/file.pdf`],
  ])('refuses to read, sign or delete an object %s', async (_reason, attachments, key) => {
    useAttachments(attachments)
    await expectRefused([callDownload(key), callDelete(key), callSignDownload(key)], 403, 'STORAGE_ACCESS_DENIED')
    expectNoStorageAccess()
  })

  it('refuses to sign an attachment object before it looks at what the provider supports', async () => {
    useAttachments({})
    resetStorageProviderManifestForTests()
    await expectRefused([callSignDownload(`privateAttachments/${scopePath}/file.pdf`)], 403, 'STORAGE_ACCESS_DENIED')
    expect((await callSignDownload(`exports/${scopePath}/file.pdf`)).status).toBe(404)
  })

  it('refuses a key without a namespace when the partition that holds it is an attachment partition', async () => {
    useAttachments({ partitions: ['storage'] })
    const key = `${scopePath}/file.pdf`
    await expectRefused([callDownload(key), callDelete(key), callSignDownload(key)], 403, 'STORAGE_ACCESS_DENIED')
    expectNoStorageAccess()

    expect((await callDownload(`exports/${scopePath}/file.pdf`)).status).toBe(200)
  })

  it('refuses to list, upload to or sign an upload for an attachment partition', async () => {
    useAttachments({ partitions: ['contracts'] })
    await expectRefused([
      callList('contracts'), callUpload('contracts'), callUpload('contracts', 'public'), callSignUpload('contracts'),
    ], 403, 'STORAGE_ACCESS_DENIED')
    expectNoStorageAccess()
  })

  it.each([
    ['recorded on an attachment', { storagePaths: [`public/media/${scopePath}/attached.png`] }],
    ['in an attachment partition', { partitions: ['media'] }],
  ])('refuses a public link to an object %s when it is issued and when it is used', async (_reason, attachments) => {
    useAttachments(attachments)
    const key = `public/media/${scopePath}/attached.png`
    await expectRefused([callPublicUrl(key), callReadPublic(key)], 403, 'STORAGE_ACCESS_DENIED')
    expectNoStorageAccess()
  })

  it.each([
    ['recorded on an attachment', { storagePaths: [`exports/${scopePath}/attached.pdf`] }, 'exports'],
    ['in an attachment partition', { partitions: ['exports'] }, 'exports'],
    ['whose partition is the attachment partition', { partitions: ['storage'] }, null],
  ])('refuses a signed upload to an object %s when it is used and releases the reservation', async (_reason, attachments, partitionCode) => {
    useAttachments(attachments)
    await expectRefused([callSignedUpload(`exports/${scopePath}/attached.pdf`, partitionCode)], 403, 'STORAGE_ACCESS_DENIED')
    expect(mockQuotaService.release).toHaveBeenCalledWith('reservation-1', 'lease-1')
    expect(driver.store).not.toHaveBeenCalled()
  })
})

describe('generic storage provider routes and other objects', () => {
  const key = `exports/${scopePath}/report.csv`
  const publicKey = `public/media/${scopePath}/banner.png`

  beforeEach(() => useAttachments({
    partitions: ['contracts', 'storage'],
    storagePaths: [`exports/${scopePath}/attached.pdf`, `${scopePath}/report.csv`],
  }))

  it('keeps every operation available', async () => {
    expect((await callDownload(key)).status).toBe(200)
    expect((await callDownload(key, 'exports')).status).toBe(200)
    expect((await callSignDownload(key)).status).toBe(200)
    expect((await callSignUpload('exports')).status).toBe(200)
    expect((await callDelete(key)).status).toBe(200)
    expect((await callPublicUrl(publicKey)).status).toBe(200)
    expect((await callReadPublic(publicKey)).status).toBe(200)
    expect((await callSignedUpload(key, 'exports')).status).toBe(200)
  })

  it.each(['private', 'public'])('stores a %s upload under the key that was checked', async (visibility) => {
    const findProtectedKeys = jest.fn(async (_keys: readonly string[]) => new Set<string>())
    mockGuard = { findProtectedKeys }
    const response = await callUpload('exports', visibility)
    expect(response.status).toBe(201)
    const stored = await response.json()
    expect(findProtectedKeys.mock.calls[0][0]).toContain(stored.key)
    expect(driver.store).toHaveBeenCalledWith(expect.objectContaining({ storagePath: stored.key }))
  })

  it('lists them without the attachments stored next to them', async () => {
    driver.listObjects.mockResolvedValue({
      files: [listedFile(`exports/${scopePath}/attached.pdf`), listedFile(key)],
      truncated: true,
      nextContinuationToken: 'next',
    })
    await expect((await callList('exports')).json()).resolves.toEqual({
      providerKey: 's3',
      namespace: 'exports',
      files: [{ key, size: 5, lastModified: '2026-01-01T00:00:00.000Z' }],
      truncated: true,
      nextContinuationToken: 'next',
    })
  })
})

describe('generic storage provider routes when attachment ownership cannot be verified', () => {
  const key = `exports/${scopePath}/report.csv`
  const publicKey = `public/media/${scopePath}/banner.png`
  const fail = async () => { throw new Error('database down') }

  it.each([
    ['the guard cannot be built', () => new Error('unavailable')],
    ['the lookup fails', () => ({ isProtectedKey: fail, isProtectedPrefix: fail, findProtectedKeys: fail })],
  ])('refuses every operation when %s', async (_reason, createGuard) => {
    mockGuard = createGuard()
    const calls = [
      callDownload(key), callDelete(key), callSignDownload(key), callSignUpload('exports'), callPublicUrl(publicKey),
      callReadPublic(publicKey), callList('exports'), callUpload('exports'), callSignedUpload(key, 'exports'),
    ]
    await expectRefused(calls, 503, 'STORAGE_ATTACHMENT_CHECK_UNAVAILABLE')
    expect(mockReportError).toHaveBeenCalledTimes(calls.length)
    expect(mockQuotaService.release).toHaveBeenCalledWith('reservation-1', 'lease-1')
    expectNoStorageAccess()
  })

  it('withholds a listing when only the object check fails', async () => {
    mockGuard = { isProtectedPrefix: async () => false, findProtectedKeys: fail }
    driver.listObjects.mockResolvedValue({ files: [listedFile(key)], truncated: false })
    await expectRefused([callList('exports')], 503, 'STORAGE_ATTACHMENT_CHECK_UNAVAILABLE')
  })
})

describe('storage provider service behind the routes', () => {
  it.each([
    [`exports/${scopePath}/file.csv`, undefined],
    [`exports/${scopePath}/file.csv`, 'exports'],
    [`public/media/${scopePath}/file.png`, undefined],
    [`env/prod/exports/${scopePath}/file.csv`, undefined],
    [`Exports/${scopePath}/file.csv`, undefined],
    [`public/${scopePath}/file.png`, undefined],
    [`${scopePath}/file.csv`, undefined],
  ])('reads %s (namespace %s) from the partition the routes check', async (key, namespace) => {
    const client = await mockStorageService.forProvider('s3', { scope, namespace })
    await client.getObject({ key, namespace })
    const [partitionCode, storedKey] = driver.read.mock.calls[0]
    expect(resolvePartitionedStorageKey({ key, namespace }, scope)).toBe(`${partitionCode}/${storedKey}`)
  })

  it('stays available to server code for objects the routes refuse', async () => {
    useAttachments({ partitions: ['contracts'] })
    const client = await mockStorageService.forProvider('s3', { scope, namespace: 'contracts' })
    const stored = await client.putObject({ namespace: 'contracts', fileName: 'file.txt', buffer: Buffer.from('hello') })
    await expect(client.getObject({ key: stored.key })).resolves.toMatchObject({ buffer: Buffer.from('content') })
    await client.deleteObject({ key: stored.key })
    expect(driver.deleteStrict).toHaveBeenCalledWith('contracts', stored.key)
    expect((await callDownload(stored.key)).status).toBe(403)
  })
})

describe('storage provider route files', () => {
  const ROUTES_WITHOUT_OBJECT_ACCESS = ['get/storage-providers.ts', 'post/storage-providers/[provider]/probe.ts']
  const apiRoot = path.resolve(__dirname, '..')
  const routeFiles = readdirSync(apiRoot, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => file.includes('/storage-providers') && file.endsWith('.ts') && !file.startsWith('__tests__/'))
  const sourceOf = (file: string) => readFileSync(path.join(apiRoot, file), 'utf8')

  it('check attachment ownership in every route that reaches a stored object', () => {
    const unchecked = routeFiles.filter((file) => !/\brefuseAttachment(StorageTarget|Prefix)\(/.test(sourceOf(file)))
    expect(unchecked.sort()).toEqual(ROUTES_WITHOUT_OBJECT_ACCESS)
  })

  it('omit attachment objects from every listing', () => {
    const listings = routeFiles.filter((file) => /\.listObjects\(/.test(sourceOf(file)))
    expect(listings).not.toHaveLength(0)
    for (const file of listings) expect(sourceOf(file)).toMatch(/\bomitAttachmentObjects\(/)
  })

  it('reach no object from the routes that skip the check', () => {
    for (const file of ROUTES_WITHOUT_OBJECT_ACCESS) {
      expect(sourceOf(file)).not.toMatch(/\.(get|put|delete|list|read|store)\w*(Object|Stream|Url)s?\(|resolveStorageProvider\(/)
    }
  })
})
