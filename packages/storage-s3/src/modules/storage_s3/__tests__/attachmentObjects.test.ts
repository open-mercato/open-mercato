/** @jest-environment node */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

const mockDriver = {
  read: jest.fn(),
  delete: jest.fn(),
  deleteStrict: jest.fn(),
  getSignedUrl: jest.fn(),
  listObjects: jest.fn(),
  putObject: jest.fn(),
  getBucket: () => 'bucket',
  getPathPrefix: () => '',
}
const mockQuotaService = {
  reconcileStandaloneObjects: jest.fn(),
  reserve: jest.fn(),
  claimPendingByUploadTokenHash: jest.fn(),
  beginStorage: jest.fn(),
  markStored: jest.fn(),
  completeStandalone: jest.fn(),
  release: jest.fn(),
  releaseCommittedByPath: jest.fn(),
}
const mockReportError = jest.fn()
let mockGuard: unknown = null

jest.mock('sanitize-html', () => jest.fn())
jest.mock('../lib/s3-driver', () => ({
  S3StorageDriver: jest.fn().mockImplementation(() => mockDriver),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'integrationCredentialsService') {
        return {
          resolve: async () => ({
            bucket: 'bucket', region: 'eu-central-1', accessKeyId: 'tenant-key', secretAccessKey: 'tenant-secret',
          }),
        }
      }
      if (key === 'attachmentQuotaService') return mockQuotaService
      if (key === 'storageS3QuotaRecoveryScheduler') return async () => {}
      if (key === 'attachmentRawObjectGuard') {
        if (mockGuard instanceof Error) throw mockGuard
        return mockGuard
      }
      throw new Error(`Unexpected dependency: ${key}`)
    },
  }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async ({ auth }: { auth: { orgId: string } }) => auth.orgId,
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ tenantId: 'tenant-1', orgId: 'org-1', sub: 'user-1' }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import type { ProtectedAttachmentTarget } from '@open-mercato/core/modules/attachments'
import { DefaultAttachmentRawObjectGuard } from '@open-mercato/core/modules/attachments/lib/raw-object-guard'
import { DELETE as remove } from '../api/delete/storage-providers/s3/delete'
import { GET as download } from '../api/get/storage-providers/s3/download'
import { GET as list } from '../api/get/storage-providers/s3/list'
import { POST as sign } from '../api/post/storage-providers/s3/signed-url'
import { POST as upload } from '../api/post/storage-providers/s3/upload'
import { PUT as signedUpload } from '../api/put/storage-providers/s3/signed-upload/[token]'

const scopePath = 'org_org-1/tenant_tenant-1'
const base = 'http://localhost/api/storage-providers/s3'
const denied = { error: 'attachments.storageProviders.errors.attachmentObjectDenied', code: 'STORAGE_ACCESS_DENIED' }

type Row = Record<string, string | null>
type Predicate = (row: Row) => boolean
type SqlFragment = { toOperationNode(): { parameters: readonly unknown[] } }

function readSqlParameters(values: SqlFragment[]): string[] {
  return values.flatMap((value) => value.toOperationNode().parameters.map((node) => String((node as { value: unknown }).value)))
}

/** Evaluates the guard's Kysely conditions against in-memory rows. */
function createEm(tables: { attachments?: Row[]; attachment_partitions?: Row[] }): EntityManager {
  const expression = Object.assign(
    (column: string, operator: string, value: unknown): Predicate => (row) => {
      if (operator === 'is' || operator === '=') return row[column] === value
      throw new Error(`Unsupported operator: ${operator}`)
    },
    { or: (predicates: Predicate[]): Predicate => (row) => predicates.some((predicate) => predicate(row)) },
  )
  return {
    getKysely: () => ({
      selectFrom: (table: 'attachments' | 'attachment_partitions') => {
        const predicates: Predicate[] = []
        const query = {
          select: () => query,
          where: (
            condition: SqlFragment | ((builder: typeof expression) => Predicate),
            _operator?: 'in',
            loweredPaths: SqlFragment[] = [],
          ) => {
            const paths = readSqlParameters(loweredPaths).map((path) => path.toLowerCase())
            predicates.push(typeof condition === 'function'
              ? condition(expression)
              : (row) => paths.includes(String(row.storage_path).toLowerCase()))
            return query
          },
          execute: async () => (tables[table] ?? []).filter((row) => predicates.every((predicate) => predicate(row))),
        }
        return query
      },
    }),
  } as unknown as EntityManager
}

function useTables(tables: Parameters<typeof createEm>[0]) {
  mockGuard = new DefaultAttachmentRawObjectGuard(createEm(tables))
}

