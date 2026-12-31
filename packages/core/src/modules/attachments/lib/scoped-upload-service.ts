import { resolveAttachmentPartition } from './partitionScope'
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { Attachment } from '../data/entities'
import { attachmentCrudEvents, attachmentCrudIndexer } from './crud'
import type { StorageDriverFactory } from './drivers'
import { assertAttachmentStoragePartitionExists, getAttachmentStoragePolicy } from './drivers/storageValidation'
import { buildAttachmentFileUrl } from './imageUrls'
import { ensureAttachmentPartitionProtection } from './access-protection'
import { ensureDefaultPartitions, resolveDefaultPartitionCode } from './partitions'
import { extractAttachmentContent } from './textExtraction'
import { requestOcrProcessing } from './ocrQueue'
import { shouldUseLlmOcr } from './ocrService'
import { isAttachmentOcrAvailable } from './ocrHost'
import { assertAttachmentScopeInvariant } from './access'
import {
  mergeAttachmentMetadata,
  OWNER_MANAGED_TEXT_METADATA_KEY,
  upsertAssignment,
  type AttachmentAssignment,
} from './metadata'
import {
  detectAttachmentMimeType,
  hasDangerousExecutableExtension,
  isActiveContentAttachment,
  sanitizeAttachmentDisplayName,
  sanitizeUploadedFileName,
} from './security'
import { resolveAttachmentMaxBytes } from './upload-limits'
import type { AttachmentQuotaService } from './quota-service'
import { resolveUploadSource, storeUploadSource, type ResolvedUploadSource } from './uploadSource'

const logger = createLogger('attachments')

function isStorageObjectAlreadyExistsError(error: unknown): boolean {
  if (isStorageDriverError(error) && error.code === 'object_already_exists') return true
  if (!error || typeof error !== 'object') return false
  const candidate = error as {
    code?: unknown
    Code?: unknown
    name?: unknown
    details?: { errorCode?: unknown }
  }
  return [candidate.code, candidate.Code, candidate.name, candidate.details?.errorCode].some(
    (value) =>
      value === 'EEXIST' ||
      value === 'PreconditionFailed' ||
      value === 'BlobAlreadyExists' ||
      value === 'object_already_exists',
  )
}

export type ScopedAttachmentUploadErrorCode =
  | 'dangerous_executable'
  | 'max_upload_size'
  | 'active_content'
  | 'partition_unavailable'
  | 'quota_exceeded'
  | 'quota_target_exists'
  | 'quota_unavailable'
  | 'quota_recovery_unsupported'
  | 'storage_failed'
  | 'persistence_failed'

// Use Symbol.for so the marker survives module duplication across bundle
// boundaries. The production build emits this module into several server
// chunks, so a consumer's `instanceof` compares against a different copy of the
// class than the DI-resolved service threw from: the check silently fails, the
// error escapes the caller's catch, and a deliberate 400/413 surfaces as a 500.
const SCOPED_ATTACHMENT_UPLOAD_ERROR_MARKER = Symbol.for('@open-mercato/ScopedAttachmentUploadError')

export class ScopedAttachmentUploadError extends Error {
  readonly [SCOPED_ATTACHMENT_UPLOAD_ERROR_MARKER] = true

  constructor(
    public readonly code: ScopedAttachmentUploadErrorCode,
    public readonly status: number,
  ) {
    super(code)
    this.name = 'ScopedAttachmentUploadError'
  }
}

/**
 * Bundle-safe check for `ScopedAttachmentUploadError`. Prefer this over
 * `instanceof` at every call site — the class is duplicated across server
 * chunks, so `instanceof` is only reliable inside this module.
 */
export function isScopedAttachmentUploadError(error: unknown): error is ScopedAttachmentUploadError {
  return Boolean(error)
    && typeof error === 'object'
    && (error as Record<symbol, unknown>)[SCOPED_ATTACHMENT_UPLOAD_ERROR_MARKER] === true
}

