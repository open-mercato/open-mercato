import { Readable } from 'stream'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import type { AwilixContainer } from 'awilix'
import { createAttachmentAccessContext, type AttachmentAccessContext } from '../access-runner'
import { registerAttachmentAccessResolvers } from '../access-registry'
import type { AttachmentAccessDecision, AttachmentAccessInput } from '../access-types'
import { QueryOrder } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import sharp from 'sharp'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AttachmentStorageConfigurationError } from '../drivers/storageValidation'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { Attachment, AttachmentPartition, AttachmentPrivacyCleanup } from '../../data/entities'
import { DefaultAttachmentService } from '../attachment-service'
import { attachmentCrudEvents, attachmentCrudIndexer } from '../crud'
import { enqueuePurgedSectionSearchDelete, purgeDocumentStructure } from '../documentStructure/purge'
import type { DocumentSectionSearchEventBus } from '../documentStructure/sectionSearchSync'
import type { StorageDriverFactory } from '../drivers'
import type { AttachmentQuotaService } from '../quota-service'
import { ScopedAttachmentUploadService } from '../scoped-upload-service'

jest.mock('kysely', () => ({
  sql: Object.assign(
    () => ({
      as: () => 'total_size',
      execute: async () => undefined,
    }),
    {},
  ),
}))

jest.mock('../partitions', () => ({
  ensureDefaultPartitions: jest.fn(async () => undefined),
  resolveDefaultPartitionCode: jest.fn(() => 'privateAttachments'),
}))

const mockLoggerWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/logger')
  const logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: jest.fn(),
    child: () => logger,
  }
  return { ...actual, createLogger: () => logger }
})

jest.mock('../ocrQueue', () => ({ requestOcrProcessing: jest.fn(async () => undefined) }))

const mockClearThumbnailCache = jest.fn(async (_partitionCode: string, _attachmentId: string) => undefined)
const mockRenderImageRendition = jest.fn()
jest.mock('../imageRendition', () => ({
  renderImageRendition: (...args: unknown[]) => mockRenderImageRendition(...args),
}))

jest.mock('../thumbnailCache', () => ({
  ...jest.requireActual<typeof import('../thumbnailCache')>('../thumbnailCache'),
  clearAttachmentThumbnailCache: (partitionCode: string, attachmentId: string) => mockClearThumbnailCache(partitionCode, attachmentId),
  readThumbnailCache: jest.fn(async () => null),
  writeThumbnailCache: jest.fn(async () => undefined),
}))

jest.mock('../textExtraction', () => ({
  extractAttachmentContent: jest.fn(async () => 'delegated extracted text'),
}))

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/telemetry/runtime')>('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('../documentStructure/purge', () => ({
  purgeDocumentStructure: jest.fn(async () => ({ extractionCount: 0, sectionCount: 0, indexedSectionIds: [] })),
  enqueuePurgedSectionSearchDelete: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    em.findOne(...args),
  findWithDecryption: async (em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    em.find(...args),
}))

const scopedAuth = {
  tenantId: 'tenant-1',
  orgId: 'org-1',
  userId: 'user-1',
  roles: [],
} as any

function partition(overrides: Record<string, unknown> = {}) {
  return {
    code: 'privateAttachments',
    storageDriver: 'local',
    configJson: null,
    isPublic: false,
    ...overrides,
  } as AttachmentPartition
}

function attachment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'attachment-1',
    entityId: 'documents:document',
    recordId: 'document-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    partitionCode: 'privateAttachments',
    storageDriver: 'local',
    storagePath: 'tenant-1/org-1/file.txt',
    storageMetadata: { assignments: [{ type: 'documents:document', id: 'document-1' }] },
    fileName: 'file.txt',
    mimeType: 'text/plain',
    fileSize: 4,
    ...overrides,
  } as Attachment
}

function matchesScopedWhere(record: Attachment, where: unknown): boolean {
  if (!where || typeof where !== 'object') return true
  const candidate = record as unknown as Record<string, unknown>
  return Object.entries(where as Record<string, unknown>).every(([key, value]) => candidate[key] === value)
}

function createHarness(options: {
  usage?: number
  partition?: AttachmentPartition
  attachment?: Attachment | null
  storeError?: Error
  readError?: Error
  /** Bytes the storage driver returns on read. */
  readBuffer?: Buffer
  /**
   * Simulates a regression that drops the scope columns from the Attachment
   * lookup, so the authorization layer can be exercised on its own.
   */
  unscopedAttachmentLookup?: boolean
  /** Error the delegated scoped upload service raises. */
  uploadError?: unknown
  /** Simulates a container without the scoped upload service registered. */
  withoutScopedUpload?: boolean
  /** Ids of the attachment rows the storage-reference lock finds for the stored object. */
  storageReferenceIds?: string[]
  dataEngine?: { markOrmEntityChange: jest.Mock; flushOrmEntityChanges: jest.Mock } | null
  sectionSearchEventBus?: DocumentSectionSearchEventBus
  /** Rows a batched lookup can find; defaults to the single `attachment`. */
  attachments?: Attachment[]
} = {}) {
  const selectedPartition = options.partition ?? partition()
  const selectedAttachment = options.attachment === undefined ? attachment() : options.attachment
  const attachmentRows = options.attachments ?? (selectedAttachment ? [selectedAttachment] : [])
  const driver = {
    key: 'test',
    store: jest.fn(async () => {
      if (options.storeError) throw options.storeError
      return { storagePath: 'tenant-1/org-1/stored.txt' }
    }),
    read: jest.fn(async () => {
      if (options.readError) throw options.readError
      return { buffer: options.readBuffer ?? Buffer.from('file'), contentType: 'text/plain' }
    }),
    delete: jest.fn(async () => undefined),
    toLocalPath: jest.fn(),
  }
  const storageReferenceIds = options.storageReferenceIds
    ?? (selectedAttachment ? [selectedAttachment.id] : [])
  const lockedStorageReferences = jest.fn(async () => storageReferenceIds.map((id) => ({ id })))
  let whereFilters: Record<string, unknown> = {}
  const query: Record<string, unknown> = {
    where: (col: unknown, _op?: unknown, val?: unknown) => {
      if (typeof col === 'string') whereFilters[col] = val
      return query
    },
    orderBy: () => query,
    forUpdate: jest.fn(() => query),
    executeTakeFirst: async () => {
      whereFilters = {}
      return { total_size: options.usage ?? 0 }
    },
    execute: (...args: unknown[]) => {
      const filters = whereFilters
      whereFilters = {}
      return (lockedStorageReferences as (...fnArgs: unknown[]) => unknown)(filters, ...args)
    },
  }
  const db = {
    selectFrom: jest.fn(() => ({ select: () => query })),
  }
  let inTransaction = false
  const em: any = {
    findOne: jest.fn(async (entity: unknown, where: unknown) => {
      if (entity === AttachmentPartition) return selectedPartition
      if (entity !== Attachment || !selectedAttachment) return null
      if (options.unscopedAttachmentLookup) return selectedAttachment
      return matchesScopedWhere(selectedAttachment, where) ? selectedAttachment : null
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === AttachmentPartition) {
        const codes = (where.code as { $in: string[] }).$in
        return codes.includes(selectedPartition.code) ? [selectedPartition] : []
      }
      if (entity !== Attachment) return []
      const { id, ...scope } = where
      const ids = (id as { $in: string[] }).$in
      return attachmentRows.filter((row) => ids.includes(row.id) && matchesScopedWhere(row, scope))
    }),
    getKysely: () => db,
    create: jest.fn((_entity: unknown, data: unknown) => data),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => { inTransaction = true }),
    commit: jest.fn(async () => { inTransaction = false }),
    rollback: jest.fn(async () => { inTransaction = false }),
    isInTransaction: jest.fn(() => inTransaction),
  }
  em.transactional = jest.fn(async (callback: (tx: typeof em) => unknown) => callback(em))
  const factory = {
    resolveForPartition: jest.fn(async () => driver),
    resolveForAttachment: jest.fn(() => driver),
  }
  // `createScoped` delegates the whole upload to the platform's scoped upload
  // service; the double records what it was handed and can fail with any of the
  // service's machine codes.
  const scopedUpload: any = {
    upload: jest.fn(async (uploadInput: Record<string, unknown>) => {
      if (options.uploadError) throw options.uploadError
      await (uploadInput.persistLink as ((tx: unknown, id: string) => Promise<void>) | undefined)?.(em, 'attachment-1')
      return attachment({ fileName: 'stored.txt', mimeType: 'text/plain', fileSize: 4 })
    }),
  }
  const service = new DefaultAttachmentService(
    em,
    factory as unknown as StorageDriverFactory,
    () => (options.withoutScopedUpload ? null : scopedUpload),
    null,
    () => (options.dataEngine ?? null) as never,
    () => options.sectionSearchEventBus ?? null,
  )
  return { service, em, driver, factory, scopedUpload, lockedStorageReferences, lockQuery: query.forUpdate }
}

/**
 * Wires the *real* `ScopedAttachmentUploadService` behind `DefaultAttachmentService`
 * so the delegate's storage, quota and persistence paths run for real. The other
 * harness stubs `createScoped`'s delegate out entirely, which cannot exercise
 * what the delegate does with an error raised inside `persistLink`.
 */
function createDelegatingHarness() {
  const driver = {
    key: 'local',
    prepareStoragePath: jest.fn(() => 'tenant-1/org-1/upload.txt'),
    store: jest.fn(async () => ({ storagePath: 'tenant-1/org-1/upload.txt' })),
    deleteStrict: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
    toLocalPath: jest.fn(async () => ({ filePath: '/tmp/upload.txt', cleanup: async () => undefined })),
  }
  const transactionEm = {
    create: jest.fn((_entity: unknown, values: Record<string, unknown>) => values),
    persist: jest.fn(() => ({ flush: jest.fn(async () => undefined) })),
  }
  const em = {
    findOne: jest.fn(async () => partition({ requiresOcr: false })),
    transactional: jest.fn(async (work: (tx: unknown) => Promise<void>) => work(transactionEm)),
  } as unknown as EntityManager
  const quota = {
    reserve: jest.fn(async () => ({
      id: 'reservation-1',
      leaseToken: 'lease-1',
      expiresAt: new Date(Date.now() + 60_000),
    })),
    beginStorage: jest.fn(async () => undefined),
    markStored: jest.fn(async () => undefined),
    completeAttachment: jest.fn(async () => undefined),
    release: jest.fn(async () => undefined),
  }
  const factory = { resolveForPartition: jest.fn(async () => driver) } as unknown as StorageDriverFactory
  const uploadService = new ScopedAttachmentUploadService({
    em,
    dataEngine: null,
    storageDriverFactory: factory,
    attachmentQuotaService: quota as unknown as AttachmentQuotaService,
    attachmentQuotaRecoveryScheduler: jest.fn(async () => undefined),
  })
  const service = new DefaultAttachmentService(em, factory, () => uploadService)
  return { service, driver, quota, em, transactionEm, factory }
}

