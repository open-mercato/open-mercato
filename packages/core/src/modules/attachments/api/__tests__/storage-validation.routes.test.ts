import type { EntityManager } from '@mikro-orm/postgresql'
import type { NextRequest } from 'next/server'
import sharp from 'sharp'
import { StorageDriverFactory, registerExternalStorageDriver } from '../../lib/drivers/driverFactory'
import { registerStorageDriverValidator } from '../../lib/drivers/storageValidation'
import type { StorageDriver } from '../../lib/drivers/types'
import { GET as readFile } from '../file/[id]/route'
import { GET as readImage } from '../image/[id]/[[...slug]]/route'
import { DELETE as deleteLibraryFile } from '../library/[id]/route'
import commands from '../../cli'
import recoverQuota from '../../workers/quota-recovery'
import { createAttachmentFromBuffer } from '../../lib/createFromBuffer'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-test', tenantId: 'tenant-test', orgId: 'org-test', roles: [] }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: mockResolve }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({ emitCrudSideEffects: jest.fn() }))
jest.mock('../../lib/requestScope', () => ({ resolveAttachmentRequestScope: async () => ({ denied: false, organizationId: 'org-test' }) }))
jest.mock('../../lib/quota-recovery-queue', () => ({ scheduleAttachmentQuotaRecovery: jest.fn(async () => undefined) }))
jest.mock('../../lib/thumbnailCache', () => ({
  buildThumbnailCacheKey: jest.fn(() => null),
  readThumbnailCache: jest.fn(async () => null),
  writeThumbnailCache: jest.fn(async () => undefined),
}))
jest.mock('../../data/entities', () => ({ Attachment: class Attachment {}, AttachmentPartition: class AttachmentPartition {} }))
jest.mock('../../lib/documentStructure/purge', () => ({
  purgeDocumentStructure: jest.fn(async () => ({ extractionCount: 0, sectionCount: 0, indexedSectionIds: [] })),
  enqueuePurgedSectionSearchDelete: jest.fn(async () => undefined),
}))