/**
 * How an upload extracts text:
 * - `'partition'` (default): today's behavior. Text is extracted at upload only when the
 *   partition has `requiresOcr`, stored in `Attachment.content`, and LLM OCR is queued when
 *   available.
 * - `'return'`: the pure-JS extractor runs whatever the partition flag, LLM OCR is never
 *   queued, `Attachment.content` stays empty, and the text is handed to `persistLink` as
 *   its third argument (`{ content }`) instead.
 * - `'none'`: nothing is extracted and LLM OCR is never queued.
 */
export type AttachmentTextExtractionMode = 'partition' | 'return' | 'none'

const ATTACHMENT_TEXT_EXTRACTION_MODES: ReadonlySet<string> = new Set<AttachmentTextExtractionMode>(['partition', 'return', 'none'])

function resolveTextExtractionMode(value: unknown): AttachmentTextExtractionMode {
  if (value === undefined) return 'partition'
  if (typeof value === 'string' && ATTACHMENT_TEXT_EXTRACTION_MODES.has(value)) return value as AttachmentTextExtractionMode
  // A caller bug (the option is typed and never read from a request): fail before any quota or storage work.
  throw new TypeError(`[internal] Unknown attachment textExtraction mode: ${String(value)}`)
}

/** Third `persistLink` argument, passed only with `textExtraction: 'return'`. */
export type AttachmentPersistLinkExtras = {
  /** The extracted text, or `null` when the file type yields none. */
  content: string | null
}

export type AttachmentPersistLink = (
  tx: EntityManager,
  attachmentId: string,
  extras?: AttachmentPersistLinkExtras,
) => Promise<void> | void

export type ScopedAttachmentUploadInput = {
  tenantId: string
  organizationId: string
  entityId: string
  recordId: string
  fileName: string
  declaredMimeType?: string | null
  /** File bytes in memory. Pass this or `sourcePath`, not both. */
  buffer?: Buffer
  /**
   * A file on local disk, streamed to the storage driver instead of loaded into
   * memory (large system-generated files). The caller keeps ownership: the file
   * is not moved or removed.
   */
  sourcePath?: string
  tags?: string[]
  assignments?: AttachmentAssignment[]
  partitionCode?: string | null
  maxBytes?: number
  /**
   * Reject a partition flagged public, so a module-owned upload (documents,
   * warranty claims) never lands where an anonymous reader can reach it. The
   * tenant/organization half of that guarantee is not this flag's job: the
   * partition lookup below already matches only a global partition or one owned
   * by this tenant and organization, whether or not the flag is set.
   */
  requirePrivatePartition?: boolean
  requireConfiguredDriver?: boolean
  /**
   * Skip text extraction and OCR even when the partition asks for them: a
   * system-generated file (a report export) is data, not a document to
   * search, and extracting a large one copies it into the attachment row.
   */
  skipTextExtraction?: boolean
  /**
   * Persists a module-owned link row inside the same transaction as the
   * Attachment, so a link failure cannot leave a committed orphan attachment.
   * The callback receives only the generated id, never the entity or the
   * storage implementation. With `textExtraction: 'return'` it also receives
   * the extracted text.
   */
  persistLink?: AttachmentPersistLink
  /** Defaults to `'partition'`; see `AttachmentTextExtractionMode`. */
  textExtraction?: AttachmentTextExtractionMode
}

type QuotaRecoveryScheduler = (
  payload: { reservationId: string; tenantId: string; organizationId: string },
  delayMs: number,
) => Promise<void>

export class ScopedAttachmentUploadService {
  constructor(private readonly deps: {
    em: EntityManager
    dataEngine?: DataEngine | null
    storageDriverFactory: StorageDriverFactory
    attachmentQuotaService: AttachmentQuotaService
    attachmentQuotaRecoveryScheduler: QuotaRecoveryScheduler
  }) {}