describe('scoped attachment storage', () => {
  const uploadOwner = { entityId: 'sync_excel:upload', recordId: 'upload-1' }
  const readInput = {
    attachmentId: 'attachment-1',
    expectedOwner: uploadOwner,
    expectedPartitionCode: 'privateAttachments',
    requirePrivatePartition: true,
    auth: { ...scopedAuth, sub: 'user-1' },
  }

  it('stores a domain-named PDF through the scoped upload service', async () => {
    const { service, driver } = createDelegatingHarness()

    await expect(service.createScoped(createInput({
      fileName: 'pitch.app.pdf',
      declaredMimeType: 'application/octet-stream',
      buffer: Buffer.from('%PDF-1.7\n'),
    }))).resolves.toMatchObject({
      fileName: 'pitch_app.pdf',
      mimeType: 'application/pdf',
    })
    expect(driver.store).toHaveBeenCalledWith(expect.objectContaining({ fileName: 'pitch_app.pdf' }))
  })

  it('stores the upload using its configured driver and commits its link in the attachment transaction', async () => {
    const { service, driver, factory, transactionEm, em } = createDelegatingHarness()
    const key = 'privateAttachments/org_org-1/tenant_tenant-1/leads.csv'
    driver.key = 's3'
    driver.prepareStoragePath.mockReturnValue(key)
    driver.store.mockResolvedValue({ storagePath: key })
    jest.mocked(em.findOne).mockResolvedValue(partition({ storageDriver: 's3', requiresOcr: true }))
    const persistLink = jest.fn()

    const created = await service.createScoped(createInput({
      ...uploadOwner,
      fileName: 'leads.csv',
      declaredMimeType: 'text/csv',
      buffer: Buffer.from('name\nAda\n'),
      requireConfiguredDriver: true,
      skipTextExtraction: true,
      persistLink,
    }))

    expect(factory.resolveForPartition).toHaveBeenCalledWith('privateAttachments', {
      tenantId: 'tenant-1', organizationId: 'org-1',
    })
    expect(driver.store).toHaveBeenCalledWith(expect.objectContaining({ storagePath: key }))
    expect(driver.toLocalPath).not.toHaveBeenCalled()
    expect(transactionEm.create).toHaveBeenCalledWith(Attachment, expect.objectContaining({
      storageDriver: 's3', storagePath: key, content: null, ...uploadOwner,
    }))
    expect(persistLink).toHaveBeenCalledWith(transactionEm, created.id)
  })

  it('refuses to write locally when the configured driver could not be resolved', async () => {
    const { service, driver, quota, em } = createDelegatingHarness()
    jest.mocked(em.findOne).mockResolvedValue(partition({ storageDriver: 's3' }))

    await expectStatus(service.createScoped(createInput({ ...uploadOwner, requireConfiguredDriver: true })), 503)
    expect(driver.store).not.toHaveBeenCalled()
    expect(quota.reserve).not.toHaveBeenCalled()
  })

  it('opens the exact scoped remote object once for both CSV parser passes', async () => {
    const key = 'privateAttachments/org_org-1/tenant_tenant-1/leads.csv'
    const { service, driver, factory } = createHarness({
      attachment: attachment({ ...uploadOwner, storagePath: key, storageDriver: 's3' }),
    })
    const directory = await fs.mkdtemp(join(tmpdir(), 'scoped-csv-test-'))
    const filePath = join(directory, 'leads.csv')
    const cleanup = jest.fn(async () => undefined)
    await fs.writeFile(filePath, 'name\nAda\n')
    driver.key = 's3'
    driver.toLocalPath.mockResolvedValue({ filePath, cleanup })
    try {
      const source = await service.openScoped(readInput)
      await expect(text(source.openStream())).resolves.toBe('name\nAda\n')
      await expect(text(source.openStream())).resolves.toBe('name\nAda\n')
      await source.release()
      expect(factory.resolveForPartition).toHaveBeenCalledWith('privateAttachments', {
        tenantId: 'tenant-1', organizationId: 'org-1',
      })
      expect(driver.toLocalPath).toHaveBeenCalledTimes(1)
      expect(driver.toLocalPath).toHaveBeenCalledWith('privateAttachments', key)
      expect(cleanup).toHaveBeenCalledTimes(1)
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })

  it('uses the recorded local path and legacy inline CSV only for the matching private upload', async () => {
    const legacy = attachment({
      ...uploadOwner,
      storageDriver: 's3',
      storagePath: 'org_org-1/tenant_tenant-1/1700000000000_123456abcdef_leads.csv',
      storageMetadata: {
        module: 'sync_excel', temporary: true, uploadId: 'upload-1',
        inlineCsvBase64: Buffer.from('name\nAda\n').toString('base64'),
      },
    })
    const { service, factory, driver } = createHarness({ attachment: legacy })
    driver.toLocalPath.mockRejectedValue(new Error('[internal] Legacy file missing'))

    await expectStatus(service.openScoped({ ...readInput, expectedOwner: { ...uploadOwner, recordId: 'other' } }), 404)
    await expectStatus(service.openScoped({ ...readInput, auth: { ...readInput.auth, orgId: 'other' } }), 404)
    expect(driver.toLocalPath).not.toHaveBeenCalled()

    const source = await service.openScoped(readInput)
    await expect(text(source.openStream())).resolves.toBe('name\nAda\n')
    expect(factory.resolveForAttachment).toHaveBeenCalledWith('local')
    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })
})

function createInput(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    entityId: 'documents:document',
    recordId: 'document-1',
    partitionCode: 'privateAttachments',
    fileName: 'file.txt',
    declaredMimeType: 'text/plain',
    buffer: Buffer.from('file'),
    assignments: [{ type: 'documents:document', id: 'document-1' }],
    ...overrides,
  }
}

async function expectStatus(promise: Promise<unknown>, status: number) {
  await expect(promise).rejects.toMatchObject<Partial<CrudHttpError>>({ status })
}

beforeEach(() => {
  jest.mocked(purgeDocumentStructure).mockClear()
  jest.mocked(enqueuePurgedSectionSearchDelete).mockClear()
})

function purgeWithIndexedSections(sectionIds: string[]) {
  jest.mocked(purgeDocumentStructure).mockResolvedValueOnce({
    extractionCount: 1,
    sectionCount: sectionIds.length,
    indexedSectionIds: sectionIds,
  })
}