const attachment = {
  id: 'attachment-test', entityId: 'attachments:library', recordId: 'library-test',
  tenantId: 'tenant-test', organizationId: 'org-test',
  partitionCode: 'privateAttachments', storageDriver: 'consumer-proof', storagePath: 'provider/file',
  fileName: 'image.png', mimeType: 'image/png', fileSize: 0,
}
let mockPartition: Record<string, unknown> | null
let mockStorageReferenceIds: string[]
const mockPersistedIds = new Set<string>()
let imageBytes: Buffer
const mockFlush = jest.fn(async () => undefined)
const mockRemove = jest.fn((record: { id: string }) => {
  mockPersistedIds.delete(record.id)
  return { flush: mockFlush }
})
const mockPersist = jest.fn(() => ({ flush: mockFlush }))
const lookupChain = {
  select: jest.fn(() => lookupChain), where: jest.fn(() => lookupChain),
  orderBy: jest.fn(() => lookupChain), forUpdate: jest.fn(() => lookupChain),
  execute: jest.fn(async () => mockStorageReferenceIds.map((id) => ({ id }))),
  executeTakeFirst: jest.fn(async () => undefined),
}
const mockEm = {
  findOne: jest.fn(async (entity: { name?: string }) => entity.name === 'Attachment' ? attachment : mockPartition),
  find: jest.fn(async () => [attachment]),
  create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
  remove: mockRemove, persist: mockPersist, flush: mockFlush,
  begin: jest.fn(async () => undefined),
  commit: jest.fn(async () => undefined),
  rollback: jest.fn(async () => undefined),
  getKysely: () => ({ selectFrom: () => lookupChain }),
  transactional: async (work: (manager: EntityManager) => Promise<unknown>): Promise<unknown> => {
    const result = await work(mockEm as unknown as EntityManager)
    await mockEm.commit()
    return result
  },
}
const reservation = {
  id: 'reservation-test', status: 'storing', expiresAt: new Date(0), leaseToken: 'lease-test',
  tenantId: 'tenant-test', organizationId: 'org-test', partitionCode: 'privateAttachments',
  storageDriver: 'consumer-proof', storagePath: 'provider/file',
}
const quota = {
  getReservation: jest.fn(async () => reservation),
  claimExpired: jest.fn(async () => reservation),
  release: jest.fn(async () => undefined),
}
const driver: StorageDriver = {
  key: 'consumer-proof',
  store: jest.fn(async () => ({ storagePath: 'provider/new' })),
  read: jest.fn(async () => ({ buffer: imageBytes })),
  delete: jest.fn(async () => undefined),
  toLocalPath: jest.fn(async () => ({ filePath: '/unused', cleanup: async () => undefined })),
}
const construct = jest.fn(() => driver)
const validate = jest.fn(({ config }: { config: Readonly<Record<string, unknown>> }) => config.bucket === 'valid')
function mockResolve<T>(key: string): T {
  const values: Record<string, unknown> = {
    em: mockEm, dataEngine: null, attachmentQuotaService: quota,
<<<<<<< HEAD
    rbacService: { loadAcl: async () => ({ isSuperAdmin: false, organizations: null }), getEffectiveFeatures: async () => ['attachments.view'] },
=======
    rbacService: {
      loadAcl: async () => ({ isSuperAdmin: false, organizations: ['org-test'] }),
      getEffectiveFeatures: async () => ['attachments.view', 'attachments.manage'],
    },
>>>>>>> 0de4fb2e2d (fix(security): patch open dependency advisories and enforce attachment parent-entity authorization (#11942))
    storageDriverFactory: new StorageDriverFactory(mockEm as unknown as EntityManager),
  }
  return values[key] as T
}
const context = { params: Promise.resolve({ id: attachment.id }) }
const previousPolicy = process.env.OM_ATTACHMENT_STORAGE_POLICY
let unregister: () => void

beforeAll(async () => {
  imageBytes = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ffffff' } }).png().toBuffer()
  registerExternalStorageDriver('consumer-proof', construct)
  unregister = registerStorageDriverValidator('consumer-proof', validate)
})
beforeEach(() => {
  jest.clearAllMocks()
  process.env.OM_ATTACHMENT_STORAGE_POLICY = 'strict'
  mockPartition = { code: 'privateAttachments', storageDriver: 'consumer-proof', configJson: { bucket: 'valid' }, isPublic: false }
  mockStorageReferenceIds = [attachment.id]
  mockPersistedIds.clear()
  mockPersistedIds.add(attachment.id)
})
afterEach(() => {
  if (previousPolicy === undefined) delete process.env.OM_ATTACHMENT_STORAGE_POLICY
  else process.env.OM_ATTACHMENT_STORAGE_POLICY = previousPolicy
})
afterAll(() => unregister())

const httpPaths = [
  ['file', () => readFile(new Request('http://x/api/attachments/file/attachment-test') as NextRequest, context)],
  ['image', () => readImage(new Request('http://x/api/attachments/image/attachment-test') as NextRequest, context)],
  ['library deletion', () => deleteLibraryFile(new Request('http://x/api/attachments/library/attachment-test', { method: 'DELETE' }) as NextRequest, context)],
] as const

describe.each(httpPaths)('%s storage configuration', (_path, request) => {
  it.each([
    ['missing', null, 'partition_missing'],
    ['null driver', { storageDriver: null, configJson: {} }, 'driver_missing'],
    ['unknown driver', { storageDriver: 'unknown', configJson: {} }, 'unknown_driver'],
    ['malformed config', { storageDriver: 'consumer-proof', configJson: 'secret-sentinel' }, 'invalid_config'],
    ['provider rejection', { storageDriver: 'consumer-proof', configJson: { bucket: 'secret-sentinel' } }, 'validator_rejected'],
  ])('returns typed redacted rejection for %s', async (_case, invalid, reason) => {
    mockPartition = invalid === null ? null : { code: 'privateAttachments', isPublic: false, ...invalid }
    const response = await request()
    expect(response.status).toBe(503)
    const body: unknown = await response.json()
    expect(body).toMatchObject({ code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason })
    expect(JSON.stringify(body)).not.toContain('secret-sentinel')
    expect(construct).not.toHaveBeenCalled()
    expect(driver.read).not.toHaveBeenCalled()
    expect(driver.delete).not.toHaveBeenCalled()
    expect(mockRemove).not.toHaveBeenCalled()
    expect(mockPersistedIds.has(attachment.id)).toBe(true)
    expect(mockEm.begin).not.toHaveBeenCalled()
  })

  it('uses the valid provider with trusted operation scope', async () => {
    const response = await request()
    expect(response.status).toBe(200)
    expect(construct).toHaveBeenCalledTimes(1)
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({ scope: { tenantId: 'tenant-test', organizationId: 'org-test' } }))
    expect(_path === 'library deletion' ? driver.delete : driver.read).toHaveBeenCalledWith('privateAttachments', 'provider/file')
    if (_path === 'library deletion') {
      expect(mockEm.commit.mock.invocationCallOrder[0]).toBeLessThan((driver.delete as jest.Mock).mock.invocationCallOrder[0])
    }
  })
})

const job = { payload: { reservationId: reservation.id, tenantId: 'tenant-test', organizationId: 'org-test' } } as Parameters<typeof recoverQuota>[0]
const workerContext = { resolve: mockResolve } as Parameters<typeof recoverQuota>[1]

it('preserves quota reservation and typed rejection when recovery configuration is invalid', async () => {
  mockPartition = { storageDriver: 'unknown' }
  await expect(recoverQuota(job, workerContext)).rejects.toMatchObject({ code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID', reason: 'unknown_driver' })
  expect(quota.release).not.toHaveBeenCalled()
  expect(driver.delete).not.toHaveBeenCalled()
  expect(construct).not.toHaveBeenCalled()
})

it('cleans up a valid provider and releases its recovered reservation', async () => {
  await recoverQuota(job, workerContext)
  expect(driver.delete).toHaveBeenCalledWith('privateAttachments', 'provider/file')
  expect(quota.release).toHaveBeenCalledWith(reservation.id, reservation.leaseToken)
})

it('propagates a typed CLI failure without deleting metadata or bytes', async () => {
  mockPartition = { storageDriver: null }
  await expect(commands[0].run(['--id', attachment.id])).rejects.toMatchObject({ reason: 'driver_missing' })
  expect(mockRemove).not.toHaveBeenCalled()
  expect(mockPersistedIds.has(attachment.id)).toBe(true)
  expect(mockEm.begin).not.toHaveBeenCalled()
  expect(driver.delete).not.toHaveBeenCalled()
})

it('deletes through the registered provider from the CLI', async () => {
  const print = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    await commands[0].run(['--id', attachment.id])
    expect(driver.delete).toHaveBeenCalledWith('privateAttachments', 'provider/file')
    expect(mockRemove).toHaveBeenCalledWith(attachment)
    expect(mockEm.commit.mock.invocationCallOrder[0]).toBeLessThan((driver.delete as jest.Mock).mock.invocationCallOrder[0])
  } finally { print.mockRestore() }
})

describe.each(['library', 'CLI'] as const)('%s reference-counted strict deletion', (entryPoint) => {
  const remove = async () => entryPoint === 'CLI'
    ? commands[0].run(['--id', attachment.id])
    : deleteLibraryFile(new Request('http://x/api/attachments/library/attachment-test', { method: 'DELETE' }) as NextRequest, context)

  it('retains the row and shared bytes when validation rejects the partition', async () => {
    mockStorageReferenceIds = [attachment.id, 'attachment-copy']
    mockPartition = { storageDriver: 'unknown' }
    if (entryPoint === 'CLI') {
      await expect(remove()).rejects.toMatchObject({ reason: 'unknown_driver' })
    } else {
      expect((await remove() as Response).status).toBe(503)
    }
    expect(mockPersistedIds.has(attachment.id)).toBe(true)
    expect(lookupChain.forUpdate).not.toHaveBeenCalled()
    expect(mockEm.commit).not.toHaveBeenCalled()
    expect(driver.delete).not.toHaveBeenCalled()
  })

  it('removes metadata but retains bytes referenced by another row', async () => {
    mockStorageReferenceIds = [attachment.id, 'attachment-copy']
    await remove()
    expect(lookupChain.forUpdate).toHaveBeenCalledTimes(1)
    expect(mockPersistedIds.has(attachment.id)).toBe(false)
    expect(mockEm.commit).toHaveBeenCalledTimes(1)
    expect(driver.delete).not.toHaveBeenCalled()
  })

  it('does not delete bytes when another request already removed the row', async () => {
    mockStorageReferenceIds = ['attachment-copy']
    mockPersistedIds.delete(attachment.id)
    await remove()
    expect(mockRemove).not.toHaveBeenCalled()
    expect(driver.delete).not.toHaveBeenCalled()
  })
})

it('uses strict policy in a helper that directly constructs a late factory', async () => {
  mockPartition = { code: 'privateAttachments', storageDriver: 'unknown' }
  await expect(createAttachmentFromBuffer({
    em: mockEm as unknown as EntityManager, tenantId: 'tenant-test', organizationId: 'org-test',
    entityId: 'example:todo', recordId: 'record-test', fileName: 'file.txt', mimeType: 'text/plain', buffer: Buffer.from('bytes'),
  })).rejects.toMatchObject({ reason: 'unknown_driver' })
  expect(driver.store).not.toHaveBeenCalled()
  expect(mockPersist).not.toHaveBeenCalled()
})

it('uses the valid registered provider from direct late construction', async () => {
  await createAttachmentFromBuffer({
    em: mockEm as unknown as EntityManager, tenantId: 'tenant-test', organizationId: 'org-test',
    entityId: 'example:todo', recordId: 'record-test', fileName: 'file.txt', mimeType: 'text/plain', buffer: Buffer.from('bytes'),
  })
  expect(driver.store).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-test', orgId: 'org-test' }))
  expect(mockPersist).toHaveBeenCalled()
})