  async upload(input: ScopedAttachmentUploadInput): Promise<Attachment> {
    const textExtraction = resolveTextExtractionMode(input.textExtraction)
    const safeName = sanitizeUploadedFileName(input.fileName)
    if (hasDangerousExecutableExtension(safeName)) {
      throw new ScopedAttachmentUploadError('dangerous_executable', 400)
    }
    let source: ResolvedUploadSource
    try {
      source = await resolveUploadSource({ buffer: input.buffer, sourcePath: input.sourcePath })
    } catch (error) {
      logger.error('Scoped attachment source could not be read', { err: error })
      throw new ScopedAttachmentUploadError('storage_failed', 500)
    }
    if (source.size > (input.maxBytes ?? resolveAttachmentMaxBytes())) {
      throw new ScopedAttachmentUploadError('max_upload_size', 413)
    }
    const mimeType = detectAttachmentMimeType(source.head, safeName, input.declaredMimeType ?? '')
    if (isActiveContentAttachment(source.head, safeName, mimeType)) {
      throw new ScopedAttachmentUploadError('active_content', 400)
    }

    const { em, storageDriverFactory, attachmentQuotaService, attachmentQuotaRecoveryScheduler } = this.deps
    if (getAttachmentStoragePolicy() === 'legacy') await ensureDefaultPartitions(em)
    const partitionCode = input.partitionCode ?? resolveDefaultPartitionCode(input.entityId)
    const partition = await resolveAttachmentPartition(em, partitionCode, input)
    assertAttachmentStoragePartitionExists(Boolean(partition))
    if (!partition) throw new ScopedAttachmentUploadError('partition_unavailable', 400)
    if (input.requirePrivatePartition && partition.isPublic) {
      throw new ScopedAttachmentUploadError('partition_unavailable', 403)
    }

    await ensureAttachmentPartitionProtection(em, partition)
    const driver = await storageDriverFactory.resolveForPartition(partition.code, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
    if (input.requireConfiguredDriver && driver.key !== (partition.storageDriver || 'local')) {
      throw new ScopedAttachmentUploadError('partition_unavailable', 503)
    }
    const preparedStoragePath = driver.prepareStoragePath?.({
      partitionCode: partition.code,
      orgId: input.organizationId,
      tenantId: input.tenantId,
      fileName: safeName,
    })
    if (!preparedStoragePath) {
      throw new ScopedAttachmentUploadError('quota_recovery_unsupported', 500)
    }

    let reservation: { id: string; leaseToken: string; expiresAt: Date } | null = null
    try {
      reservation = await attachmentQuotaService.reserve({
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        bytes: source.size,
        source: 'attachment',
        storageDriver: driver.key,
        storagePath: preparedStoragePath,
        partitionCode: partition.code,
      })
      await attachmentQuotaRecoveryScheduler({
        reservationId: reservation.id,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      }, Math.max(1_000, reservation.expiresAt.getTime() - Date.now()))
      await attachmentQuotaService.beginStorage(reservation.id, reservation.leaseToken)
    } catch (error) {
      if (reservation) {
        await attachmentQuotaService.release(reservation.id, reservation.leaseToken).catch(() => undefined)
      }
      const code = (error as { code?: unknown })?.code
      if (code === 'quota_exceeded') throw new ScopedAttachmentUploadError('quota_exceeded', 413)
      if (code === 'quota_target_exists') throw new ScopedAttachmentUploadError('quota_target_exists', 409)
      throw new ScopedAttachmentUploadError('quota_unavailable', 500)
    }

    if (!reservation) throw new ScopedAttachmentUploadError('quota_unavailable', 500)

    let storedPath = preparedStoragePath
    try {
      const stored = await storeUploadSource(driver, {
        partitionCode: partition.code,
        orgId: input.organizationId,
        tenantId: input.tenantId,
        fileName: safeName,
        storagePath: preparedStoragePath,
      }, source)
      storedPath = stored.storagePath
      await attachmentQuotaService.markStored(reservation.id, reservation.leaseToken)
    } catch (error) {
      if (isStorageObjectAlreadyExistsError(error)) {
        await attachmentQuotaService.release(reservation.id, reservation.leaseToken).catch(() => undefined)
        throw new ScopedAttachmentUploadError('quota_target_exists', 409)
      }
      await this.compensateStorage(driver, partition.code, storedPath, reservation)
      logger.error('Scoped attachment storage failed', { err: error })
      throw new ScopedAttachmentUploadError('storage_failed', 500)
    }

    let extractedContent: string | null = null
    const shouldExtractText = textExtraction === 'partition' && partition.requiresOcr && !input.skipTextExtraction
    const wantsLlmOcr = shouldExtractText && shouldUseLlmOcr(mimeType, safeName)
    const useLlmOcr = wantsLlmOcr ? await isAttachmentOcrAvailable() : false
    if (textExtraction === 'return' || (shouldExtractText && !useLlmOcr)) {
      try {
        const { filePath, cleanup } = await driver.toLocalPath(partition.code, storedPath)
        try {
          extractedContent = await extractAttachmentContent({ filePath, mimeType })
        } finally {
          await cleanup().catch(() => undefined)
        }
      } catch (error) {
        logger.error('Scoped attachment text extraction failed', { err: error })
      }
    }

    let assignments = input.assignments?.slice() ?? []
    assignments = upsertAssignment(assignments, { type: input.entityId, id: input.recordId })
    const metadata = mergeAttachmentMetadata(null, {
      assignments,
      tags: input.tags ?? [],
    })
    if (textExtraction !== 'partition') metadata[OWNER_MANAGED_TEXT_METADATA_KEY] = textExtraction
    const attachmentId = randomUUID()
    let attachment!: Attachment

    try {
      await em.transactional(async (tx) => {
        attachment = tx.create(Attachment, {
          id: attachmentId,
          entityId: input.entityId,
          recordId: input.recordId,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          fileName: sanitizeAttachmentDisplayName(input.fileName),
          mimeType,
          fileSize: source.size,
          partitionCode: partition.code,
          storageDriver: driver.key || partition.storageDriver || 'local',
          storagePath: storedPath,
          url: buildAttachmentFileUrl(attachmentId),
          content: textExtraction === 'partition' ? extractedContent : null,
          storageMetadata: metadata,
        })
        assertAttachmentScopeInvariant({ tenantId: attachment.tenantId, organizationId: attachment.organizationId })
        await tx.persist(attachment).flush()
        if (textExtraction === 'return') await input.persistLink?.(tx, attachmentId, { content: extractedContent })
        else await input.persistLink?.(tx, attachmentId)
        await attachmentQuotaService.completeAttachment(reservation.id, reservation.leaseToken, tx)
      })
    } catch (error) {
      await this.compensateStorage(driver, partition.code, storedPath, reservation)
      logger.error('Scoped attachment persistence failed', { err: error })
      // `persistLink` is where callers run their own authorization (the
      // documents module re-checks the edit capability inside this
      // transaction), so a deliberate HTTP error from it must reach the route
      // with its own status. Flattening it to 500 turns a documented 403 into
      // an apparent server fault.
      if (isCrudHttpError(error)) throw error
      throw new ScopedAttachmentUploadError('persistence_failed', 500)
    }

    if (useLlmOcr) {
      try {
        await requestOcrProcessing(em, attachment, driver, storedPath)
      } catch (error) {
        logger.error('Scoped attachment OCR scheduling failed', { err: error })
      }
    }
    if (this.deps.dataEngine) {
      await emitCrudSideEffects({
        dataEngine: this.deps.dataEngine,
        action: 'created',
        entity: attachment,
        identifiers: {
          id: attachment.id,
          organizationId: attachment.organizationId ?? null,
          tenantId: attachment.tenantId ?? null,
        },
        events: attachmentCrudEvents,
        indexer: attachmentCrudIndexer,
      })
      await this.deps.dataEngine.flushOrmEntityChanges()
    }
    return attachment
  }

  private async compensateStorage(
    driver: Awaited<ReturnType<StorageDriverFactory['resolveForPartition']>>,
    partitionCode: string,
    storagePath: string,
    reservation: { id: string; leaseToken: string },
  ): Promise<void> {
    try {
      const driverWithPending = driver as {
        deletePendingUpload?: (partitionCode: string, storagePath: string) => Promise<void>
      }
      if (typeof driverWithPending.deletePendingUpload === 'function') {
        await driverWithPending.deletePendingUpload(partitionCode, storagePath)
      } else if (typeof driver.deleteStrict === 'function') {
        await driver.deleteStrict(partitionCode, storagePath)
      } else {
        await driver.delete(partitionCode, storagePath)
      }
      await this.deps.attachmentQuotaService.release(reservation.id, reservation.leaseToken)
    } catch (error) {
      logger.error('Scoped attachment compensation failed', { err: error })
    }
  }
}