describe('DefaultAttachmentService', () => {
  it.each([['strict', 503], ['legacy', 500]] as const)('%s preserves its missing-partition response', async (policy, status) => {
    const priorPolicy = process.env.OM_ATTACHMENT_STORAGE_POLICY
    process.env.OM_ATTACHMENT_STORAGE_POLICY = policy
    const { service, em, factory } = createHarness()
    em.findOne.mockImplementation(async (entity: unknown) => entity === Attachment ? attachment() : null)
    try {
      await expectStatus(service.readScoped({
        attachmentId: 'attachment-1', auth: scopedAuth,
        expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      }), status)
      expect(factory.resolveForPartition).not.toHaveBeenCalled()
    } finally {
      if (priorPolicy === undefined) delete process.env.OM_ATTACHMENT_STORAGE_POLICY
      else process.env.OM_ATTACHMENT_STORAGE_POLICY = priorPolicy
    }
  })

  it('preserves a typed storage error raised during a scoped provider read', async () => {
    const error = new AttachmentStorageConfigurationError('invalid_config')
    const { service } = createHarness({ readError: error })
    await expect(service.readScoped({
      attachmentId: 'attachment-1', auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    })).rejects.toBe(error)
  })

  afterEach(() => {
    delete process.env.OM_ATTACHMENT_MAX_UPLOAD_MB
    delete process.env.OM_ATTACHMENT_TENANT_QUOTA_MB
  })

  // `createScoped` used to run its own quota check on a different advisory-lock
  // key that counted only committed rows, so it could not see an in-flight
  // reservation from the public attachment route and the two paths could
  // jointly exceed a tenant's quota. It now delegates to the one service that
  // owns the fenced reservation lease.
  it('delegates the upload to the shared scoped upload service', async () => {
    const { service, scopedUpload, driver } = createHarness()

    await expect(service.createScoped(createInput())).resolves.toMatchObject({
      id: 'attachment-1',
      fileName: 'stored.txt',
      mimeType: 'text/plain',
      fileSize: 4,
    })

    expect(scopedUpload.upload).toHaveBeenCalledTimes(1)
    // No second quota mechanism and no direct provider write from this service.
    expect(driver.store).not.toHaveBeenCalled()
  })

  it('requires a private partition and forwards the module link callback', async () => {
    const { service, scopedUpload } = createHarness()
    const persistLink = jest.fn(async () => undefined)

    await service.createScoped(createInput({ persistLink }))

    expect(scopedUpload.upload).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      entityId: 'documents:document',
      recordId: 'document-1',
      partitionCode: 'privateAttachments',
      requirePrivatePartition: true,
      persistLink,
    }))
    // The link must be written inside the delegate's transaction.
    expect(persistLink).toHaveBeenCalledTimes(1)
  })

  it('a system-generated file uses its own size cap in place of the upload cap', async () => {
    process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = '0.000001'
    const { service, scopedUpload } = createHarness()

    await expectStatus(service.createScoped(createInput({ buffer: Buffer.from('file') })), 413)
    expect(scopedUpload.upload).not.toHaveBeenCalled()

    await service.createScoped(createInput({ buffer: Buffer.from('file'), maxBytes: 1024 }))
    expect(scopedUpload.upload).toHaveBeenCalledWith(expect.objectContaining({ maxBytes: 1024 }))

    await expectStatus(service.createScoped(createInput({ buffer: Buffer.from('file'), maxBytes: 2 })), 413)
  })

  it.each([
    ['quota_exceeded', 413],
    ['quota_target_exists', 409],
    ['dangerous_executable', 400],
    ['active_content', 400],
    ['storage_failed', 500],
    ['persistence_failed', 500],
  ] as const)('maps the delegated %s failure to %i', async (code, status) => {
    const uploadError = Object.assign(new Error(code), {
      code,
      status,
      [Symbol.for('@open-mercato/ScopedAttachmentUploadError')]: true,
    })
    const { service } = createHarness({ uploadError })

    await expectStatus(service.createScoped(createInput()), status)
  })

  it.each([
    ['dangerous_executable', 400, 'Executable file types are not allowed as attachments.'],
    ['max_upload_size', 413, 'Attachment exceeds the maximum upload size.'],
    ['active_content', 400, 'Active content uploads are not allowed.'],
    ['partition_unavailable', 403, 'Attachment partition is not available for this scope.'],
    ['quota_exceeded', 413, 'Attachment storage quota exceeded for this tenant.'],
    ['quota_target_exists', 409, 'The target storage path already exists.'],
    ['quota_unavailable', 500, 'Storage quota accounting is unavailable.'],
    ['quota_recovery_unsupported', 500, 'Storage driver cannot participate in quota recovery.'],
    ['storage_failed', 500, 'Failed to store the attachment file.'],
    ['persistence_failed', 500, 'Failed to persist attachment.'],
  ] as const)('puts the %s code next to the translated error', async (code, status, message) => {
    const uploadError = Object.assign(new Error(code), {
      code,
      status,
      [Symbol.for('@open-mercato/ScopedAttachmentUploadError')]: true,
    })
    const { service } = createHarness({ uploadError })

    await expect(service.createScoped(createInput())).rejects.toMatchObject({
      status,
      body: { error: message, code },
    })
  })

  it('puts dangerous_executable and max_upload_size codes on validateUpload failures', () => {
    const { service } = createHarness()
    const capture = (input: Parameters<typeof service.validateUpload>[0]) => {
      try {
        service.validateUpload(input)
      } catch (error) {
        return error as CrudHttpError
      }
      throw new Error('validateUpload accepted the input')
    }
    expect(capture({ fileName: 'invoice.pdf.exe' })).toMatchObject({
      status: 400, body: { error: 'Executable file types are not allowed as attachments.', code: 'dangerous_executable' },
    })
    process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = '1'
    expect(capture({ fileSize: 2 * 1024 * 1024 })).toMatchObject({
      status: 413, body: { error: 'Attachment exceeds the maximum upload size.', code: 'max_upload_size' },
    })
    expect(capture({ contentLength: String(1024 * 1024 * 1024) })).toMatchObject({
      status: 413, body: { code: 'max_upload_size' },
    })
  })

  it('reports the code from the createScoped pre-upload validation too', async () => {
    const { service, scopedUpload } = createHarness()

    await expect(service.createScoped(createInput({ fileName: 'tool.exe' }))).rejects.toMatchObject({
      status: 400, body: { code: 'dangerous_executable' },
    })
    expect(scopedUpload.upload).not.toHaveBeenCalled()
  })

  it('leaves the default text-extraction mode to the upload service and returns no content', async () => {
    const { service, scopedUpload } = createHarness()

    const created = await service.createScoped(createInput())

    expect(scopedUpload.upload).toHaveBeenCalledWith(expect.objectContaining({ textExtraction: undefined }))
    expect(created).not.toHaveProperty('content')
  })

  it('passes a null text-extraction mode through, so the upload service rejects it instead of defaulting', async () => {
    const { service } = createDelegatingHarness()

    await expect(
      service.createScoped(createInput({ textExtraction: null as unknown as 'partition' })),
    ).rejects.toThrow(TypeError)
  })

  it('returns the extracted text in return mode and still hands it to the caller persistLink', async () => {
    const { service, scopedUpload, em } = createHarness()
    scopedUpload.upload.mockImplementation(async (uploadInput: Record<string, unknown>) => {
      const link = uploadInput.persistLink as (tx: unknown, id: string, extras?: { content: string | null }) => Promise<void>
      await link(em, 'attachment-1', { content: 'invoice total 42' })
      return attachment({ content: null })
    })
    const persistLink = jest.fn(async () => undefined)

    const created = await service.createScoped(createInput({ textExtraction: 'return', persistLink }))

    expect(scopedUpload.upload).toHaveBeenCalledWith(expect.objectContaining({ textExtraction: 'return' }))
    expect(persistLink).toHaveBeenCalledWith(em, 'attachment-1', { content: 'invoice total 42' })
    expect(created.content).toBe('invoice total 42')
  })

  it('returns content in return mode without a caller persistLink, through the real upload service', async () => {
    const { service, em } = createDelegatingHarness()

    const created = await service.createScoped(createInput({ textExtraction: 'return' }))

    expect(created.content).toBe('delegated extracted text')
    const transactional = (em as unknown as { transactional: jest.Mock }).transactional
    expect(transactional).toHaveBeenCalledTimes(1)
  })

  it('returns no content in none mode', async () => {
    const { service, scopedUpload } = createHarness()

    const created = await service.createScoped(createInput({ textExtraction: 'none' }))

    expect(scopedUpload.upload).toHaveBeenCalledWith(expect.objectContaining({ textExtraction: 'none' }))
    expect(created).not.toHaveProperty('content')
  })

  it('rethrows a non-upload error unchanged', async () => {
    const { service } = createHarness({ uploadError: new Error('database unavailable') })

    await expect(service.createScoped(createInput())).rejects.toThrow('database unavailable')
  })

  it('refuses to upload when the scoped upload service is not registered', async () => {
    const { service, driver } = createHarness({ withoutScopedUpload: true })

    await expectStatus(service.createScoped(createInput()), 500)

    expect(driver.store).not.toHaveBeenCalled()
  })

  // Every other test in this file — and every Documents-side test — replaces
  // `createScoped`'s delegate with a double, so none of them reach the real
  // persistence catch. This one wires the actual upload service in, because the
  // regression it guards lived there: the catch discarded the caught error and
  // reported `persistence_failed` (500) for a 403 the caller raised on purpose
  // inside `persistLink`.
  it('preserves a 403 raised inside persistLink and still compensates storage', async () => {
    const { service, driver, quota } = createDelegatingHarness()
    const persistLink = jest.fn(async () => {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    })

    await expect(service.createScoped(createInput({ persistLink }))).rejects.toMatchObject({
      status: 403,
      body: { error: 'Forbidden' },
    })

    expect(persistLink).toHaveBeenCalledTimes(1)
    expect(driver.deleteStrict).toHaveBeenCalledWith('privateAttachments', 'tenant-1/org-1/upload.txt')
    expect(quota.release).toHaveBeenCalledWith('reservation-1', 'lease-1')
  })

  it('still reports a genuine persistence failure as a 500', async () => {
    const { service, driver, quota } = createDelegatingHarness()
    const persistLink = jest.fn(async () => {
      throw new Error('db unavailable')
    })

    await expectStatus(service.createScoped(createInput({ persistLink })), 500)

    expect(driver.deleteStrict).toHaveBeenCalledWith('privateAttachments', 'tenant-1/org-1/upload.txt')
    expect(quota.release).toHaveBeenCalledWith('reservation-1', 'lease-1')
  })

  it('scopes the attachment lookup to the caller tenant and organization', async () => {
    const { service, em, factory } = createHarness({
      attachment: attachment({ tenantId: 'tenant-2', organizationId: 'org-2' }),
    })

    await expectStatus(service.readScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    }), 404)

    const attachmentLookup = em.findOne.mock.calls.find(([entity]: unknown[]) => entity === Attachment)
    expect(attachmentLookup?.[1]).toEqual({
      id: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('still rejects a foreign-scope row when the scoped lookup filter regresses', async () => {
    const { service, factory } = createHarness({
      attachment: attachment({ tenantId: 'tenant-2', organizationId: 'org-2' }),
      unscopedAttachmentLookup: true,
    })

    await expectStatus(service.readScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    }), 403)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('does not let an isSuperAdmin flag read an attachment outside the requested scope', async () => {
    const { service, factory } = createHarness({
      attachment: attachment({ tenantId: 'tenant-2', organizationId: 'org-2' }),
    })

    await expectStatus(service.readScoped({
      attachmentId: 'attachment-1',
      auth: { ...scopedAuth, isSuperAdmin: true },
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    }), 404)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('does not let a superadmin role name read an attachment outside the requested scope', async () => {
    const { service, factory } = createHarness({
      attachment: attachment({ tenantId: 'tenant-2', organizationId: 'org-2' }),
    })

    await expectStatus(service.readScoped({
      attachmentId: 'attachment-1',
      auth: { ...scopedAuth, roles: ['superadmin'] },
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    }), 404)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('does not serve a global attachment row to a tenant-scoped caller', async () => {
    const { service, factory } = createHarness({
      attachment: attachment({ tenantId: null, organizationId: null }),
    })

    await expectStatus(service.readScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    }), 404)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('rejects a public partition when a private module partition is required', async () => {
    const { service, factory } = createHarness({ partition: partition({ isPublic: true }) })

    await expectStatus(service.readScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      requirePrivatePartition: true,
    }), 403)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('rejects a partition owned by another tenant before reading storage', async () => {
    const { service, factory } = createHarness({
      partition: partition({ tenantId: 'tenant-2', organizationId: 'org-2' }),
    })

    await expectStatus(service.readScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    }), 403)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('rejects an attachment whose owner assignment does not match the document', async () => {
    const { service, factory } = createHarness({
      attachment: attachment({
        storageMetadata: { assignments: [{ type: 'documents:document', id: 'document-2' }] },
      }),
    })

    await expectStatus(service.readScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    }), 404)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('describes a readable attachment without reading its bytes', async () => {
    const { service, factory } = createHarness()

    await expect(service.describeScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    })).resolves.toEqual({
      id: 'attachment-1',
      fileName: 'file.txt',
      mimeType: 'text/plain',
      fileSize: 4,
      partitionCode: 'privateAttachments',
    })
    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('applies the readScoped checks when describing an attachment', async () => {
    const foreign = createHarness({ attachment: attachment({ tenantId: 'tenant-2', organizationId: 'org-2' }) })
    await expectStatus(foreign.service.describeScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    }), 404)

    const otherOwner = createHarness()
    await expectStatus(otherOwner.service.describeScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-2' },
    }), 404)

    const publicPartition = createHarness({ partition: partition({ isPublic: true }) })
    await expectStatus(publicPartition.service.describeScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      requirePrivatePartition: true,
    }), 403)
  })

  it('describes several attachments with one query for the rows and one for their partitions', async () => {
    const { service, em, factory } = createHarness({
      attachments: [
        attachment(),
        attachment({ id: 'attachment-2', fileName: 'invoice.pdf', mimeType: 'application/pdf', fileSize: 9 }),
      ],
    })

    await expect(service.describeManyScoped({
      auth: scopedAuth,
      items: [
        { attachmentId: 'attachment-2', expectedOwner: { entityId: 'documents:document', recordId: 'document-1' } },
        { attachmentId: 'attachment-1', expectedOwner: { entityId: 'documents:document', recordId: 'document-1' } },
      ],
    })).resolves.toEqual([
      { id: 'attachment-2', fileName: 'invoice.pdf', mimeType: 'application/pdf', fileSize: 9, partitionCode: 'privateAttachments' },
      { id: 'attachment-1', fileName: 'file.txt', mimeType: 'text/plain', fileSize: 4, partitionCode: 'privateAttachments' },
    ])
    expect(em.find).toHaveBeenCalledTimes(2)
    expect(em.find).toHaveBeenCalledWith(
      Attachment,
      { id: { $in: ['attachment-2', 'attachment-1'] }, tenantId: 'tenant-1', organizationId: 'org-1' },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(em.findOne).not.toHaveBeenCalled()
    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('applies the describeScoped checks to every item of a batch', async () => {
    const owner = { entityId: 'documents:document', recordId: 'document-1' }
    const foreign = createHarness({
      attachments: [attachment(), attachment({ id: 'attachment-2', tenantId: 'tenant-2', organizationId: 'org-2' })],
    })
    await expectStatus(foreign.service.describeManyScoped({
      auth: scopedAuth,
      items: [{ attachmentId: 'attachment-1', expectedOwner: owner }, { attachmentId: 'attachment-2', expectedOwner: owner }],
    }), 404)

    const otherOwner = createHarness({ attachments: [attachment(), attachment({ id: 'attachment-2', recordId: 'document-2' })] })
    await expectStatus(otherOwner.service.describeManyScoped({
      auth: scopedAuth,
      items: [{ attachmentId: 'attachment-1', expectedOwner: owner }, { attachmentId: 'attachment-2', expectedOwner: owner }],
    }), 404)

    const publicPartition = createHarness({ partition: partition({ isPublic: true }) })
    await expectStatus(publicPartition.service.describeManyScoped({
      auth: scopedAuth,
      items: [{ attachmentId: 'attachment-1', expectedOwner: owner, requirePrivatePartition: true }],
    }), 403)
  })

  it('resolves the access context once per batch', async () => {
    const { em, factory } = createHarness({
      attachments: [attachment(), attachment({ id: 'attachment-2' })],
    })
    const resolveAccessContext = jest.fn(() => undefined as unknown as AttachmentAccessContext)
    const service = new DefaultAttachmentService(em, factory, () => null, resolveAccessContext)
    const owner = { entityId: 'documents:document', recordId: 'document-1' }

    await service.describeManyScoped({
      auth: scopedAuth,
      items: [{ attachmentId: 'attachment-1', expectedOwner: owner }, { attachmentId: 'attachment-2', expectedOwner: owner }],
    })

    expect(resolveAccessContext).toHaveBeenCalledTimes(1)
  })

  it('describes an empty batch without querying', async () => {
    const { service, em } = createHarness()

    await expect(service.describeManyScoped({ auth: scopedAuth, items: [] })).resolves.toEqual([])
    expect(em.find).not.toHaveBeenCalled()
  })

  it('maps storage read failures to a not-found response', async () => {
    const { service } = createHarness({ readError: new Error('provider unavailable') })

    await expectStatus(service.readScoped({
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    }), 404)
  })

  describe('readScopedStream', () => {
    const streamInput = {
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
      forceDownload: true,
    }
    const collect = async (stream: NodeJS.ReadableStream) => {
      const chunks: Buffer[] = []
      for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer))
      return Buffer.concat(chunks)
    }

    it('streams through the driver readStream without a buffered read', async () => {
      const { service, driver } = createHarness()
      const readStream = jest.fn(async () => Readable.from([Buffer.from('streamed')]))
      Object.assign(driver, { readStream })

      const result = await service.readScopedStream(streamInput)

      expect(readStream).toHaveBeenCalledWith('privateAttachments', 'tenant-1/org-1/file.txt')
      expect(driver.read).not.toHaveBeenCalled()
      // The driver stream carries no size: it comes from the attachment row.
      expect(result).toMatchObject({ size: 4, contentType: 'application/octet-stream' })
      expect(result.contentDisposition).toContain('attachment')
      await expect(collect(result.stream)).resolves.toEqual(Buffer.from('streamed'))
    })

    it('falls back to a buffered read for a driver without readStream', async () => {
      const { service, driver } = createHarness()

      const result = await service.readScopedStream(streamInput)

      expect(driver.read).toHaveBeenCalledTimes(1)
      expect(result.size).toBe(4)
      await expect(collect(result.stream)).resolves.toEqual(Buffer.from('file'))
    })

    it('maps a storage failure to 404 and checks access before storage', async () => {
      const failing = createHarness({ readError: new Error('provider unavailable') })
      await expectStatus(failing.service.readScopedStream(streamInput), 404)

      const foreign = createHarness({ attachment: attachment({ tenantId: 'tenant-2', organizationId: 'org-2' }) })
      await expectStatus(foreign.service.readScopedStream(streamInput), 404)
      expect(foreign.factory.resolveForPartition).not.toHaveBeenCalled()
    })
  })

  describe('resolveScopedDownloadUrl', () => {
    const urlInput = {
      attachmentId: 'attachment-1',
      auth: scopedAuth,
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
      forceDownload: true,
    }

    it('returns null when the storage driver cannot sign URLs', async () => {
      const { service, driver } = createHarness()
      await expect(service.resolveScopedDownloadUrl(urlInput)).resolves.toBeNull()
      expect(driver.read).not.toHaveBeenCalled()
    })

    it('signs a short-lived URL with the download headers readScoped would send', async () => {
      const { service, driver } = createHarness()
      const getDownloadUrl = jest.fn(async () => 'https://bucket.example/file?sig=1')
      Object.assign(driver, { getDownloadUrl })
      const before = Date.now()

      const result = await service.resolveScopedDownloadUrl(urlInput)

      expect(result?.url).toBe('https://bucket.example/file?sig=1')
      expect(result!.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 60_000)
      expect(getDownloadUrl).toHaveBeenCalledWith('privateAttachments', 'tenant-1/org-1/file.txt', {
        contentType: 'application/octet-stream',
        contentDisposition: expect.stringContaining('attachment'),
        expiresInSeconds: 60,
      })
      expect(driver.read).not.toHaveBeenCalled()
    })

    it('checks access before signing and maps a signing failure to 404', async () => {
      const foreign = createHarness({ attachment: attachment({ tenantId: 'tenant-2', organizationId: 'org-2' }) })
      await expectStatus(foreign.service.resolveScopedDownloadUrl(urlInput), 404)
      expect(foreign.factory.resolveForPartition).not.toHaveBeenCalled()

      const failing = createHarness()
      Object.assign(failing.driver, { getDownloadUrl: jest.fn(async () => { throw new Error('endpoint unsafe') }) })
      await expectStatus(failing.service.resolveScopedDownloadUrl(urlInput), 404)
    })
  })

  it('rejects a chunked multipart body once the bounded stream exceeds the cap', async () => {
    process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = '0.001'
    const { service } = createHarness()
    const boundary = 'bounded-upload'
    const chunk = new Uint8Array(600_000)
    const request = new Request('http://localhost/upload', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(chunk)
          controller.enqueue(chunk)
          controller.close()
        },
      }),
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })

    await expectStatus(service.readUploadForm(request), 413)
  })

  it('rejects malformed content-length before reading multipart bytes', async () => {
    const { service } = createHarness()
    const request = new Request('http://localhost/upload', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=bad-length',
        'content-length': 'invalid',
      },
      body: 'ignored',
    })

    await expectStatus(service.readUploadForm(request), 413)
  })

  it('releases an exactly-owned attachment from storage and quota accounting', async () => {
    const { service, driver, em } = createHarness()

    await service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
      expectedPartitionCode: 'privateAttachments',
    })

    expect(driver.delete).toHaveBeenCalledWith('privateAttachments', 'tenant-1/org-1/file.txt')
    expect(em.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'attachment-1' }))
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(em.flush.mock.invocationCallOrder[0]).toBeLessThan(driver.delete.mock.invocationCallOrder[0])
    expect(purgeDocumentStructure).toHaveBeenCalledWith(
      em,
      { attachmentId: 'attachment-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      { flush: false },
    )
    expect(jest.mocked(purgeDocumentStructure).mock.invocationCallOrder[0]).toBeLessThan(
      em.flush.mock.invocationCallOrder[0],
    )
  })

  it('clears cached thumbnails of a released attachment, also when the bytes stay', async () => {
    mockClearThumbnailCache.mockClear()
    const { service, em } = createHarness({ storageReferenceIds: ['attachment-1', 'attachment-copy'] })

    await service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    })

    expect(mockClearThumbnailCache).toHaveBeenCalledWith('privateAttachments', 'attachment-1')
    expect(em.commit.mock.invocationCallOrder[0]).toBeLessThan(mockClearThumbnailCache.mock.invocationCallOrder[0])
  })

  it('clears cached thumbnails in the deferred release only from its cleanup after commit', async () => {
    mockClearThumbnailCache.mockClear()
    const { service, em } = createHarness()
    let cleanup: (() => Promise<void>) | void = undefined

    await withAtomicFlush(em, [async () => {
      cleanup = await service.releaseScoped({
        attachmentId: 'attachment-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
        expectedAssignment: { type: 'documents:document', id: 'document-1' },
      }, { em, flush: false })
    }], { transaction: true, label: 'attachments.release' })

    expect(mockClearThumbnailCache).not.toHaveBeenCalled()
    await cleanup!()
    expect(mockClearThumbnailCache).toHaveBeenCalledWith('privateAttachments', 'attachment-1')
  })

  it('does not clear thumbnails when a release is refused', async () => {
    mockClearThumbnailCache.mockClear()
    const { service } = createHarness({ storageReferenceIds: [] })

    await expectStatus(service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    }), 404)

    expect(mockClearThumbnailCache).not.toHaveBeenCalled()
  })

  it('keeps provider bytes another attachment row still references', async () => {
    const { service, driver, em, lockedStorageReferences } = createHarness({
      storageReferenceIds: ['attachment-1', 'attachment-copy'],
    })

    await service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    })

    expect(lockedStorageReferences).toHaveBeenCalledTimes(1)
    expect(em.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'attachment-1' }))
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(driver.delete).not.toHaveBeenCalled()
  })

  it('keeps provider bytes in the deferred cleanup while another row references them', async () => {
    const { service, driver, em, lockQuery } = createHarness({
      storageReferenceIds: ['attachment-1', 'attachment-copy'],
    })
    let cleanup: (() => Promise<void>) | void = async () => undefined

    await withAtomicFlush(em, [async () => {
      cleanup = await service.releaseScoped({
        attachmentId: 'attachment-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
        expectedAssignment: { type: 'documents:document', id: 'document-1' },
      }, { em, flush: false })
    }], { transaction: true, label: 'attachments.release' })

    expect(lockQuery).toHaveBeenCalledTimes(1)
    expect(em.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'attachment-1' }))
    expect(cleanup).toEqual(expect.any(Function))
    await cleanup()
    expect(driver.delete).not.toHaveBeenCalled()
  })

  it('reports not found when a concurrent release already removed the row', async () => {
    const { service, driver, em } = createHarness({ storageReferenceIds: [] })

    await expectStatus(service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    }), 404)

    expect(em.remove).not.toHaveBeenCalled()
    expect(driver.delete).not.toHaveBeenCalled()
  })

  it('does not release an attachment carrying another assignment', async () => {
    const { service, driver, em } = createHarness({
      attachment: attachment({
        storageMetadata: {
          assignments: [
            { type: 'documents:document', id: 'document-1' },
            { type: 'messages:message', id: 'message-1' },
          ],
        },
      }),
    })

    await expectStatus(service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    }), 409)

    expect(driver.delete).not.toHaveBeenCalled()
    expect(em.remove).not.toHaveBeenCalled()
    expect(purgeDocumentStructure).not.toHaveBeenCalled()
  })

  // `expectedAssignment` is a required field, but this service is resolved
  // through untyped DI and consumed through structural ports in other packages,
  // so an omitted assignment must fail closed rather than destroy an attachment
  // another record still links to.
  it('refuses to release when no expected assignment proves exclusive ownership', async () => {
    const { service, driver, em } = createHarness({
      attachment: attachment({
        storageMetadata: {
          assignments: [
            { type: 'documents:document', id: 'document-1' },
            { type: 'messages:message', id: 'message-1' },
          ],
        },
      }),
    })
    const releaseWithoutAssignment = {
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    } as Parameters<typeof service.releaseScoped>[0]

    await expectStatus(service.releaseScoped(releaseWithoutAssignment), 500)

    expect(driver.delete).not.toHaveBeenCalled()
    expect(em.remove).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('defers provider deletion until the owning transaction commits', async () => {
    const { service, driver, em } = createHarness()
    let cleanup: (() => Promise<void>) | void = undefined

    await withAtomicFlush(em, [async () => {
      cleanup = await service.releaseScoped({
        attachmentId: 'attachment-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
        expectedAssignment: { type: 'documents:document', id: 'document-1' },
      }, { em, flush: false })
      expect(driver.delete).not.toHaveBeenCalled()
      expect(purgeDocumentStructure).toHaveBeenCalledWith(
        em,
        { attachmentId: 'attachment-1', tenantId: 'tenant-1', organizationId: 'org-1' },
        { flush: false },
      )
    }], { transaction: true, label: 'attachments.release' })

    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(driver.delete).not.toHaveBeenCalled()
    expect(cleanup).toEqual(expect.any(Function))
    await cleanup!()
    expect(driver.delete).toHaveBeenCalledTimes(1)
    expect(em.commit.mock.invocationCallOrder[0]).toBeLessThan(driver.delete.mock.invocationCallOrder[0])
  })

  it('never deletes provider bytes when a later transaction phase rolls back', async () => {
    const { service, driver, em } = createHarness()
    let cleanup: (() => Promise<void>) | void = undefined

    await expect(withAtomicFlush(em, [
      async () => { cleanup = await service.releaseScoped({
        attachmentId: 'attachment-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
        expectedAssignment: { type: 'documents:document', id: 'document-1' },
      }, { em, flush: false }) },
      () => { throw new Error('later document mutation failed') },
    ], { transaction: true, label: 'attachments.release' })).rejects.toThrow('later document mutation failed')

    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(cleanup).toEqual(expect.any(Function))
    expect(driver.delete).not.toHaveBeenCalled()
  })

  it('keeps the deprecated deferred release outside a transaction working with an unlocked reference check', async () => {
    mockLoggerWarn.mockClear()
    const { service, driver, em, lockedStorageReferences, lockQuery } = createHarness({
      storageReferenceIds: ['attachment-1', 'attachment-copy'],
    })

    const cleanup = await service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    }, { em, flush: false })

    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('[deprecated]'),
      expect.objectContaining({ attachmentId: 'attachment-1' }),
    )
    expect(lockedStorageReferences).toHaveBeenCalledTimes(1)
    expect(lockQuery).not.toHaveBeenCalled()
    expect(em.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'attachment-1' }))
    expect(em.flush).not.toHaveBeenCalled()
    expect(cleanup).toEqual(expect.any(Function))
    await cleanup!()
    expect(driver.delete).not.toHaveBeenCalled()
  })

  it('returns provider cleanup from the deprecated deferred release outside a transaction for the last reference', async () => {
    mockLoggerWarn.mockClear()
    const { service, driver, em, lockQuery } = createHarness()

    const cleanup = await service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    }, { em, flush: false })

    expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
    expect(lockQuery).not.toHaveBeenCalled()
    expect(em.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'attachment-1' }))
    expect(driver.delete).not.toHaveBeenCalled()
    expect(typeof cleanup).toBe('function')
    await (cleanup as () => Promise<void>)()
    expect(driver.delete).toHaveBeenCalledWith('privateAttachments', 'tenant-1/org-1/file.txt')
  })

  it('rejects immediate release inside an ambient transaction', async () => {
    const { service, driver, em } = createHarness()
    await em.begin()

    await expectStatus(service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    }), 500)

    expect(em.remove).not.toHaveBeenCalled()
    expect(driver.delete).not.toHaveBeenCalled()
  })
  it('queues section search cleanup only after its own release transaction commits', async () => {
    const { service, driver, em } = createHarness()
    purgeWithIndexedSections(['section-1', 'section-2'])

    await service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    })

    expect(enqueuePurgedSectionSearchDelete).toHaveBeenCalledWith(
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      ['section-1', 'section-2'],
    )
    expect(em.commit.mock.invocationCallOrder[0]).toBeLessThan(
      jest.mocked(enqueuePurgedSectionSearchDelete).mock.invocationCallOrder[0],
    )
    expect(driver.delete).toHaveBeenCalledTimes(1)
  })

  it('queues section search cleanup from the deferred callback after the owning transaction commits', async () => {
    const { service, driver, em } = createHarness({
      storageReferenceIds: ['attachment-1', 'attachment-copy'],
    })
    purgeWithIndexedSections(['section-1'])
    let cleanup: (() => Promise<void>) | void = undefined

    await withAtomicFlush(em, [async () => {
      cleanup = await service.releaseScoped({
        attachmentId: 'attachment-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
        expectedAssignment: { type: 'documents:document', id: 'document-1' },
      }, { em, flush: false })
    }], { transaction: true, label: 'attachments.release' })

    expect(enqueuePurgedSectionSearchDelete).not.toHaveBeenCalled()
    expect(cleanup).toEqual(expect.any(Function))
    await cleanup!()
    expect(enqueuePurgedSectionSearchDelete).toHaveBeenCalledWith(
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      ['section-1'],
    )
    expect(driver.delete).not.toHaveBeenCalled()
  })

  it('never queues section search cleanup when the owning transaction rolls back', async () => {
    const { service, em } = createHarness()
    purgeWithIndexedSections(['section-1'])

    await expect(withAtomicFlush(em, [
      async () => { await service.releaseScoped({
        attachmentId: 'attachment-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
        expectedAssignment: { type: 'documents:document', id: 'document-1' },
      }, { em, flush: false }) },
      () => { throw new Error('later document mutation failed') },
    ], { transaction: true, label: 'attachments.release' })).rejects.toThrow('later document mutation failed')

    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(enqueuePurgedSectionSearchDelete).not.toHaveBeenCalled()
  })

  it('emits the attachment deleted CRUD side effect once after its own release commits', async () => {
    mockClearThumbnailCache.mockClear()
    const dataEngine = { markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn(async () => undefined) }
    const { service, em } = createHarness({ dataEngine })

    await service.releaseScoped({
      attachmentId: 'attachment-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
      expectedAssignment: { type: 'documents:document', id: 'document-1' },
    })

    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledTimes(1)
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'deleted',
      entity: expect.objectContaining({ id: 'attachment-1' }),
      identifiers: { id: 'attachment-1', organizationId: 'org-1', tenantId: 'tenant-1' },
      events: attachmentCrudEvents,
      indexer: attachmentCrudIndexer,
    }))
    expect(dataEngine.flushOrmEntityChanges).toHaveBeenCalledTimes(1)
    expect(em.commit.mock.invocationCallOrder[0]).toBeLessThan(
      dataEngine.markOrmEntityChange.mock.invocationCallOrder[0],
    )
    expect(mockClearThumbnailCache).toHaveBeenCalledWith('privateAttachments', 'attachment-1')
  })

  it('emits the attachment deleted CRUD side effect only from the deferred cleanup after commit', async () => {
    const dataEngine = { markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn(async () => undefined) }
    const { service, em, driver } = createHarness({ dataEngine })
    let cleanup: (() => Promise<void>) | void = undefined

    await withAtomicFlush(em, [async () => {
      cleanup = await service.releaseScoped({
        attachmentId: 'attachment-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
        expectedAssignment: { type: 'documents:document', id: 'document-1' },
      }, { em, flush: false })
    }], { transaction: true, label: 'attachments.release' })

    expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
    await cleanup!()
    expect(driver.delete).toHaveBeenCalledTimes(1)
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledTimes(1)
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted' }))
    expect(dataEngine.flushOrmEntityChanges).toHaveBeenCalledTimes(1)
  })

  it('never emits the attachment deleted side effect when the owning transaction rolls back', async () => {
    const dataEngine = { markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn(async () => undefined) }
    const { service, em } = createHarness({ dataEngine })

    await expect(withAtomicFlush(em, [
      async () => { await service.releaseScoped({
        attachmentId: 'attachment-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
        expectedAssignment: { type: 'documents:document', id: 'document-1' },
      }, { em, flush: false }) },
      () => { throw new Error('later document mutation failed') },
    ], { transaction: true, label: 'attachments.release' })).rejects.toThrow('later document mutation failed')

    expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })
})

