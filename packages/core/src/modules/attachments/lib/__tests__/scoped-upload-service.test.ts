import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { StorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import type { StorageDriverFactory } from '../drivers'
import type { AttachmentQuotaService } from '../quota-service'
import { requestOcrProcessing } from '../ocrQueue'
import {
  isScopedAttachmentUploadError,
  ScopedAttachmentUploadError,
  ScopedAttachmentUploadService,
} from '../scoped-upload-service'

jest.mock('../partitions', () => ({
  ensureDefaultPartitions: jest.fn(async () => undefined),
  resolveDefaultPartitionCode: jest.fn(() => 'privateAttachments'),
}))

jest.mock('../ocrQueue', () => ({ requestOcrProcessing: jest.fn(async () => undefined) }))

const mockExtractAttachmentContent = jest.fn(async (_params: { filePath: string; mimeType?: string | null }): Promise<string | null> => 'extracted text')
jest.mock('../textExtraction', () => ({
  extractAttachmentContent: (params: { filePath: string; mimeType?: string | null }) => mockExtractAttachmentContent(params),
}))

const mockOcrAvailable = { value: false }
jest.mock('../ocrService', () => ({
  OcrService: class {
    get available() { return mockOcrAvailable.value }
  },
  shouldUseLlmOcr: () => true,
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'

function makeHarness(options: {
  persistFails?: boolean
  reserveFails?: boolean
  markStoredFails?: boolean
  storedPath?: string
  requiresOcr?: boolean
} = {}) {
  const order: string[] = []
  const attachment = {} as Record<string, unknown>
  const tx = {
    create: jest.fn((_entity: unknown, values: Record<string, unknown>) => {
      Object.assign(attachment, values)
      return attachment
    }),
    persist: jest.fn(() => ({
      flush: jest.fn(async () => {
        order.push('persist')
        if (options.persistFails) throw new Error('db unavailable')
      }),
    })),
  }
  const em = {
    findOne: jest.fn(async () => ({
      code: 'privateAttachments',
      storageDriver: 'local',
      requiresOcr: options.requiresOcr ?? false,
    })),
    transactional: jest.fn(async (work: (inner: typeof tx) => Promise<void>) => work(tx)),
  } as unknown as EntityManager
  const driver = {
    key: 'local',
    prepareStoragePath: jest.fn(() => 'tenant/org/upload.pdf'),
    store: jest.fn(async () => {
      order.push('store')
      return { storagePath: options.storedPath ?? 'tenant/org/upload.pdf' }
    }),
    deleteStrict: jest.fn(async () => {
      order.push('delete')
    }),
    toLocalPath: jest.fn(async () => ({ filePath: '/tmp/upload.pdf', cleanup: jest.fn(async () => undefined) })),
    storeStream: jest.fn(async (payload: { stream: AsyncIterable<unknown> }) => {
      order.push('storeStream')
      for await (const _chunk of payload.stream) { /* drain like a real driver */ }
      return { storagePath: options.storedPath ?? 'tenant/org/upload.pdf' }
    }),
  }
  const storageDriverFactory = {
    resolveForPartition: jest.fn(async () => driver),
  } as unknown as StorageDriverFactory
  const quota = {
    reserve: jest.fn(async () => {
      order.push('reserve')
      if (options.reserveFails) throw Object.assign(new Error('quota exceeded'), { code: 'quota_exceeded' })
      return { id: 'reservation-1', leaseToken: 'lease-1', expiresAt: new Date(Date.now() + 60_000) }
    }),
    beginStorage: jest.fn(async () => {
      order.push('begin')
    }),
    markStored: jest.fn(async () => {
      order.push('stored')
      if (options.markStoredFails) throw new Error('quota ledger unavailable')
    }),
    completeAttachment: jest.fn(async () => {
      order.push('complete')
    }),
    release: jest.fn(async () => {
      order.push('release')
    }),
  } as unknown as AttachmentQuotaService
  const dataEngine = {
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => undefined),
  } as unknown as DataEngine
  const scheduler = jest.fn(async () => undefined)
  const service = new ScopedAttachmentUploadService({
    em,
    dataEngine,
    storageDriverFactory,
    attachmentQuotaService: quota,
    attachmentQuotaRecoveryScheduler: scheduler,
  })
  return { service, order, attachment, driver, quota, dataEngine, em }
}

const input = {
  tenantId,
  organizationId,
  entityId: 'warranty_claims:warranty_claim',
  recordId: '33333333-3333-4333-8333-333333333333',
  fileName: 'damage.pdf',
  declaredMimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.7 sample'),
  tags: ['warranty_claims:customer-visible'],
}

describe('ScopedAttachmentUploadService', () => {
  it('reserves quota before storage and completes it in the persistence transaction', async () => {
    const { service, order, attachment, dataEngine, em } = makeHarness()

    await expect(service.upload(input)).resolves.toBe(attachment)

    expect(order).toEqual(['reserve', 'begin', 'store', 'stored', 'persist', 'complete'])
    expect(attachment).toMatchObject({
      tenantId,
      organizationId,
      entityId: input.entityId,
      recordId: input.recordId,
      storagePath: 'tenant/org/upload.pdf',
    })
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'created' }))
    expect(em.findOne).toHaveBeenCalledWith(expect.anything(), {
      code: 'privateAttachments',
      $or: [
        { tenantId: null, organizationId: null },
        { tenantId, organizationId: null },
        { tenantId, organizationId },
      ],
    }, expect.anything())
  })

  it('extracts text on an OCR partition unless the caller skips it for a generated file', async () => {
    const csv = { ...input, fileName: 'export.csv', declaredMimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2') }
    const extracting = makeHarness({ requiresOcr: true })
    await extracting.service.upload(csv)
    expect(extracting.driver.toLocalPath).toHaveBeenCalledTimes(1)
    expect(extracting.attachment.content).toBe('extracted text')

    const skipping = makeHarness({ requiresOcr: true })
    await skipping.service.upload({ ...csv, skipTextExtraction: true })
    expect(skipping.driver.toLocalPath).not.toHaveBeenCalled()
    expect(skipping.attachment.content ?? null).toBeNull()
  })

  it('streams a file source to the driver, sized and sniffed from disk', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scoped-upload-'))
    try {
      const sourcePath = path.join(dir, 'export.csv')
      await fs.writeFile(sourcePath, 'Title,Status\nA,open\n')
      const { service, order, attachment, driver, quota } = makeHarness()
      const { buffer: _buffer, ...fileInput } = input
      await service.upload({ ...fileInput, fileName: 'export.csv', declaredMimeType: 'text/csv', sourcePath, maxBytes: 1024 })
      expect(order).toEqual(['reserve', 'begin', 'storeStream', 'stored', 'persist', 'complete'])
      expect(driver.store).not.toHaveBeenCalled()
      expect(driver.storeStream).toHaveBeenCalledWith(expect.objectContaining({ storagePath: 'tenant/org/upload.pdf' }))
      expect(quota.reserve).toHaveBeenCalledWith(expect.objectContaining({ bytes: 20 }))
      expect(attachment).toMatchObject({ fileSize: 20, mimeType: 'text/csv' })
      // The source stays with the caller.
      await expect(fs.stat(sourcePath)).resolves.toBeTruthy()

      // Size cap and active-content sniffing work from disk too.
      await expect(makeHarness().service.upload({ ...fileInput, fileName: 'export.csv', sourcePath, maxBytes: 10 }))
        .rejects.toMatchObject({ code: 'max_upload_size' })
      const html = path.join(dir, 'export.txt')
      await fs.writeFile(html, '<!doctype html><script>alert(1)</script>')
      await expect(makeHarness().service.upload({ ...fileInput, fileName: 'export.txt', sourcePath: html }))
        .rejects.toMatchObject({ code: 'active_content' })
      await expect(makeHarness().service.upload({ ...fileInput, sourcePath: path.join(dir, 'missing.csv') }))
        .rejects.toMatchObject({ code: 'storage_failed' })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('stores with the ASCII name but keeps the readable name on the record (#8727)', async () => {
    const { service, attachment, driver } = makeHarness()

    await service.upload({ ...input, fileName: 'Zdjęcie uszkodzenia ź.pdf' })

    expect(driver.store).toHaveBeenCalledWith(expect.objectContaining({ fileName: 'Zdj_cie_uszkodzenia.pdf' }))
    expect(attachment.fileName).toBe('Zdjęcie uszkodzenia ź.pdf')
  })

  it('deletes stored content and releases quota when database persistence fails', async () => {
    const { service, order, driver, quota, dataEngine } = makeHarness({ persistFails: true })

    await expect(service.upload(input)).rejects.toEqual(expect.objectContaining<Partial<ScopedAttachmentUploadError>>({
      code: 'persistence_failed',
      status: 500,
    }))

    expect(driver.deleteStrict).toHaveBeenCalledWith('privateAttachments', 'tenant/org/upload.pdf')
    expect(quota.release).toHaveBeenCalledWith('reservation-1', 'lease-1')
    expect(order).toEqual(['reserve', 'begin', 'store', 'stored', 'persist', 'delete', 'release'])
    expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('deletes the path returned by storage when the quota ledger cannot mark it stored', async () => {
    const { service, driver, quota } = makeHarness({
      markStoredFails: true,
      storedPath: 'tenant/org/driver-selected-upload.pdf',
    })

    await expect(service.upload(input)).rejects.toEqual(expect.objectContaining<Partial<ScopedAttachmentUploadError>>({
      code: 'storage_failed',
      status: 500,
    }))

    expect(driver.deleteStrict).toHaveBeenCalledWith('privateAttachments', 'tenant/org/driver-selected-upload.pdf')
    expect(quota.release).toHaveBeenCalledWith('reservation-1', 'lease-1')
  })

  it('fails before storage when quota reservation is rejected', async () => {
    const { service, driver } = makeHarness({ reserveFails: true })

    await expect(service.upload(input)).rejects.toEqual(expect.objectContaining<Partial<ScopedAttachmentUploadError>>({
      code: 'quota_exceeded',
      status: 413,
    }))
    expect(driver.store).not.toHaveBeenCalled()
  })

  it('stamps attachment.storageDriver from uploadDriver.key', async () => {
    const { service, driver, attachment } = makeHarness()
    driver.key = 'cloudflare-r2'

    await service.upload(input)

    expect(attachment.storageDriver).toBe('cloudflare-r2')
  })

  it.each([
    ['StorageDriverError object_already_exists', new StorageDriverError('object_already_exists', 'exists')],
    ['EEXIST', Object.assign(new Error('file exists'), { code: 'EEXIST' })],
    ['PreconditionFailed', Object.assign(new Error('precondition failed'), { name: 'PreconditionFailed' })],
    ['BlobAlreadyExists', Object.assign(new Error('blob exists'), { details: { errorCode: 'BlobAlreadyExists' } })],
  ])('maps %s from store() to quota_target_exists (409) without deleting existing object', async (_label, storeErr) => {
    const { service, driver, quota } = makeHarness()
    driver.store.mockRejectedValueOnce(storeErr)

    await expect(service.upload(input)).rejects.toEqual(expect.objectContaining<Partial<ScopedAttachmentUploadError>>({
      code: 'quota_target_exists',
      status: 409,
    }))
    expect(driver.deleteStrict).not.toHaveBeenCalled()
    expect(quota.release).toHaveBeenCalledWith('reservation-1', 'lease-1')
  })
})

describe('ScopedAttachmentUploadService text extraction modes', () => {
  beforeEach(() => {
    mockExtractAttachmentContent.mockClear()
    mockExtractAttachmentContent.mockResolvedValue('extracted text')
    jest.mocked(requestOcrProcessing).mockClear()
    mockOcrAvailable.value = false
  })

  it('keeps today\'s partition behavior by default: content stored when the partition requires OCR', async () => {
    const { service, attachment } = makeHarness({ requiresOcr: true })
    const persistLink = jest.fn(async () => undefined)
    await service.upload({ ...input, persistLink })
    expect(mockExtractAttachmentContent).toHaveBeenCalledTimes(1)
    expect(attachment.content).toBe('extracted text')
    expect(persistLink).toHaveBeenCalledWith(expect.anything(), expect.any(String))
    expect(persistLink.mock.calls[0]).toHaveLength(2)
  })

  it('keeps queuing LLM OCR in partition mode when it is available', async () => {
    mockOcrAvailable.value = true
    const { service, attachment } = makeHarness({ requiresOcr: true })
    await service.upload({ ...input, textExtraction: 'partition' })
    expect(mockExtractAttachmentContent).not.toHaveBeenCalled()
    expect(requestOcrProcessing).toHaveBeenCalledTimes(1)
    expect(attachment.content).toBeNull()
  })

  it.each([false, true])('return mode extracts with requiresOcr=%s, leaves content empty and never queues OCR', async (requiresOcr) => {
    mockOcrAvailable.value = true
    const { service, attachment, driver } = makeHarness({ requiresOcr })
    const persistLink = jest.fn(async () => undefined)
    await service.upload({ ...input, textExtraction: 'return', persistLink })
    expect(driver.toLocalPath).toHaveBeenCalledWith('privateAttachments', 'tenant/org/upload.pdf')
    expect(mockExtractAttachmentContent).toHaveBeenCalledTimes(1)
    expect(attachment.content).toBeNull()
    expect(persistLink).toHaveBeenCalledWith(expect.anything(), expect.any(String), { content: 'extracted text' })
    expect(requestOcrProcessing).not.toHaveBeenCalled()
  })

  it('return mode hands persistLink a null content when the extractor yields nothing', async () => {
    mockExtractAttachmentContent.mockResolvedValue(null)
    const { service } = makeHarness()
    const persistLink = jest.fn(async () => undefined)
    await service.upload({ ...input, textExtraction: 'return', persistLink })
    expect(persistLink).toHaveBeenCalledWith(expect.anything(), expect.any(String), { content: null })
  })

  it.each([
    [undefined, undefined],
    ['partition', undefined],
    ['return', 'return'],
    ['none', 'none'],
  ] as const)('marks a row stored with textExtraction %p as owner-managed text (%p)', async (mode, marker) => {
    const { service, attachment } = makeHarness()
    await service.upload({ ...input, ...(mode ? { textExtraction: mode } : {}), persistLink: jest.fn(async () => undefined) })
    const metadata = attachment.storageMetadata as Record<string, unknown>
    expect(metadata.textExtraction).toBe(marker)
    expect(metadata.assignments).toEqual(expect.any(Array))
  })

  it.each(['ocr', '', 'RETURN', null, 42])('rejects the unknown mode %p before reserving quota or storing', async (mode) => {
    const { service, driver, order } = makeHarness()
    const persistLink = jest.fn(async () => undefined)
    await expect(service.upload({ ...input, textExtraction: mode as never, persistLink })).rejects.toThrow(/Unknown attachment textExtraction mode/)
    expect(order).toEqual([])
    expect(driver.store).not.toHaveBeenCalled()
    expect(persistLink).not.toHaveBeenCalled()
  })

  it('none mode extracts nothing and never queues OCR even when the partition requires it', async () => {
    mockOcrAvailable.value = true
    const { service, attachment, driver } = makeHarness({ requiresOcr: true })
    const persistLink = jest.fn(async () => undefined)
    await service.upload({ ...input, textExtraction: 'none', persistLink })
    expect(driver.toLocalPath).not.toHaveBeenCalled()
    expect(mockExtractAttachmentContent).not.toHaveBeenCalled()
    expect(requestOcrProcessing).not.toHaveBeenCalled()
    expect(attachment.content).toBeNull()
    expect(persistLink.mock.calls[0]).toHaveLength(2)
  })
})

describe('ScopedAttachmentUploadError bundle-safe identity', () => {
  // The production build emits this module into several server chunks, so a
  // route's `instanceof` compares against a different copy of the class than the
  // DI-resolved service threw from. The check then fails silently, the error
  // escapes the caller's catch, and a deliberate 400 surfaces as a 500
  // (TC-WC-028, shard 13). Only the `Symbol.for` marker survives duplication.
  class DuplicateChunkCopy extends Error {
    readonly [Symbol.for('@open-mercato/ScopedAttachmentUploadError')] = true
    constructor(
      public readonly code: string,
      public readonly status: number,
    ) {
      super(code)
      this.name = 'ScopedAttachmentUploadError'
    }
  }

  it('recognizes an error thrown by another copy of the class', () => {
    const fromOtherChunk = new DuplicateChunkCopy('dangerous_executable', 400)

    expect(fromOtherChunk instanceof ScopedAttachmentUploadError).toBe(false)
    expect(isScopedAttachmentUploadError(fromOtherChunk)).toBe(true)
  })

  it('recognizes errors thrown by this copy of the class', () => {
    expect(isScopedAttachmentUploadError(new ScopedAttachmentUploadError('dangerous_executable', 400))).toBe(true)
  })

  it('does not claim unrelated errors or values', () => {
    expect(isScopedAttachmentUploadError(new Error('nope'))).toBe(false)
    expect(isScopedAttachmentUploadError({ code: 'dangerous_executable', status: 400 })).toBe(false)
    expect(isScopedAttachmentUploadError(null)).toBe(false)
    expect(isScopedAttachmentUploadError(undefined)).toBe(false)
  })
})