function jsonRequest(route: string, method: string, body: unknown): Request {
  return new Request(`${base}/${route}`, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
}

function uploadRequest(key?: string): Request {
  const form = new FormData()
  form.set('file', new File(['hello'], 'file.txt', { type: 'text/plain' }))
  if (key) form.set('key', key)
  return new Request(`${base}/upload`, { method: 'POST', body: form })
}

const callDownload = (key: string) => download(new Request(`${base}/download?key=${encodeURIComponent(key)}`))
const callDelete = (key: string) => remove(jsonRequest('delete', 'DELETE', { key }))
const callSign = (key: string, operation: 'upload' | 'download') => sign(jsonRequest('signed-url', 'POST', { key, operation }))
const callList = (prefix: string) => list(new Request(`${base}/list?prefix=${encodeURIComponent(prefix)}`))

async function expectRefusedEverywhere(key: string) {
  const responses = await Promise.all([
    callDownload(key), callDelete(key), callSign(key, 'download'), callSign(key, 'upload'),
  ])
  for (const response of responses) {
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual(denied)
  }
  for (const operation of [mockDriver.read, mockDriver.delete, mockDriver.deleteStrict, mockDriver.getSignedUrl, mockDriver.putObject]) {
    expect(operation).not.toHaveBeenCalled()
  }
  expect(mockQuotaService.reserve).not.toHaveBeenCalled()
}

function listedFile(key: string) {
  return { key, size: 5, lastModified: new Date('2026-01-01T00:00:00.000Z') }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGuard = null
  mockDriver.read.mockResolvedValue({ buffer: Buffer.from('bytes'), contentType: 'text/plain' })
  mockDriver.getSignedUrl.mockResolvedValue('https://s3.test/signed')
  mockDriver.listObjects.mockResolvedValue({ files: [], truncated: false })
  mockQuotaService.release.mockResolvedValue(undefined)
  mockQuotaService.reserve.mockResolvedValue({
    id: 'reservation-1', leaseToken: 'lease-1', expiresAt: new Date(Date.now() + 60_000),
  })
})

const packagesDir = path.resolve(__dirname, '../../../../..')
const accessFiles = readdirSync(packagesDir).flatMap((packageName) => {
  const modulesDir = path.join(packagesDir, packageName, 'src', 'modules')
  if (!existsSync(modulesDir)) return []
  return readdirSync(modulesDir)
    .map((moduleId) => path.join(modulesDir, moduleId, 'data', 'attachment-access.ts'))
    .filter((file) => existsSync(file))
})
const protectedTypes = accessFiles.flatMap((file) => {
  const declared = jest.requireActual<{ protectedAttachmentTargets?: ProtectedAttachmentTarget[] }>(file)
  return (declared.protectedAttachmentTargets ?? []).map((target) => [target.targetEntity, target] as const)
})

describe('raw S3 routes leave protected attachments to the attachment routes', () => {
  it('has the attachment check in every raw S3 route', () => {
    const apiRoot = path.resolve(__dirname, '../api')
    const routes = readdirSync(apiRoot, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))
    expect(routes.length).toBeGreaterThanOrEqual(6)
    expect(routes.filter((file) => !/\brefuseAttachment(Object|Prefix)\(/.test(readFileSync(path.join(apiRoot, file), 'utf8')))).toEqual([])
  })

  it('covers the modules that protect their attachments', () => {
    expect(protectedTypes.map(([entityId]) => entityId)).toEqual(expect.arrayContaining([
      'customers:customer_deal', 'documents:document', 'messages:message', 'staff:staff_time_task',
    ]))
  })

  it.each(protectedTypes)('refuses list, read, sign and delete for %s files', async (entityId, target) => {
    const partitionCode = target.targetPartition.includes('*') ? 'tenantFiles' : target.targetPartition
    const recordedKey = `uploads/${scopePath}/recorded.pdf`
    const partitionKey = `${partitionCode}/${scopePath}/recorded.pdf`
    useTables({
      attachment_partitions: [{ tenant_id: 'tenant-1', code: partitionCode }],
      attachments: [recordedKey, partitionKey].map((storagePath) => ({
        tenant_id: 'tenant-1', entity_id: entityId, partition_code: partitionCode, storage_path: storagePath,
      })),
    })
    mockDriver.listObjects.mockResolvedValue({ files: [listedFile(recordedKey)], truncated: false })

    await expectRefusedEverywhere(recordedKey)
    await expectRefusedEverywhere(partitionKey)
    await expect((await callList('uploads/')).json()).resolves.toMatchObject({ files: [] })
    expect((await callList(`${partitionCode}/`)).status).toBe(403)
  })
})

describe('raw S3 routes and objects of an attachment partition', () => {
  const orphanKey = `contracts/${scopePath}/orphan.pdf`

  beforeEach(() => useTables({ attachment_partitions: [{ tenant_id: 'tenant-1', code: 'contracts' }] }))

  it.each([
    orphanKey,
    `Contracts/${scopePath}/orphan.pdf`,
    `env/contracts/${scopePath}/orphan.pdf`,
    `contracts//${scopePath}/orphan.pdf`,
    'contracts/org_shared/tenant_shared/orphan.pdf',
  ])('refuses %s although no attachment record exists', async (key) => {
    for (const response of await Promise.all([callDownload(key), callDelete(key), callSign(key, 'download')])) {
      expect(response.status).toBe(403)
    }
    expect(mockDriver.read).not.toHaveBeenCalled()
    expect(mockDriver.getSignedUrl).not.toHaveBeenCalled()
  })

  it('refuses listing the partition before reading the bucket', async () => {
    const response = await callList(`contracts/${scopePath}/2026/`)
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual(denied)
    expect(mockDriver.listObjects).not.toHaveBeenCalled()
  })
})