describe('DefaultAttachmentService.readScopedForOwner', () => {
  const ATTACHMENT_ID = '7f1c2a9e-5b3d-4e8f-9a1b-2c3d4e5f6a7b'
  const ownerInput = {
    attachmentId: ATTACHMENT_ID,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    expectedPartitionCode: 'privateAttachments',
  }
  const ownedAttachment = (overrides: Record<string, unknown> = {}) => attachment({ id: ATTACHMENT_ID, ...overrides })

  it('reads the owner\'s attachment without a principal, scoped at the database boundary', async () => {
    const { service, em } = createHarness({ attachment: ownedAttachment() })

    const result = await service.readScopedForOwner(ownerInput)

    expect(result.buffer.toString('utf8')).toBe('file')
    expect(result.contentDisposition).toMatch(/^attachment;/)
    const attachmentLookup = em.findOne.mock.calls.find(([entity]: unknown[]) => entity === Attachment)
    expect(attachmentLookup?.[1]).toEqual({ id: ATTACHMENT_ID, tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('serves an inline-safe image inline, like readScoped', async () => {
    const { service } = createHarness({
      attachment: ownedAttachment({ fileName: 'logo.png', mimeType: 'image/png' }),
    })

    const result = await service.readScopedForOwner(ownerInput)

    expect(result.contentDisposition).toMatch(/^inline;/)
  })

  it('returns an SVG row as a download, never inline, even one carrying a sanitised-vector record', async () => {
    const { service } = createHarness({
      attachment: ownedAttachment({
        fileName: 'logo.svg',
        mimeType: 'image/svg+xml',
        storageMetadata: { vectorImage: { sanitizer: 'dompurify', sanitizerVersion: '3.4.11', policyVersion: 1, sha256: '0'.repeat(64), sanitizedAt: '2026-10-07T00:00:00.000Z' } },
      }),
    })

    const result = await service.readScopedForOwner(ownerInput)

    expect(result.contentType).toBe('application/octet-stream')
    expect(result.contentDisposition).toMatch(/^attachment;/)
  })

  it.each([
    ['a different owner entity', { expectedOwner: { entityId: 'catalog:catalog_product', recordId: 'document-1' } }],
    ['a different owner record', { expectedOwner: { entityId: 'documents:document', recordId: 'document-2' } }],
    ['a different tenant', { tenantId: 'tenant-2' }],
    ['a different organization', { organizationId: 'org-2' }],
    ['a different partition', { expectedPartitionCode: 'productsMedia' }],
    ['an assignment the row does not carry', { expectedAssignment: { type: 'documents:document', id: 'document-2' } }],
  ])('refuses %s', async (_label, overrides) => {
    const { service, factory } = createHarness({ attachment: ownedAttachment() })

    await expectStatus(service.readScopedForOwner({ ...ownerInput, ...overrides }), 404)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('pins an omitted partition to the default partition of the owner entity', async () => {
    const partitions = jest.requireMock('../partitions') as { resolveDefaultPartitionCode: jest.Mock }
    partitions.resolveDefaultPartitionCode.mockClear()
    const withoutPartition = {
      attachmentId: ownerInput.attachmentId,
      tenantId: ownerInput.tenantId,
      organizationId: ownerInput.organizationId,
      expectedOwner: ownerInput.expectedOwner,
    }
    const served = createHarness({ attachment: ownedAttachment() })

    await expect(served.service.readScopedForOwner(withoutPartition)).resolves.toMatchObject({ fileName: expect.any(String) })
    expect(partitions.resolveDefaultPartitionCode).toHaveBeenCalledWith('documents:document')

    const elsewhere = createHarness({ attachment: ownedAttachment({ partitionCode: 'productsMedia' }) })
    await expectStatus(elsewhere.service.readScopedForOwner(withoutPartition), 404)
    expect(elsewhere.factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('refuses a foreign-scope row even if the scoped lookup filter regresses', async () => {
    const { service, factory } = createHarness({
      attachment: ownedAttachment({ tenantId: 'tenant-2', organizationId: 'org-2' }),
      unscopedAttachmentLookup: true,
    })

    await expectStatus(service.readScopedForOwner(ownerInput), 404)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('reports a configuration failure when the verified attachment has no visible partition', async () => {
    const { service, em, factory } = createHarness()
    em.findOne.mockResolvedValueOnce(ownedAttachment()).mockResolvedValueOnce(null)

    await expect(service.readScopedForOwner(ownerInput)).rejects.toMatchObject({
      status: 500,
      body: { error: '[internal] Attachment partition is not configured' },
    })
    expect(em.findOne).toHaveBeenCalledTimes(2)
    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('refuses a partition owned by another tenant', async () => {
    const { service, factory } = createHarness({
      attachment: ownedAttachment(),
      partition: partition({ tenantId: 'tenant-2', organizationId: 'org-2' }),
    })

    await expectStatus(service.readScopedForOwner(ownerInput), 404)

    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('serves a resized rendition of an inline-safe image through the image pipeline', async () => {
    mockRenderImageRendition.mockResolvedValueOnce({ ok: true, buffer: Buffer.from('resized') })
    const { service } = createHarness({
      attachment: ownedAttachment({ fileName: 'logo.png', mimeType: 'image/png' }),
    })

    const result = await service.readScopedForOwner({
      ...ownerInput,
      rendition: { width: 640, height: 240, cropType: 'contain' },
    })

    expect(result.buffer.toString('utf8')).toBe('resized')
    expect(result.contentType).toBe('image/png')
    expect(result.contentDisposition).toMatch(/^inline;/)
    expect(mockRenderImageRendition).toHaveBeenCalledWith(expect.objectContaining({
      attachment: expect.objectContaining({ id: ATTACHMENT_ID, partitionCode: 'privateAttachments', mimeType: 'image/png' }),
      size: { width: 640, height: 240, cropType: 'contain' },
    }))
  })

  it('refuses a rendition of anything the image pipeline does not render', async () => {
    mockRenderImageRendition.mockClear()
    const { service, factory } = createHarness({ attachment: ownedAttachment({ mimeType: 'text/plain' }) })

    await expectStatus(service.readScopedForOwner({ ...ownerInput, rendition: { width: 640 } }), 404)

    expect(mockRenderImageRendition).not.toHaveBeenCalled()
    expect(factory.resolveForPartition).not.toHaveBeenCalled()
  })

  it('passes on the image pipeline\'s refusal of a damaged image', async () => {
    mockRenderImageRendition.mockResolvedValueOnce({ ok: false, status: 400, error: 'Image MIME type does not match file content' })
    const { service } = createHarness({ attachment: ownedAttachment({ mimeType: 'image/png' }) })

    await expectStatus(service.readScopedForOwner({ ...ownerInput, rendition: { width: 640 } }), 400)
  })

  it('refuses a corrupt image that passes the header checks but fails to decode, instead of failing with a 500', async () => {
    const actualRendition = jest.requireActual('../imageRendition') as typeof import('../imageRendition')
    mockRenderImageRendition.mockImplementationOnce(actualRendition.renderImageRendition)
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 42, g: 157, b: 143 } } })
      .png()
      .toBuffer()
    const pixelDataStart = png.indexOf(Buffer.from('IDAT')) + 4
    const corruptPng = Buffer.concat([
      png.subarray(0, pixelDataStart),
      Buffer.alloc(png.length - pixelDataStart - 12, 0xff),
      png.subarray(png.length - 12),
    ])
    const { service } = createHarness({
      attachment: ownedAttachment({ fileName: 'logo.png', mimeType: 'image/png' }),
      readBuffer: corruptPng,
    })

    await expectStatus(service.readScopedForOwner({
      ...ownerInput,
      rendition: { width: 640, height: 240, cropType: 'contain' },
    }), 422)
  })

  it.each(['EACCES', 'EIO'])('reports a %s storage read error through the rendition pipeline', async (code) => {
    const failure = Object.assign(new Error('Storage read failed'), { code })
    const actualRendition = jest.requireActual<typeof import('../imageRendition')>('../imageRendition')
    mockRenderImageRendition.mockImplementationOnce(actualRendition.renderImageRendition)
    mockReportError.mockClear()
    const { service, driver } = createHarness({
      attachment: ownedAttachment({ fileName: 'logo.png', mimeType: 'image/png' }),
      readError: failure,
    })

    await expect(service.readScopedForOwner({ ...ownerInput, rendition: { width: 640 } })).rejects.toBe(failure)
    expect(driver.read).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      module: 'attachments', code: 'attachments.image_rendition_failed',
    })
  })

  it.each([
    Object.assign(new Error('File is missing'), { code: 'ENOENT' }),
    Object.assign(new Error('Object is missing'), { name: 'NoSuchKey' }),
  ])('returns 404 for a missing storage object without reporting an operational error', async (failure) => {
    const actualRendition = jest.requireActual<typeof import('../imageRendition')>('../imageRendition')
    mockRenderImageRendition.mockImplementationOnce(actualRendition.renderImageRendition)
    mockReportError.mockClear()
    const { service, driver } = createHarness({
      attachment: ownedAttachment({ fileName: 'logo.png', mimeType: 'image/png' }),
      readError: failure,
    })

    await expectStatus(service.readScopedForOwner({ ...ownerInput, rendition: { width: 640 } }), 404)
    expect(driver.read).toHaveBeenCalledTimes(1)
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it.each([
    ['a non-UUID id', 'attachment-1'],
    ['an empty id', ''],
    ['a UUID followed by injected text', `${'7f1c2a9e-5b3d-4e8f-9a1b-2c3d4e5f6a7b'} or 1=1`],
  ])('refuses %s before querying', async (_label, attachmentId) => {
    const { service, em } = createHarness({ attachment: ownedAttachment() })

    await expectStatus(service.readScopedForOwner({ ...ownerInput, attachmentId }), 404)

    expect(em.findOne).not.toHaveBeenCalled()
  })

  it.each([
    ['a blank tenant', { tenantId: ' ' }],
    ['a blank organization', { organizationId: '' }],
    ['a blank partition', { expectedPartitionCode: '' }],
    ['a missing owner record', { expectedOwner: { entityId: 'documents:document', recordId: '' } }],
  ])('refuses %s with an internal error instead of widening the lookup', async (_label, overrides) => {
    const { service, em } = createHarness({ attachment: ownedAttachment() })

    await expect(service.readScopedForOwner({ ...ownerInput, ...overrides } as typeof ownerInput)).rejects.toMatchObject({
      status: 500,
      body: { error: expect.stringMatching(/^\[internal\] /) },
    })

    expect(em.findOne).not.toHaveBeenCalled()
  })

  it.each([
    ['owner', 'documents:document'],
    ['assignment', 'catalog:catalog_product'],
  ])('refuses a render-only resolver matching the %s before opening storage', async (_target, targetEntity) => {
    const resolve = jest.fn(async (): Promise<AttachmentAccessDecision> => ({
      ok: false, status: 404, reason: 'document_not_found',
    }))
    registerAttachmentAccessResolvers([{ moduleId: 'documents', resolvers: [{
      id: 'documents.owner-rendition',
      targetPartition: 'privateAttachments',
      targetEntity,
      actions: ['render'],
      resolve,
    }] }])
    try {
      const { service, factory, driver } = createHarness({
        attachment: ownedAttachment({
          fileName: 'logo.png',
          mimeType: 'image/png',
          storageMetadata: { assignments: [{ type: 'catalog:catalog_product', id: 'product-1' }] },
        }),
      })

      await expectStatus(service.readScopedForOwner({ ...ownerInput, rendition: { width: 640 } }), 404)
      expect(resolve).not.toHaveBeenCalled()
      expect(factory.resolveForPartition).not.toHaveBeenCalled()
      expect(driver.read).not.toHaveBeenCalled()
    } finally {
      registerAttachmentAccessResolvers([])
    }
  })

  it('refuses a row whose partition carries a matching access-resolver requirement', async () => {
    const { service, driver } = createHarness({
      attachment: ownedAttachment(),
      partition: partition({
        accessResolverRequirements: [{ resolverId: 'documents.owner-test', targetEntity: 'documents:document' }],
      }),
    })

    await expectStatus(service.readScopedForOwner(ownerInput), 404)
    expect(driver.read).not.toHaveBeenCalled()
  })

  it('checks the owner policy of the most specific visible partition before reading storage', async () => {
    const { service, em, driver } = createHarness({ attachment: ownedAttachment() })
    const scope = { tenantId: ownerInput.tenantId, organizationId: ownerInput.organizationId }
    const globalScope = { tenantId: null, organizationId: null }
    const candidates = [
      partition(globalScope),
      partition({ ...scope, accessResolverRequirements: [{ resolverId: 'documents.owner-test', targetEntity: 'documents:document' }] }),
    ]
    em.findOne.mockResolvedValueOnce(ownedAttachment()).mockImplementationOnce((
      _entity: unknown,
      where: { $or?: (typeof globalScope | typeof scope)[] },
      options?: { orderBy?: { organizationId?: string } },
    ) => {
      const visible = candidates.filter((row) => where.$or?.some((item) =>
        item.tenantId === row.tenantId && item.organizationId === row.organizationId))
      return options?.orderBy?.organizationId === QueryOrder.ASC_NULLS_LAST ? visible.at(-1) : visible[0]
    })

    await expectStatus(service.readScopedForOwner(ownerInput), 404)
    expect(em.findOne).toHaveBeenCalledWith(AttachmentPartition, {
      code: 'privateAttachments',
      $or: [globalScope, { tenantId: scope.tenantId, organizationId: null }, scope],
    }, { orderBy: { tenantId: QueryOrder.ASC_NULLS_LAST, organizationId: QueryOrder.ASC_NULLS_LAST } }, scope)
    expect(driver.read).not.toHaveBeenCalled()
  })

  it('refuses a row whose partition carries unreadable access-resolver requirements', async () => {
    const { service, driver } = createHarness({
      attachment: ownedAttachment(),
      partition: partition({ accessResolverRequirements: { resolverId: 'documents.owner-test' } }),
    })

    await expectStatus(service.readScopedForOwner(ownerInput), 404)
    expect(driver.read).not.toHaveBeenCalled()
  })

  it('serves a row whose partition requirement targets a different owner entity', async () => {
    const { service } = createHarness({
      attachment: ownedAttachment(),
      partition: partition({
        accessResolverRequirements: [{ resolverId: 'sales.owner-test', targetEntity: 'sales:sales_order' }],
      }),
    })

    await expect(service.readScopedForOwner(ownerInput)).resolves.toMatchObject({ buffer: Buffer.from('file') })
  })

})

describe('DefaultAttachmentService owner policy boundary', () => {
  const resolverId = 'documents.service-test'
  const resolveOwner = jest.fn(async (_input: AttachmentAccessInput): Promise<AttachmentAccessDecision> => (
    { ok: false, status: 404, reason: 'document_not_found' }
  ))
  const auth = { ...scopedAuth, sub: 'user-1' }
  const readInput = {
    attachmentId: 'attachment-1', auth,
    expectedOwner: { entityId: 'documents:document', recordId: 'document-1' },
    expectedAssignment: { type: 'documents:document', id: 'document-1' },
  }

  function harness(withContext = true, attachments?: Attachment[]) {
    const base = createHarness({ attachments, partition: partition({
      accessResolverRequirements: [{ resolverId, targetEntity: 'documents:document' }],
    }) })
    const container = { resolve: () => ({
      loadAcl: async () => ({ isSuperAdmin: false, organizations: null }),
      getEffectiveFeatures: async () => ['documents.view'],
    }) } as unknown as AwilixContainer
    const service = new DefaultAttachmentService(base.em, base.factory, null,
      withContext ? () => createAttachmentAccessContext(container) : null)
    return { ...base, service }
  }

  beforeEach(() => {
    resolveOwner.mockReset()
    resolveOwner.mockResolvedValue({ ok: false, status: 404, reason: 'document_not_found' })
    registerAttachmentAccessResolvers([{ moduleId: 'documents', resolvers: [{
      id: resolverId, targetPartition: '*', targetEntity: 'documents:document', resolve: resolveOwner,
    }] }])
  })
  afterEach(() => registerAttachmentAccessResolvers([]))

  it('denies an otherwise correctly scoped and linked read before storage', async () => {
    const { service, factory, driver } = harness()
    await expectStatus(service.readScoped(readInput), 404)
    expect(resolveOwner).toHaveBeenCalledWith(expect.objectContaining({ action: 'read' }))
    expect(factory.resolveForPartition).not.toHaveBeenCalled()
    expect(driver.read).not.toHaveBeenCalled()
  })

  it('checks metadata authorization for descriptions that include owner metadata', async () => {
    const { service, driver } = harness()
    resolveOwner.mockImplementation(async ({ action }) =>
      action === 'read' ? { ok: true } : { ok: false, status: 403, reason: 'metadata_denied' },
    )

    await expectStatus(service.describeScoped({ ...readInput, access: 'metadata-and-read' }), 403)
    expect(resolveOwner).toHaveBeenCalledWith(expect.objectContaining({ action: 'metadata' }))
    expect(driver.read).not.toHaveBeenCalled()
  })

  it('evaluates and persists the destination assignments together with the new owner', async () => {
    const row = attachment()
    const { service, em } = harness(true, [row])
    const destination = { entityId: 'documents:document', recordId: 'document-2' }
    resolveOwner.mockImplementation(async ({ attachment: candidate, targets }) => (
      targets.every((target) => target.recordId === candidate.recordId)
        ? { ok: true }
        : { ok: false, status: 403, reason: 'unexpected_assignment' }
    ))

    await withAtomicFlush(em, [async () => {
      await expect(service.reassignScopedAttachments({
        auth,
        attachmentIds: [row.id],
        expectedOwner: readInput.expectedOwner,
        destination,
        moveAssignments: true,
      }, em)).resolves.toBe(true)
    }], { transaction: true })
    expect(row).toMatchObject({
      ...destination,
      storageMetadata: { assignments: [{ type: destination.entityId, id: destination.recordId }] },
    })
  })

  it('loads a shared partition once when moving multiple attachments', async () => {
    const first = attachment()
    const second = attachment({ id: 'attachment-2' })
    const { service, em } = harness(true, [first, second])
    const destination = { entityId: 'documents:document', recordId: 'document-2' }
    resolveOwner.mockResolvedValue({ ok: true })

    await withAtomicFlush(em, [async () => {
      await expect(service.reassignScopedAttachments({
        auth,
        attachmentIds: [first.id, second.id],
        expectedOwner: readInput.expectedOwner,
        destination,
      }, em)).resolves.toBe(true)
    }], { transaction: true })

    expect(em.find.mock.calls.filter(([entity]: [unknown]) => entity === AttachmentPartition)).toHaveLength(1)
    expect(em.findOne).not.toHaveBeenCalled()
    expect(first).toMatchObject(destination)
    expect(second).toMatchObject(destination)
  })

  it('leaves the attachment with its owner when read is allowed and reassignment is denied', async () => {
    resolveOwner.mockImplementation(async ({ action }) =>
      action === 'read' ? { ok: true } : { ok: false, status: 403, reason: 'reassign_denied' },
    )
    const { service, em } = harness()
    await expect(service.describeScoped(readInput)).resolves.toMatchObject({ id: readInput.attachmentId })

    await expectStatus(withAtomicFlush(em, [async () => {
      await service.reassignScopedAttachments({
        auth,
        attachmentIds: [readInput.attachmentId],
        expectedOwner: readInput.expectedOwner,
        destination: { entityId: 'messages:message', recordId: 'sent-message' },
      }, em)
    }], { transaction: true }), 403)
    await expect(service.describeScoped(readInput)).resolves.toMatchObject({ id: readInput.attachmentId })
    expect(resolveOwner).toHaveBeenCalledWith(expect.objectContaining({ action: 'reassign' }))
  })

  it('uses the protected organization partition when another partition has the same code', async () => {
    registerAttachmentAccessResolvers([])
    const row = attachment()
    const { service, em } = harness(true, [row])
    const organizationPartition = partition({
      tenantId: row.tenantId,
      organizationId: row.organizationId,
      accessResolverRequirements: [{ resolverId, targetEntity: 'documents:document' }],
    })
    const sharedPartition = partition({ tenantId: null, organizationId: null })
    em.find.mockResolvedValueOnce([row]).mockResolvedValueOnce([organizationPartition, sharedPartition])

    await expectStatus(withAtomicFlush(em, [async () => {
      await service.reassignScopedAttachments({
        auth,
        attachmentIds: [row.id],
        expectedOwner: readInput.expectedOwner,
        destination: { entityId: 'messages:message', recordId: 'sent-message' },
      }, em)
    }], { transaction: true }), 403)

    expect(em.find).toHaveBeenCalledWith(AttachmentPartition, {
      code: { $in: ['privateAttachments'] },
      $or: [
        { tenantId: null, organizationId: null },
        { tenantId: row.tenantId, organizationId: null },
        { tenantId: row.tenantId, organizationId: row.organizationId },
      ],
    }, undefined, { tenantId: row.tenantId, organizationId: row.organizationId })
    expect(row).toMatchObject(readInput.expectedOwner)
  })

  it.each(['missing-context', 'missing-provider'])('fails closed with %s for a protected read', async (failure) => {
    if (failure === 'missing-provider') registerAttachmentAccessResolvers([])
    const { service, factory, driver } = harness(failure !== 'missing-context')
    await expectStatus(service.readScoped(readInput), 403)
    expect(resolveOwner).not.toHaveBeenCalled()
    expect(factory.resolveForPartition).not.toHaveBeenCalled()
    expect(driver.read).not.toHaveBeenCalled()
  })

  it('serves an allowed read and still enforces the caller expected owner and assignment', async () => {
    resolveOwner.mockResolvedValue({ ok: true })
    const { service, driver } = harness()
    await expect(service.readScoped(readInput)).resolves.toMatchObject({ buffer: Buffer.from('file') })
    expect(resolveOwner).toHaveBeenCalledTimes(1)
    expect(driver.read).toHaveBeenCalledTimes(1)
    driver.read.mockClear()
    await expectStatus(service.readScoped({ ...readInput,
      expectedOwner: { entityId: 'documents:document', recordId: 'another-document' },
    }), 404)
    await expectStatus(service.readScoped({ ...readInput,
      expectedAssignment: { type: 'documents:document', id: 'another-document' },
    }), 404)
    expect(driver.read).not.toHaveBeenCalled()
  })
})

describe('DefaultAttachmentService privacy deletion retries', () => {
  it.each(['search', 'storage'])('retries the saved cleanup after the attachment row is gone and %s deletion fails', async (failure) => {
    const row = attachment()
    const rows = [row]
    const emitEvent = jest.fn(async () => undefined)
    const { service, em, driver, lockedStorageReferences } = createHarness({
      attachments: rows,
      sectionSearchEventBus: { emitEvent },
    })
    lockedStorageReferences.mockResolvedValueOnce([{ id: row.id }]).mockResolvedValue([])
    const pending = new Map<string, AttachmentPrivacyCleanup>()
    const attachmentFind = em.findOne.getMockImplementation()
    em.findOne.mockImplementation(async (entity: unknown, where: { id: string }) => {
      if (entity === AttachmentPrivacyCleanup) return pending.get(where.id) ?? null
      if (entity === Attachment) return rows.find((entry) => entry.id === where.id) ?? null
      return attachmentFind(entity, where)
    })
    em.fork = jest.fn(() => em)
    em.persist.mockImplementation((receipt: AttachmentPrivacyCleanup) => pending.set(receipt.id, receipt))
    em.remove.mockImplementation((entry: Attachment | AttachmentPrivacyCleanup) => {
      if (entry === row) rows.pop()
      else pending.delete(entry.id)
    })
    jest.mocked(purgeDocumentStructure).mockResolvedValueOnce({
      extractionCount: 1,
      sectionCount: 1,
      indexedSectionIds: ['section-1'],
    })
    let rejectSearch!: (error: Error) => void
    let startSearch!: () => void
    const searchStarted = new Promise<void>((resolve) => { startSearch = resolve })
    const searchAcknowledgement = new Promise<undefined>((_resolve, reject) => { rejectSearch = reject })
    if (failure === 'search') {
      emitEvent.mockImplementationOnce(() => {
        startSearch()
        return searchAcknowledgement
      })
    } else {
      driver.delete.mockRejectedValueOnce(new Error('storage unavailable'))
    }
    const scope = { tenantId: 'tenant-1' }

    const first = service.deleteByIds(scope, [row.id])
    if (failure === 'search') {
      await searchStarted
      expect(pending.get(row.id)?.indexedSectionIds).toEqual(['section-1'])
      expect(driver.delete).not.toHaveBeenCalled()
      expect(enqueuePurgedSectionSearchDelete).not.toHaveBeenCalled()
      rejectSearch(new Error('search unavailable'))
    }
    await expect(first).resolves.toEqual({
      deleted: 0, skippedShared: [], failedIds: [row.id],
    })
    expect(rows).toHaveLength(0)
    expect(pending.get(row.id)).toMatchObject({
      storagePath: row.storagePath,
      partitionCode: row.partitionCode,
      indexedSectionIds: ['section-1'],
    })

    await expect(service.deleteByIds(scope, [row.id])).resolves.toEqual({
      deleted: 1, skippedShared: [], failedIds: [],
    })
    expect(pending.size).toBe(0)
    expect(driver.delete).toHaveBeenCalledTimes(failure === 'storage' ? 2 : 1)
    expect(driver.delete).toHaveBeenLastCalledWith(row.partitionCode, row.storagePath)
    expect(emitEvent).toHaveBeenCalledTimes(2)
    expect(emitEvent).toHaveBeenLastCalledWith(
      'query_index.delete_one',
      {
        entityType: 'attachments:attachment_document_section',
        recordId: 'section-1',
        tenantId: row.tenantId,
        organizationId: row.organizationId,
        propagateSearchDeleteFailure: true,
        coverageBaseDelta: 0,
      },
      {
        tenantId: row.tenantId,
        organizationId: row.organizationId,
        rethrowHandlerErrors: true,
      },
    )
  })

  it('enforces primary owner membership and organization match in deleteByIds when requirePrimaryOwnerInTouchedRefs is true', async () => {
    const ownedRow = attachment({
      id: 'att-owned',
      entityId: 'custom:member_pref',
      recordId: 'pref-1',
      organizationId: 'org-1',
      storagePath: 'owned.pdf',
      storageMetadata: { assignments: [{ type: 'custom:member_pref', id: 'pref-1' }] },
    })
    const foreignRow = attachment({
      id: 'att-foreign',
      entityId: 'customers:customer_entity',
      recordId: 'victim-person',
      organizationId: 'org-1',
      storagePath: 'foreign.pdf',
      storageMetadata: { assignments: [{ type: 'customers:customer_entity', id: 'victim-person' }] },
    })
    const crossOrgRow = attachment({
      id: 'att-cross-org',
      entityId: 'custom:member_pref',
      recordId: 'pref-1',
      organizationId: 'org-2',
      storagePath: 'cross-org.pdf',
      storageMetadata: { assignments: [{ type: 'custom:member_pref', id: 'pref-1' }] },
    })
    const sharedRow = attachment({
      id: 'att-shared',
      entityId: 'custom:member_pref',
      recordId: 'pref-1',
      organizationId: 'org-1',
      storagePath: 'shared.pdf',
      storageMetadata: {
        assignments: [
          { type: 'custom:member_pref', id: 'pref-1' },
          { type: 'sales:sales_order', id: 'order-99' },
        ],
      },
    })
    const rows = [ownedRow, foreignRow, crossOrgRow, sharedRow]
    const { service, em, driver, lockedStorageReferences } = createHarness({ attachments: rows })
    const pending = new Map<string, AttachmentPrivacyCleanup>()
    lockedStorageReferences.mockImplementation(async (filters?: { partition_code?: string; storage_path?: string }) =>
      rows
        .filter((entry) =>
          (!filters?.partition_code || entry.partitionCode === filters.partition_code)
          && (!filters?.storage_path || entry.storagePath === filters.storage_path),
        )
        .map((entry) => ({ id: entry.id })),
    )
    em.find.mockImplementation(async (entity: unknown, where: { id?: { $in?: string[] } }) => {
      if (entity === Attachment && where.id?.$in) {
        return rows.filter((entry) => where.id!.$in!.includes(entry.id))
      }
      return []
    })
    em.findOne.mockImplementation(async (entity: unknown, where: { id?: string }) => {
      if (entity === AttachmentPrivacyCleanup) return pending.get(where.id ?? '') ?? null
      if (entity === Attachment) return rows.find((entry) => entry.id === where.id) ?? null
      return null
    })
    em.fork = jest.fn(() => em)
    em.persist.mockImplementation((receipt: AttachmentPrivacyCleanup) => pending.set(receipt.id, receipt))
    em.remove.mockImplementation((entry: Attachment | AttachmentPrivacyCleanup) => {
      const idx = rows.indexOf(entry as Attachment)
      if (idx >= 0) rows.splice(idx, 1)
      else pending.delete(entry.id)
    })
    jest.mocked(purgeDocumentStructure).mockResolvedValueOnce({
      extractionCount: 0,
      sectionCount: 0,
      indexedSectionIds: [],
    })

    const touchedRefs = [{ entityType: 'custom:member_pref', recordId: 'pref-1', organizationId: 'org-1' }]
    const allIds = [ownedRow.id, foreignRow.id, crossOrgRow.id, sharedRow.id]

    // Empty touchedRefs with requirePrimaryOwnerInTouchedRefs skips all rows
    await expect(
      service.deleteByIds({ tenantId: 'tenant-1' }, allIds, {
        dryRun: true,
        touchedRefs: [],
        requirePrimaryOwnerInTouchedRefs: true,
      }),
    ).resolves.toEqual({
      deleted: 0,
      skippedShared: allIds,
      failedIds: [],
    })

    // Dry run must only plan deleting ownedRow; foreign, cross-org, and shared rows must be skipped
    await expect(
      service.deleteByIds({ tenantId: 'tenant-1' }, allIds, {
        dryRun: true,
        touchedRefs,
        requirePrimaryOwnerInTouchedRefs: true,
      }),
    ).resolves.toEqual({
      deleted: 1,
      skippedShared: [foreignRow.id, crossOrgRow.id, sharedRow.id],
      failedIds: [],
    })

    // Non-dry run deletes ONLY ownedRow and preserves foreign, cross-org, and shared rows + blobs
    await expect(
      service.deleteByIds({ tenantId: 'tenant-1' }, allIds, {
        dryRun: false,
        touchedRefs,
        requirePrimaryOwnerInTouchedRefs: true,
      }),
    ).resolves.toEqual({
      deleted: 1,
      skippedShared: [foreignRow.id, crossOrgRow.id, sharedRow.id],
      failedIds: [],
    })
    expect(rows.map((r) => r.id)).toEqual([foreignRow.id, crossOrgRow.id, sharedRow.id])
    expect(driver.delete).toHaveBeenCalledTimes(1)
    expect(driver.delete).toHaveBeenCalledWith(ownedRow.partitionCode, ownedRow.storagePath)
  })

  it('preserves default postErase deletion for trusted module-owned FK/draft attachments and empty touchedRefs retries while still skipping shared assignments', async () => {
    const aiDraftRow = attachment({
      id: 'att-ai-draft',
      entityId: 'ai-chat-draft',
      recordId: 'batch-uuid-1',
      organizationId: 'org-1',
      storagePath: 'ai-draft.png',
      storageMetadata: { assignments: [{ type: 'ai-chat-draft', id: 'batch-uuid-1' }] },
    })
    const aiDraftSharedRow = attachment({
      id: 'att-ai-draft-shared',
      entityId: 'ai-chat-draft',
      recordId: 'batch-uuid-2',
      organizationId: 'org-1',
      storagePath: 'ai-draft-shared.png',
      storageMetadata: {
        assignments: [
          { type: 'ai-chat-draft', id: 'batch-uuid-2' },
          { type: 'sales:sales_order', id: 'order-untouched' },
        ],
      },
    })
    const dealCrossOrgRow = attachment({
      id: 'att-deal-org-b',
      entityId: 'customers:customer_deal',
      recordId: 'deal-1',
      organizationId: 'org-2',
      storagePath: 'deal-org-b.pdf',
      storageMetadata: { assignments: [{ type: 'customers:customer_deal', id: 'deal-1' }] },
    })
    const retryRow = attachment({
      id: 'att-retry',
      entityId: 'forms:form_attachment',
      recordId: 'form-att-1',
      organizationId: 'org-1',
      storagePath: 'retry.pdf',
      storageMetadata: { assignments: [{ type: 'forms:form_attachment', id: 'form-att-1' }] },
    })

    const rows = [aiDraftRow, aiDraftSharedRow, dealCrossOrgRow, retryRow]
    const { service, em, driver, lockedStorageReferences } = createHarness({ attachments: rows })
    const pending = new Map<string, AttachmentPrivacyCleanup>()
    lockedStorageReferences.mockImplementation(async (filters?: { partition_code?: string; storage_path?: string }) =>
      rows
        .filter((entry) =>
          (!filters?.partition_code || entry.partitionCode === filters.partition_code)
          && (!filters?.storage_path || entry.storagePath === filters.storage_path),
        )
        .map((entry) => ({ id: entry.id })),
    )
    em.find.mockImplementation(async (entity: unknown, where: { id?: { $in?: string[] } }) => {
      if (entity === Attachment && where.id?.$in) {
        return rows.filter((entry) => where.id!.$in!.includes(entry.id))
      }
      return []
    })
    em.findOne.mockImplementation(async (entity: unknown, where: { id?: string }) => {
      if (entity === AttachmentPrivacyCleanup) return pending.get(where.id ?? '') ?? null
      if (entity === Attachment) return rows.find((entry) => entry.id === where.id) ?? null
      return null
    })
    em.fork = jest.fn(() => em)
    em.persist.mockImplementation((receipt: AttachmentPrivacyCleanup) => pending.set(receipt.id, receipt))
    em.remove.mockImplementation((entry: Attachment | AttachmentPrivacyCleanup) => {
      const idx = rows.indexOf(entry as Attachment)
      if (idx >= 0) rows.splice(idx, 1)
      else pending.delete(entry.id)
    })
    jest.mocked(purgeDocumentStructure).mockResolvedValue({
      extractionCount: 0,
      sectionCount: 0,
      indexedSectionIds: [],
    })

    const touchedRefs = [
      { entityType: 'ai_assistant:ai_chat_message', recordId: 'msg-1', organizationId: 'org-1' },
      { entityType: 'customers:customer_deal', recordId: 'deal-1', organizationId: null },
    ]

    await expect(
      service.deleteByIds({ tenantId: 'tenant-1' }, [aiDraftRow.id, aiDraftSharedRow.id, dealCrossOrgRow.id], {
        dryRun: true,
        touchedRefs,
      }),
    ).resolves.toEqual({
      deleted: 2,
      skippedShared: [aiDraftSharedRow.id],
      failedIds: [],
    })

    await expect(
      service.deleteByIds({ tenantId: 'tenant-1' }, [aiDraftRow.id, aiDraftSharedRow.id, dealCrossOrgRow.id], {
        dryRun: false,
        touchedRefs,
      }),
    ).resolves.toEqual({
      deleted: 2,
      skippedShared: [aiDraftSharedRow.id],
      failedIds: [],
    })
    expect(rows.map((r) => r.id)).toEqual([aiDraftSharedRow.id, retryRow.id])

    // Retrying pending fileIds with touchedRefs: [] still deletes the queued attachment
    await expect(
      service.deleteByIds({ tenantId: 'tenant-1' }, [retryRow.id], {
        dryRun: false,
        touchedRefs: [],
      }),
    ).resolves.toEqual({
      deleted: 1,
      skippedShared: [],
      failedIds: [],
    })
    expect(rows.map((r) => r.id)).toEqual([aiDraftSharedRow.id])
    expect(driver.delete).toHaveBeenCalledTimes(3)
    expect(driver.delete).toHaveBeenCalledWith(aiDraftRow.partitionCode, aiDraftRow.storagePath)
    expect(driver.delete).toHaveBeenCalledWith(dealCrossOrgRow.partitionCode, dealCrossOrgRow.storagePath)
    expect(driver.delete).toHaveBeenCalledWith(retryRow.partitionCode, retryRow.storagePath)
  })
})