describe('raw S3 uploads', () => {
  const attachedKey = `uploads/${scopePath}/attached.txt`

  beforeEach(() => useTables({ attachments: [{ tenant_id: 'tenant-1', storage_path: attachedKey }] }))

  it('cannot write to the object of an attachment', async () => {
    const response = await upload(uploadRequest(attachedKey))
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual(denied)
    expect(mockQuotaService.reserve).not.toHaveBeenCalled()
    expect(mockDriver.putObject).not.toHaveBeenCalled()
  })

  it('checks the target again when a signed upload is used and releases its reservation', async () => {
    mockQuotaService.claimPendingByUploadTokenHash.mockResolvedValue({
      id: 'reservation-1', leaseToken: 'lease-1', source: 'storage_s3_signed', storagePath: attachedKey,
      tenantId: 'tenant-1', organizationId: 'org-1', partitionCode: null, reservedBytes: 100,
    })
    const response = await signedUpload(
      new Request(`${base}/signed-upload/token`, { method: 'PUT', body: 'hello' }),
      { params: { token: 'token' } },
    )
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual(denied)
    expect(mockQuotaService.release).toHaveBeenCalledWith('reservation-1', 'lease-1')
    expect(mockDriver.putObject).not.toHaveBeenCalled()
  })

  it('stores objects at other keys', async () => {
    const key = `uploads/${scopePath}/export.txt`
    const response = await upload(uploadRequest(key))
    expect(response.status).toBe(200)
    expect(mockDriver.putObject).toHaveBeenCalledWith(key, expect.any(Buffer), 'text/plain')
  })
})

describe('raw S3 access to objects that are not attachments', () => {
  const exportKey = `uploads/${scopePath}/export.csv`

  beforeEach(() => useTables({
    attachment_partitions: [{ tenant_id: 'tenant-1', code: 'contracts' }, { tenant_id: 'tenant-2', code: 'uploads' }],
    attachments: [
      { tenant_id: 'tenant-1', storage_path: `uploads/${scopePath}/attached.pdf` },
      { tenant_id: 'tenant-2', storage_path: exportKey },
    ],
  }))

  it('reads, signs and deletes them', async () => {
    const downloaded = await callDownload(exportKey)
    expect(downloaded.status).toBe(200)
    await expect(downloaded.text()).resolves.toBe('bytes')
    expect((await callSign(exportKey, 'download')).status).toBe(200)
    expect((await callSign(exportKey, 'upload')).status).toBe(200)
    expect((await callDelete(exportKey)).status).toBe(204)
  })

  it('lists them without the attachments stored next to them', async () => {
    mockDriver.listObjects.mockResolvedValue({
      files: [listedFile(`uploads/${scopePath}/attached.pdf`), listedFile(exportKey)],
      truncated: true,
      nextContinuationToken: 'next',
    })
    await expect((await callList('uploads/')).json()).resolves.toEqual({
      files: [{ key: exportKey, size: 5, lastModified: '2026-01-01T00:00:00.000Z' }],
      truncated: true,
      nextContinuationToken: 'next',
    })
  })
})

describe('raw S3 routes when attachment ownership cannot be verified', () => {
  const key = `uploads/${scopePath}/export.csv`

  it.each([
    ['the guard cannot be built', () => new Error('unavailable')],
    ['the lookup fails', () => ({
      isProtectedKey: async () => { throw new Error('database down') },
      isProtectedPrefix: async () => { throw new Error('database down') },
      findProtectedKeys: async () => { throw new Error('database down') },
    })],
  ])('refuses every operation when %s', async (_reason, createGuard) => {
    mockGuard = createGuard()
    const responses = await Promise.all([
      callDownload(key), callDelete(key), callSign(key, 'download'), callSign(key, 'upload'),
      callList('uploads/'), upload(uploadRequest(key)),
    ])
    for (const response of responses) {
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toEqual({
        error: 'attachments.storageProviders.errors.attachmentCheckUnavailable',
        code: 'STORAGE_ATTACHMENT_CHECK_UNAVAILABLE',
      })
    }
    expect(mockReportError).toHaveBeenCalledTimes(responses.length)
    for (const operation of Object.values(mockDriver)) {
      if (jest.isMockFunction(operation)) expect(operation).not.toHaveBeenCalled()
    }
  })

  it('withholds a listing when only the object check fails', async () => {
    mockGuard = {
      isProtectedPrefix: async () => false,
      findProtectedKeys: async () => { throw new Error('database down') },
    }
    mockDriver.listObjects.mockResolvedValue({ files: [listedFile(key)], truncated: false })
    expect((await callList('uploads/')).status).toBe(503)
  })
})

describe('raw S3 routes without the attachments module', () => {
  it('protects code-declared attachment partitions and keeps other objects available', async () => {
    mockGuard = null
    expect((await callDownload(`privateAttachments/${scopePath}/file.pdf`)).status).toBe(403)
    expect((await callDownload(`uploads/${scopePath}/export.csv`)).status).toBe(200)
  })
})
