import { LockMode, type FilterQuery } from '@mikro-orm/core'
import { primeAttachmentParentFeatures } from './parent-entity-access'
import { createReadStream, promises as fs } from 'node:fs'
import { Readable } from 'node:stream'
import { attachmentPartitionVisibility, indexAttachmentPartitions, resolveAttachmentPartition } from './partitionScope'
import { evaluateAttachmentAccess, type AttachmentAccessContext } from './access-runner'
import { ATTACHMENT_ROW_WRITE_LOCK, moveAttachmentOwnerAssignments } from './access-rows'
import type { AttachmentAccessAction } from './access-types'
import { throwAttachmentAccessError } from './access-errors'
import { ensureAttachmentPartitionProtection } from './access-protection'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { sql } from 'kysely'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Attachment, AttachmentPartition, AttachmentPrivacyCleanup } from '../data/entities'
import { attachmentAccessRequirementsSchema } from '../data/validators'
import { assertAttachmentScopeInvariant, checkAttachmentAccess } from './access'
import {
  collectAttachmentAccessTargets,
  getAttachmentAccessRegistry,
  matchesAttachmentAccessSelector,
  matchesAttachmentAccessTargets,
} from './access-registry'
import type { StorageDriverFactory } from './drivers'
import { readStoredFileStream } from './readSource'
import { assertAttachmentStoragePartitionExists, isAttachmentStorageConfigurationError } from './drivers/storageValidation'
import { buildAttachmentFileUrl } from './imageUrls'
import { renderImageRendition, type ImageRenditionSize } from './imageRendition'
import {
  isScopedAttachmentUploadError,
  type AttachmentPersistLink,
  type AttachmentTextExtractionMode,
  type ScopedAttachmentUploadErrorCode,
  type ScopedAttachmentUploadService,
} from './scoped-upload-service'
import { readAttachmentMetadata, type AttachmentAssignment } from './metadata'
import { resolveDefaultPartitionCode } from './partitions'
import {
  listAttachmentStorageReferences,
  lockAttachmentStorageForRemoval,
  lockAttachmentStorageReferences,
  removeAttachmentRecord,
  resolveAttachmentStorageRelease,
} from './storageReferences'
import {
  buildAttachmentContentDisposition,
  canRenderInlineAttachment,
  hasDangerousExecutableExtension,
  hasDangerousExecutableUploadName,
} from './security'
import {
  isMultipartRequestWithinUploadLimit,
  resolveAttachmentMaxBytes,
  resolveAttachmentMultipartMaxBytes,
} from './upload-limits'
import { enqueuePurgedSectionSearchDelete, purgeDocumentStructure } from './documentStructure/purge'
import { deletePurgedDocumentSectionSearch, type DocumentSectionSearchEventBus } from './documentStructure/sectionSearchSync'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { attachmentCrudEvents, attachmentCrudIndexer } from './crud'
import { clearAttachmentThumbnailCache } from './thumbnailCache'

const logger = createLogger('attachments').child({ component: 'attachment-service' })

type AttachmentErrorMessage = {
  key: string
  fallback: string
}

/**
 * The scoped upload service reports failures as machine codes. Each maps to the
 * translation key the public attachment route uses for the same condition, and
 * the key is resolved server-side before it reaches the response body — clients
 * render the `error` field verbatim, so handing them a raw key would surface
 * `attachments.errors.quotaExceeded` as the user-facing message.
 */
const SCOPED_UPLOAD_ERROR_MESSAGES: Record<ScopedAttachmentUploadErrorCode, AttachmentErrorMessage> = {
  dangerous_executable: {
    key: 'attachments.errors.dangerousExecutable',
    fallback: 'Executable file types are not allowed as attachments.',
  },
  max_upload_size: {
    key: 'attachments.errors.maxUploadSize',
    fallback: 'Attachment exceeds the maximum upload size.',
  },
  active_content: {
    key: 'attachments.errors.activeContentBlocked',
    fallback: 'Active content uploads are not allowed.',
  },
  partition_unavailable: {
    key: 'attachments.errors.partitionUnavailable',
    fallback: 'Attachment partition is not available for this scope.',
  },
  quota_exceeded: {
    key: 'attachments.errors.quotaExceeded',
    fallback: 'Attachment storage quota exceeded for this tenant.',
  },
  quota_target_exists: {
    key: 'attachments.errors.storagePathExists',
    fallback: 'The target storage path already exists.',
  },
  quota_unavailable: {
    key: 'attachments.errors.quotaUnavailable',
    fallback: 'Storage quota accounting is unavailable.',
  },
  quota_recovery_unsupported: {
    key: 'attachments.errors.quotaRecoveryUnsupported',
    fallback: 'Storage driver cannot participate in quota recovery.',
  },
  storage_failed: {
    key: 'attachments.errors.storageFailed',
    fallback: 'Failed to store the attachment file.',
  },
  persistence_failed: {
    key: 'attachments.errors.persistenceFailed',
    fallback: 'Failed to persist attachment.',
  },
}

const ATTACHMENT_ID_SCHEMA = z.string().uuid()

const UPLOAD_FAILED_MESSAGE: AttachmentErrorMessage = {
  key: 'attachments.errors.uploadFailed',
  fallback: 'Attachment upload failed.',
}

const UPLOAD_SERVICE_UNAVAILABLE_MESSAGE: AttachmentErrorMessage = {
  key: 'attachments.errors.uploadServiceUnavailable',
  fallback: 'The attachment upload service is not available.',
}

async function translateAttachmentError(message: AttachmentErrorMessage): Promise<string> {
  const { t } = await resolveTranslations()
  return t(message.key, message.fallback)
}

export type AttachmentOwner = {
  entityId: string
  recordId: string
}

export type CreateScopedAttachmentInput = AttachmentOwner & {
  tenantId: string
  organizationId: string
  partitionCode: string
  fileName: string
  declaredMimeType?: string | null
  /** File bytes in memory. Pass this or `sourcePath`, not both. */
  buffer?: Buffer
  /**
   * A file on local disk that is streamed to storage instead of loaded into
   * memory (a large report export). The caller keeps and later removes it.
   */
  sourcePath?: string
  assignments?: AttachmentAssignment[]
  requireConfiguredDriver?: boolean
  /** Skip text extraction / OCR, e.g. for a system-generated file (see the scoped upload service). */
  skipTextExtraction?: boolean
  /**
   * Size cap for a file the system generated (a report export), in place of
   * the user upload cap. Tenant quota still applies.
   */
  maxBytes?: number
  /**
   * Persists a module-owned link inside the same transaction as the Attachment
   * row. The callback receives only the generated id, never an Attachment
   * entity or storage implementation. With `textExtraction: 'return'` it also
   * receives the extracted text as its third argument (`{ content }`).
   */
  persistLink?: AttachmentPersistLink
  /**
   * `'partition'` (default) keeps today's behavior: text is extracted only when
   * the partition has `requiresOcr`, stored in `Attachment.content`, and LLM OCR
   * is queued when available. `'return'` runs the pure-JS extractor whatever the
   * partition flag, never queues LLM OCR, leaves `Attachment.content` empty, and
   * hands the text to `persistLink` and to the result's `content`. `'none'`
   * extracts nothing and never queues OCR.
   *
   * In `'return'` mode a `null` text is ambiguous: the file has no extractable
   * text, or the extractor failed (logged, never thrown, so the upload still
   * succeeds). Callers that need to tell them apart must not rely on `content`.
   *
   * `skipTextExtraction` applies only to `'partition'` mode; `'return'` and
   * `'none'` ignore it. Unlike `skipTextExtraction`, both of them mark the row
   * owner-managed, which keeps document-structure extraction, its OCR and
   * section indexing off it.
   */
  textExtraction?: AttachmentTextExtractionMode
}

export type CreatedScopedAttachment = {
  id: string
  url: string
  fileName: string
  mimeType: string
  fileSize: number
  /**
   * Set only with `textExtraction: 'return'`: the extracted text, or `null` when there is none or
   * extraction failed (the two are not distinguished; see `textExtraction`).
   */
  content?: string | null
}

export type ReadScopedAttachmentInput = {
  attachmentId: string
  auth: NonNullable<AuthContext>
  expectedOwner: AttachmentOwner
  expectedAssignment?: AttachmentAssignment
  expectedPartitionCode?: string
  requirePrivatePartition?: boolean
  forceDownload?: boolean
}

export type ReadScopedAttachmentResult = {
  buffer: Buffer
  contentType: string
  contentDisposition: string
  fileName: string
  mimeType: string
}

/**
 * `readScoped` without the bytes in memory. The file is open when the promise
 * resolves; the caller must consume or destroy `stream`. `size` is the stored
 * byte count when the storage backend reports it.
 */
export type ReadScopedAttachmentStreamResult = Omit<ReadScopedAttachmentResult, 'buffer'> & {
  stream: Readable
  size?: number
}

export type ResolveScopedDownloadUrlInput = ReadScopedAttachmentInput & {
  /** Lifetime of the URL; default 60 s. */
  expiresInSeconds?: number
}

export type ScopedDownloadUrl = {
  url: string
  expiresAt: Date
}

/**
 * Server-side read for module code that has already decided, from its own
 * records, that a file may be published — for example a module serving its
 * own public logo to anonymous visitors. There is no principal: the caller's
 * ownership record is the authorization, so the lookup is pinned to the
 * caller's tenant and organization at the database boundary and the row must
 * belong to `expectedOwner` in `expectedPartitionCode`. Resolve the attachment
 * id and the owner from the module's own records, never from request input.
 * The method refuses any row covered by an access-resolver requirement or
 * declaration (see `.ai/specs/2026-10-06-attachments-owner-scoped-reads.md`).
 */
export type ReadScopedAttachmentForOwnerInput = {
  attachmentId: string
  tenantId: string
  organizationId: string
  expectedOwner: AttachmentOwner
  expectedAssignment?: AttachmentAssignment
  /**
   * The partition the row must be stored in. When omitted, it is the partition
   * `POST /api/attachments` stores the owner entity's uploads in when the
   * upload names no partition (`resolveDefaultPartitionCode`). Pass it for
   * files uploaded to any other partition.
   */
  expectedPartitionCode?: string
  forceDownload?: boolean
  /**
   * Serve a resized rendition instead of the stored bytes, through the same
   * raster pipeline as `GET /api/attachments/image/{id}` (magic-byte and
   * dimension checks, Sharp, thumbnail cache). Only inline-safe raster images
   * have renditions; anything else is a 404.
   */
  rendition?: ImageRenditionSize
}

export type OpenedScopedAttachment = {
  openStream(): Readable
  release(): Promise<void>
}

export type DescribeScopedAttachmentInput = Omit<ReadScopedAttachmentInput, 'forceDownload'> & {
  /** Owner-policy actions for metadata consumers. The default remains a read check. */
  access?: 'metadata' | 'metadata-and-read'
}

function describeAccessActions(access: DescribeScopedAttachmentInput['access']): AttachmentAccessAction[] {
  if (access === 'metadata') return ['metadata']
  if (access === 'metadata-and-read') return ['metadata', 'read']
  return ['read']
}

export type DescribedScopedAttachment = {
  id: string
  fileName: string
  mimeType: string
  fileSize: number
  partitionCode: string
}

export type DescribeManyScopedAttachmentsInput = {
  auth: NonNullable<AuthContext>
  items: Array<Omit<DescribeScopedAttachmentInput, 'auth'>>
}

export type AuthorizeAttachmentReadInput = {
  attachmentId: string
  auth: NonNullable<AuthContext>
  requirePrivateReadFeature?: boolean
  maxBytes?: number
  signal?: AbortSignal
}

export type AuthorizeManyAttachmentsInput = {
  attachmentIds: readonly string[]
  auth: NonNullable<AuthContext>
  requirePrivateReadFeature?: boolean
  onDenied?: 'throw' | 'omit'
}

export type AuthorizedAttachmentMetadata = {
  id: string
  fileName: string
  mimeType: string
  fileSize: number
  partitionCode: string
  entityId: string
  recordId: string
}

export type AuthorizedAttachmentContent = AuthorizedAttachmentMetadata & {
  buffer: Buffer
}

type ListScopedOwnerAttachmentIdsInput = {
  auth: NonNullable<AuthContext>
  expectedOwner: AttachmentOwner
  limit: number
}

type ReassignScopedAttachmentsInput = {
  auth: NonNullable<AuthContext>
  attachmentIds: string[]
  expectedOwner: AttachmentOwner
  destination: AttachmentOwner
  moveAssignments?: boolean
}

export type ReleaseScopedAttachmentInput = {
  attachmentId: string
  tenantId: string
  organizationId: string
  expectedOwner: AttachmentOwner
  /**
   * Required: releasing an attachment deletes the row *and* the provider bytes,
   * so the caller must name the one assignment it owns. The release only
   * proceeds when that assignment is the attachment's sole reference.
   */
  expectedAssignment: AttachmentAssignment
  expectedPartitionCode?: string
}

export type AttachmentProviderCleanup = () => Promise<void>

export type ReleaseOwnedScopedAttachmentsInput = {
  /** The owner whose references are removed, as primary owner or as an assignment. */
  owner: AttachmentOwner
  tenantId: string
  organizationId: string
}

export type ReleaseOwnedScopedAttachmentsResult = {
  /** Rows deleted because the owner was their primary owner and their only reference. */
  deleted: number
  /** Rows owned by `owner` re-pointed to their first remaining assignment. */
  repointed: number
  /** Rows owned by something else that only lost `owner`'s assignment. */
  detached: number
}

export type PrivacyAttachmentScope = {
  tenantId: string
  organizationId?: string | null
}

export type AttachmentRecordOwnerRef = {
  entityType: string
  recordId: string
  organizationId?: string | null
}

export type AttachmentSummaryForExport = {
  attachmentId: string
  fileName: string
  mimeType: string
  fileSize: number
  entityId: string
  recordId: string
  partitionCode: string
  createdAt: string
}

export type AttachmentReadByIdsEntry = {
  id: string
  fileName: string
  mimeType: string
  fileSize: number
  partitionCode: string
  entityId: string
  recordId: string
  organizationId: string | null
  tenantId: string | null
  openStream: () => Promise<Readable>
}

export type AttachmentDeleteByIdsResult = {
  deleted: number
  skippedShared: string[]
  failedIds: string[]
}

export type AttachmentDataExitObjectRef = {
  id: string
  path: string
  contentType: string | null
  sizeBytes: number
}

export interface AttachmentService {
  validateUpload(input: {
    contentLength?: string | null
    fileName?: string
    fileSize?: number
  }): void
  readUploadForm?(request: Request): Promise<FormData>
  createScoped(input: CreateScopedAttachmentInput): Promise<CreatedScopedAttachment>
  readScoped(input: ReadScopedAttachmentInput): Promise<ReadScopedAttachmentResult>
  readScopedForOwner?(input: ReadScopedAttachmentForOwnerInput): Promise<ReadScopedAttachmentResult>
  /** Opens an authorized attachment for repeated streaming. Release it after the last stream. */
  openScoped?(input: Omit<ReadScopedAttachmentInput, 'forceDownload'>): Promise<OpenedScopedAttachment>
  /**
   * Streaming `readScoped` for large files: the same checks, but the bytes are
   * not loaded into memory. Falls back to a buffered read for storage drivers
   * without `readStream`.
   */
  readScopedStream?(input: ReadScopedAttachmentInput): Promise<ReadScopedAttachmentStreamResult>
  /**
   * Runs every check `readScoped` runs and returns a short-lived URL the
   * browser can download the file from directly, with the same content type
   * and disposition. Resolves to `null` when the partition's storage driver
   * cannot sign URLs (local disk): read the file instead.
   */
  resolveScopedDownloadUrl?(input: ResolveScopedDownloadUrlInput): Promise<ScopedDownloadUrl | null>
  /**
   * Returns metadata without loading the file. By default this applies the
   * same checks as `readScoped`. Metadata consumers can request the metadata
   * policy alone or alongside the read policy for extracted text.
   */
  describeScoped?(input: DescribeScopedAttachmentInput): Promise<DescribedScopedAttachment>
  /**
   * `describeScoped` for several attachments of one actor: the rows and their
   * partitions load in one query each, then every item gets the same checks,
   * in order. Resolves to one result per item, in input order; throws the
   * first item's refusal, as a loop over `describeScoped` would.
   */
  describeManyScoped?(input: DescribeManyScopedAttachmentsInput): Promise<DescribedScopedAttachment[]>
  /**
   * Read-only batched principal-authorized metadata lookup pinned strictly to
   * non-null `(auth.tenantId, auth.orgId)`. Evaluates `evaluateAttachmentAccess`
   * with `requireAuthForPublic: true`, `requireParentEntityAccess: true`, and
   * `requirePrivateReadFeature` (default `true`), sharing one access context
   * across the batch. Never calls `em.flush()`.
   */
  describeManyAuthorized?(input: AuthorizeManyAttachmentsInput): Promise<AuthorizedAttachmentMetadata[]>
  /**
   * Read-only principal-authorized content read pinned strictly to non-null
   * `(auth.tenantId, auth.orgId)`. Evaluates a fresh `evaluateAttachmentAccess`
   * per call and enforces bounded streaming via `driver.readStream` when
   * `maxBytes` is supplied (refusing drivers that fail `supportsBoundedStreamRead`
   * with 503 `ATTACHMENT_BOUNDED_READ_UNSUPPORTED`, never falling back to `driver.read`).
   */
  readAuthorized?(input: AuthorizeAttachmentReadInput): Promise<AuthorizedAttachmentContent>
  listScopedOwnerAttachmentIds?(input: ListScopedOwnerAttachmentIdsInput): Promise<string[]>
  reassignScopedAttachments?(input: ReassignScopedAttachmentsInput, em: EntityManager): Promise<boolean>
  /**
   * Permanently deletes an attachment row and its stored object once no other row references it,
   * then emits `attachments.attachment.deleted` (with its query-index side effect) after commit.
   *
   * With `{ flush: false }` call it inside your own transaction and run the returned cleanup after
   * commit; it deletes the stored object when no other row references it, queues removal of the
   * purged sections' search records, clears cached thumbnails and emits the delete event. Always
   * invoke a returned cleanup; `undefined` means there is nothing left to clean up.
   *
   * Without `flush: false` the provider deletion runs after the row's own commit, and a failure of
   * it is thrown although the row is already gone.
   *
   * @deprecated Calling it with `{ flush: false }` outside a transaction. It still works for one
   * minor version but logs a warning, and its reference check is not locked, so two racing releases
   * of rows sharing the stored object keep it. Wrap the call in a transaction instead.
   */
  releaseScoped?(
    input: ReleaseScopedAttachmentInput,
    options?: { em?: EntityManager; flush?: boolean },
  ): Promise<AttachmentProviderCleanup | void>
  /**
   * Removes `owner`'s reference from every attachment row of the scope that carries it:
   * - a row whose primary owner is `owner` and that has no other assignment is deleted (its
   *   stored object only once no other row references it);
   * - a row whose primary owner is `owner` but that has other assignments is re-pointed to the
   *   first remaining assignment in stored order and loses `owner`'s assignment;
   * - a row whose primary owner is something else only loses `owner`'s assignment.
   *
   * Commits its own transaction, then deletes provider bytes; it refuses an entity manager that
   * is already inside a transaction. A retry after success finds nothing and returns zeros.
   *
   * Provider byte cleanup is best-effort: it runs after the commit, every deletion is attempted,
   * and a failure is logged and reported (`attachments.release_cleanup_failed`) instead of thrown,
   * because the rows are already gone and a retry could not find the bytes again. The result
   * therefore always describes the committed changes. (`releaseScoped` without `flush: false`
   * still throws such a failure after its commit.) Rows are locked together with every row sharing
   * their stored objects, in id order, so a concurrent single-object `releaseScoped` (which locks one
   * object's references in the same order) cannot deadlock with it. Other writers that lock these
   * rows in another order can still abort the transaction with a deadlock (40P01) or a
   * serialization failure; it then throws with nothing committed, and the caller must report it
   * and retry later (inbox_ops leaves the email to its maintenance sweep).
   *
   * All of the owner's rows are handled in this one transaction (one statement locks them, then
   * one storage-reference read per deleted row), so it is meant for owners with a bounded number
   * of rows, such as an inbound email (at most its ledger's parts); an owner with an unbounded
   * number of rows needs a batched release instead.
   *
   * A row created for, or assigned to, `owner` by a transaction that commits concurrently with the
   * lock statement may be missed (the statement does not see it). Callers MUST fence new writes
   * for the owner (commit a change that makes every later write for it fail, as inbox_ops does by
   * clearing the email's ingest claim in the soft delete) before releasing.
   */
  releaseOwnedScoped?(input: ReleaseOwnedScopedAttachmentsInput): Promise<ReleaseOwnedScopedAttachmentsResult>
  listByRecordRefs?(
    scope: PrivacyAttachmentScope,
    refs: readonly AttachmentRecordOwnerRef[],
  ): Promise<AttachmentSummaryForExport[]>
  readByIds?(
    scope: PrivacyAttachmentScope,
    ids: readonly string[],
  ): Promise<AttachmentReadByIdsEntry[]>
  deleteByIds?(
    scope: PrivacyAttachmentScope,
    ids: readonly string[],
    opts?: {
      dryRun?: boolean
      touchedRefs?: readonly AttachmentRecordOwnerRef[]
      requirePrimaryOwnerInTouchedRefs?: boolean
    },
  ): Promise<AttachmentDeleteByIdsResult>
  enumerateForDataExit?(
    scope: DataExitScope,
    options?: { signal?: AbortSignal },
  ): Promise<AttachmentDataExitObjectRef[]>
}

async function readRequestBodyWithinLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  const reader = request.body?.getReader()
  if (!reader) throw new CrudHttpError(400, { error: 'File is required' })
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel()
        throw new CrudHttpError(413, { error: 'Attachment exceeds the maximum upload size.' })
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const body = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}


const SCOPED_DOWNLOAD_URL_TTL_SECONDS = 60

function scopedReadHeaders(
  attachment: Attachment,
  input: Pick<ReadScopedAttachmentInput, 'forceDownload'>,
  storedContentType: string | undefined,
): Omit<ReadScopedAttachmentResult, 'buffer'> {
  const mimeType = attachment.mimeType || 'application/octet-stream'
  const renderInline = !input.forceDownload && canRenderInlineAttachment(mimeType)
  return {
    contentType: renderInline ? storedContentType ?? mimeType : 'application/octet-stream',
    contentDisposition: buildAttachmentContentDisposition(
      attachment.fileName,
      renderInline ? 'inline' : 'attachment',
    ),
    fileName: attachment.fileName,
    mimeType,
  }
}

function toDescribedScopedAttachment(attachment: Attachment): DescribedScopedAttachment {
  return {
    id: attachment.id,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType || 'application/octet-stream',
    fileSize: attachment.fileSize,
    partitionCode: attachment.partitionCode,
  }
}

function toAuthorizedAttachmentMetadata(attachment: Attachment): AuthorizedAttachmentMetadata {
  return {
    id: attachment.id,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType || 'application/octet-stream',
    fileSize: attachment.fileSize,
    partitionCode: attachment.partitionCode,
    entityId: attachment.entityId,
    recordId: attachment.recordId,
  }
}

type StreamCapableDriver = {
  readStream?: (partitionCode: string, storagePath: string) => Promise<Readable>
  capabilities?: { streamingDownload?: boolean } | null
}

export function supportsBoundedStreamRead(
  driver: StreamCapableDriver,
): driver is StreamCapableDriver & { readStream: (partitionCode: string, storagePath: string) => Promise<Readable> } {
  if (typeof driver.readStream !== 'function') return false
  if ('capabilities' in driver && driver.capabilities != null) {
    return driver.capabilities.streamingDownload === true
  }
  return true
}

function createAttachmentReadAbortError(): Error {
  const error = new Error('[internal] Attachment read aborted')
  error.name = 'AbortError'
  return error
}

function destroyStreamSafely(stream: Readable): void {
  const ignoreStreamError = () => {}
  stream.on('error', ignoreStreamError)
  stream.once('close', () => {
    stream.removeListener('error', ignoreStreamError)
  })
  stream.destroy()
}

async function readStreamWithinLimit(
  stream: Readable,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) {
    destroyStreamSafely(stream)
    throw createAttachmentReadAbortError()
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let settled = false

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('error', onError)
      stream.removeListener('close', onClose)
    }

    const finishError = (err: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const onAbort = () => {
      destroyStreamSafely(stream)
      finishError(createAttachmentReadAbortError())
    }

    const onData = (rawChunk: unknown) => {
      if (settled) return
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : rawChunk instanceof Uint8Array
          ? Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
          : Buffer.from(String(rawChunk))
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        destroyStreamSafely(stream)
        finishError(
          new CrudHttpError(413, {
            error: 'Attachment exceeds the maximum allowed size.',
            code: 'ATTACHMENT_SIZE_LIMIT_EXCEEDED',
          }),
        )
        return
      }
      chunks.push(chunk)
    }

    const onEnd = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(Buffer.concat(chunks, totalBytes))
    }

    const onError = (error: unknown) => {
      if (isAttachmentStorageConfigurationError(error)) {
        finishError(error)
        return
      }
      finishError(new CrudHttpError(404, { error: 'File not available' }))
    }

    const onClose = () => {
      if (settled) return
      if (signal?.aborted) {
        finishError(createAttachmentReadAbortError())
        return
      }
      finishError(new CrudHttpError(404, { error: 'File not available' }))
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
    stream.on('close', onClose)
  })
}

function assignmentMatches(candidate: AttachmentAssignment, expected: AttachmentAssignment): boolean {
  return candidate.type === expected.type && candidate.id === expected.id
}

function reportOwnedReleaseFailure(message: string, code: string, attachmentId: string, error: unknown): void {
  logger.error(message, { attachmentId, err: error })
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'attachments',
      code,
      attributes: { attachmentId },
    })
  } catch (reportFailure) {
    logger.warn('Failed to report an attachment cleanup failure', { err: reportFailure })
  }
}

/**
 * Locks, in one id-ordered statement, every row of the scope that references `owner` (as primary
 * owner, served by `attachments_entity_record_idx`, or as an assignment, found by jsonb containment
 * so `attachments_storage_metadata_gin_idx` serves it; both stored shapes of `assignments` are
 * probed: the array written today and the single legacy object) together with every row, of any
 * scope, that shares a stored object with one of them (`attachments_storage_reference_idx`).
 *
 * Taking the storage siblings in the same ordered lock keeps the lock order of `releaseScoped`
 * (which locks one object's references in id order): locking owner rows first and each row's
 * siblings later could deadlock against a concurrent release of a sibling.
 */
async function lockOwnedAttachmentRows(
  em: EntityManager,
  owner: AttachmentOwner,
  scope: { tenantId: string; organizationId: string },
): Promise<string[]> {
  const assignment = { type: owner.entityId, id: owner.recordId }
  const result = await sql<{ id: string }>`with "owned" as (
  select "id", "partition_code", "storage_path" from "attachments"
   where "tenant_id" = ${scope.tenantId} and "organization_id" = ${scope.organizationId}
     and (("entity_id" = ${owner.entityId} and "record_id" = ${owner.recordId})
       or "storage_metadata" @> ${JSON.stringify({ assignments: [assignment] })}::jsonb
       or "storage_metadata" @> ${JSON.stringify({ assignments: assignment })}::jsonb)
)
select "attachments"."id" from "attachments"
 where "attachments"."id" in (
   select "id" from "owned"
   union
   select "sibling"."id" from "attachments" as "sibling"
     join "owned" on "sibling"."partition_code" = "owned"."partition_code" and "sibling"."storage_path" = "owned"."storage_path"
 )
 order by "attachments"."id"
 for update of "attachments"`.execute(em.getKysely())
  return result.rows.map((row) => String(row.id))
}

/**
 * The distinct partitions of the owner's rows, read without locking before the release transaction,
 * so the storage drivers can be resolved before any row lock is held. Advisory only: the locked
 * read inside the transaction stays authoritative, and a partition that shows up only there is
 * resolved there.
 */
async function listOwnedAttachmentPartitionCodes(
  em: EntityManager,
  owner: AttachmentOwner,
  scope: { tenantId: string; organizationId: string },
): Promise<string[]> {
  const assignment = { type: owner.entityId, id: owner.recordId }
  const result = await sql<{ partition_code: string }>`select distinct "partition_code" from "attachments"
 where "tenant_id" = ${scope.tenantId} and "organization_id" = ${scope.organizationId}
   and (("entity_id" = ${owner.entityId} and "record_id" = ${owner.recordId})
     or "storage_metadata" @> ${JSON.stringify({ assignments: [assignment] })}::jsonb
     or "storage_metadata" @> ${JSON.stringify({ assignments: assignment })}::jsonb)`.execute(em.getKysely())
  return result.rows.map((row) => String(row.partition_code))
}

function assertScopedAttachmentOwner(
  attachment: Attachment,
  input: Pick<ReadScopedAttachmentInput, 'expectedOwner' | 'expectedAssignment' | 'expectedPartitionCode'>,
): void {
  if (input.expectedPartitionCode && attachment.partitionCode !== input.expectedPartitionCode) {
    throw new CrudHttpError(404, { error: 'Attachment not found' })
  }
  if (
    attachment.entityId !== input.expectedOwner.entityId ||
    attachment.recordId !== input.expectedOwner.recordId
  ) {
    throw new CrudHttpError(404, { error: 'Attachment not found' })
  }
  const { expectedAssignment } = input
  if (expectedAssignment) {
    const assignments = readAttachmentMetadata(attachment.storageMetadata).assignments ?? []
    if (!assignments.some((candidate) => assignmentMatches(candidate, expectedAssignment))) {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }
  }
}

function isMissingStorageObject(error: unknown): boolean {
  if (isStorageDriverError(error) && error.code === 'object_not_found') return true
  if (typeof error !== 'object' || error === null) return false
  return ('code' in error && error.code === 'ENOENT')
    || ('name' in error && error.name === 'NoSuchKey')
}

function partitionMatchesScope(
  partition: AttachmentPartition,
  tenantId: string | null | undefined,
  organizationId: string | null | undefined,
): boolean {
  const partitionTenantId = partition.tenantId ?? null
  const partitionOrganizationId = partition.organizationId ?? null
  if (partitionTenantId === null && partitionOrganizationId === null) return true
  if (partitionTenantId === null || partitionOrganizationId === null) return false
  return partitionTenantId === tenantId && partitionOrganizationId === organizationId
}

const DATA_EXIT_PAGE_SIZE = 500
const DATA_EXIT_PARTITION_CODE = 'data_exit'
const DATA_EXIT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATA_EXIT_PARTITION_CODE_RE = /^[a-zA-Z0-9_-]{1,64}$/
const DATA_EXIT_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const DATA_EXIT_WINDOWS_DRIVE_RE = /^[A-Za-z]:/
const DATA_EXIT_TENANT_SEGMENT_RE = /^tenant_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const DATA_EXIT_ORG_SEGMENT_RE = /^org_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

function normalizeNonEmptyScopeId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isSafeDataExitRelativePath(rawPath: unknown): rawPath is string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false
  if (DATA_EXIT_CONTROL_CHARS_RE.test(rawPath)) return false
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || rawPath.includes('\\')) return false
  if (DATA_EXIT_WINDOWS_DRIVE_RE.test(rawPath) || rawPath.includes('://')) return false
  const segments = rawPath.split('/')
  if (segments.length === 0) return false
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function isStoragePathWithinScope(storagePath: string, tenantId: string, organizationId: string): boolean {
  for (const segment of storagePath.split('/')) {
    const tenantMatch = DATA_EXIT_TENANT_SEGMENT_RE.exec(segment)
    if (tenantMatch && tenantMatch[1].toLowerCase() !== tenantId.toLowerCase()) {
      return false
    }
    const orgMatch = DATA_EXIT_ORG_SEGMENT_RE.exec(segment)
    if (orgMatch && orgMatch[1].toLowerCase() !== organizationId.toLowerCase()) {
      return false
    }
  }
  return true
}

function createDataExitAbortError(): Error {
  const error = new Error('[internal] attachments_data_exit_aborted')
  error.name = 'AbortError'
  return error
}

function resolveDriverForRecord(
  factory: StorageDriverFactory,
  record: { partitionCode: string; storageDriver?: string | null },
  scope?: { tenantId: string; organizationId: string },
) {
  if (typeof factory.resolveForAttachmentRecord === 'function') {
    return factory.resolveForAttachmentRecord(
      { partitionCode: record.partitionCode, storageDriver: record.storageDriver ?? null },
      scope,
    )
  }
  return factory.resolveForPartition(record.partitionCode, scope)
}

/**
 * A principal-free owner read cannot evaluate an access resolver, so a row that
 * a resolver protects must not be served at all. Fail closed on unreadable
 * requirement data rather than widening the read.
 */
function requiresOwnerAccessResolver(attachment: Attachment, partition: AttachmentPartition): boolean {
  const parsedRequirements = attachmentAccessRequirementsSchema.safeParse(partition.accessResolverRequirements ?? [])
  if (!parsedRequirements.success) return true
  const registry = getAttachmentAccessRegistry()
  if (registry.invalid) return true
  const targets = collectAttachmentAccessTargets(attachment)
  const requirements = [
    ...parsedRequirements.data,
    ...registry.protectedTargets.filter((target) => (
      matchesAttachmentAccessSelector(target.targetPartition, partition.code)
    )),
  ]
  if (requirements.some((requirement) => matchesAttachmentAccessTargets(requirement.targetEntity, targets))) return true
  return registry.resolvers.some((resolver) => (
    matchesAttachmentAccessSelector(resolver.targetPartition, partition.code)
    && matchesAttachmentAccessTargets(resolver.targetEntity ?? '*', targets)
  ))
}

export class DefaultAttachmentService implements AttachmentService {
  /**
   * The scoped upload service is supplied as a *resolver*, not an instance:
   * resolving it eagerly would drag its own dependencies (notably `dataEngine`)
   * into every container that merely constructs an `attachmentService`, even
   * one that never uploads. `createScoped` requires it — module uploads must
   * share the one reservation ledger rather than run a parallel quota
   * mechanism — so its absence surfaces there, at the call that needs it.
   */
  constructor(
    private readonly em: EntityManager,
    private readonly storageDriverFactory: StorageDriverFactory,
    private readonly resolveScopedUploadService?: (() => ScopedAttachmentUploadService | null) | null,
    private readonly resolveAccessContext?: (() => AttachmentAccessContext) | null,
    private readonly resolveDataEngine?: (() => DataEngine | null) | null,
    private readonly resolveSectionSearchEventBus?: () => DocumentSectionSearchEventBus | null,
  ) {}

  private async emitReleasedSideEffects(attachment: Attachment): Promise<void> {
    await clearAttachmentThumbnailCache(attachment.partitionCode, attachment.id)
    const dataEngine = this.resolveDataEngine?.() ?? null
    if (!dataEngine) return
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: attachment,
      identifiers: {
        id: attachment.id,
        organizationId: attachment.organizationId ?? null,
        tenantId: attachment.tenantId ?? null,
      },
      events: attachmentCrudEvents,
      indexer: attachmentCrudIndexer,
    })
    await dataEngine.flushOrmEntityChanges()
  }

  validateUpload(input: {
    contentLength?: string | null
    fileName?: string
    fileSize?: number
  }): void {
    if (!isMultipartRequestWithinUploadLimit(input.contentLength ?? null)) {
      throw new CrudHttpError(413, { error: 'Attachment exceeds the maximum upload size.', code: 'max_upload_size' })
    }
    if (input.fileName && hasDangerousExecutableExtension(input.fileName)) {
      throw new CrudHttpError(400, { error: SCOPED_UPLOAD_ERROR_MESSAGES.dangerous_executable.fallback, code: 'dangerous_executable' })
    }
    if (typeof input.fileSize === 'number' && input.fileSize > resolveAttachmentMaxBytes(null)) {
      throw new CrudHttpError(413, { error: 'Attachment exceeds the maximum upload size.', code: 'max_upload_size' })
    }
  }

  async readUploadForm(request: Request): Promise<FormData> {
    this.validateUpload({ contentLength: request.headers.get('content-length') })
    const contentType = request.headers.get('content-type') ?? ''
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      throw new CrudHttpError(400, { error: 'Expected multipart/form-data' })
    }
    const body = await readRequestBodyWithinLimit(request, resolveAttachmentMultipartMaxBytes())
    const responseBody = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer
    try {
      return await new Response(responseBody, { headers: { 'content-type': contentType } }).formData()
    } catch {
      throw new CrudHttpError(400, { error: 'Invalid multipart/form-data' })
    }
  }

  async createScoped(input: CreateScopedAttachmentInput): Promise<CreatedScopedAttachment> {
    assertAttachmentScopeInvariant(input)
    if (Boolean(input.buffer) === Boolean(input.sourcePath)) {
      throw new CrudHttpError(400, { error: 'Pass either buffer or sourcePath.' })
    }
    const dangerousName = input.buffer
      ? hasDangerousExecutableUploadName(input.fileName, input.buffer)
      : hasDangerousExecutableExtension(input.fileName)
    if (dangerousName) {
      throw new CrudHttpError(400, { error: SCOPED_UPLOAD_ERROR_MESSAGES.dangerous_executable.fallback, code: 'dangerous_executable' })
    }
    // A file source is size-checked by the upload service once it has been
    // stat'ed; a buffer is checked here so the user cap answers early.
    const bufferSize = input.buffer?.length
    this.validateUpload({ fileSize: input.maxBytes === undefined ? bufferSize : undefined })
    if (input.maxBytes !== undefined && bufferSize !== undefined && bufferSize > input.maxBytes) {
      throw new CrudHttpError(413, { error: 'Attachment exceeds the maximum upload size.', code: 'max_upload_size' })
    }

    // Delegate to the platform's scoped upload service rather than repeating its
    // work. It owns the fenced quota lease (reserve → storing → stored →
    // complete) that the recovery worker reconciles, writes to the provider
    // outside the database transaction, and emits the attachment CRUD side
    // effects. The previous implementation here ran a *second*, independent
    // quota mechanism on a different advisory-lock key that counted only
    // committed rows, so it could not see an in-flight reservation from the
    // public attachment route and the two paths could jointly exceed a tenant's
    // quota — and it wrote to storage inside the transaction, so a crash before
    // commit left bytes nothing accounted for.
    let uploadService: ScopedAttachmentUploadService | null = null
    try {
      uploadService = this.resolveScopedUploadService?.() ?? null
    } catch (error) {
      logger.error('Scoped attachment upload service could not be resolved', { err: error })
    }
    if (!uploadService) {
      throw new CrudHttpError(500, {
        error: await translateAttachmentError(UPLOAD_SERVICE_UNAVAILABLE_MESSAGE),
      })
    }

    // Passed through as given: the upload service applies the `'partition'` default and rejects an
    // unknown mode (a `null` from an untyped caller included) instead of this layer coercing it.
    const textExtraction = input.textExtraction
    let returnedContent: string | null = null
    // In 'return' mode the text reaches the caller only through `persistLink`'s third argument;
    // wrapping the callback captures it for the result even when the caller passed none.
    const persistLink: AttachmentPersistLink | undefined = textExtraction === 'return'
      ? async (tx, attachmentId, extras) => {
          returnedContent = extras?.content ?? null
          await input.persistLink?.(tx, attachmentId, extras)
        }
      : input.persistLink
    let attachment: Attachment
    try {
      attachment = await uploadService.upload({
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        entityId: input.entityId,
        recordId: input.recordId,
        fileName: input.fileName,
        ...(input.buffer ? { buffer: input.buffer } : { sourcePath: input.sourcePath }),
        declaredMimeType: input.declaredMimeType ?? null,
        assignments: input.assignments,
        partitionCode: input.partitionCode,
        requirePrivatePartition: true,
        requireConfiguredDriver: input.requireConfiguredDriver,
        skipTextExtraction: input.skipTextExtraction,
        persistLink,
        textExtraction,
        ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      })
    } catch (error) {
      if (isScopedAttachmentUploadError(error)) {
        const message = SCOPED_UPLOAD_ERROR_MESSAGES[error.code] ?? UPLOAD_FAILED_MESSAGE
        throw new CrudHttpError(error.status, { error: await translateAttachmentError(message), code: error.code })
      }
      throw error
    }

    const created: CreatedScopedAttachment = {
      id: attachment.id,
      url: attachment.url ?? buildAttachmentFileUrl(attachment.id),
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      fileSize: attachment.fileSize,
    }
    if (textExtraction === 'return') created.content = returnedContent
    return created
  }

  async readScoped(input: ReadScopedAttachmentInput): Promise<ReadScopedAttachmentResult> {
    const attachment = await this.findReadableScoped(input)
    return this.serveAttachment(attachment, { forceDownload: input.forceDownload })
  }

  async readScopedStream(input: ReadScopedAttachmentInput): Promise<ReadScopedAttachmentStreamResult> {
    const attachment = await this.findReadableScoped(input)
    const driver = await resolveDriverForRecord(this.storageDriverFactory, attachment, {
      tenantId: attachment.tenantId ?? '',
      organizationId: attachment.organizationId ?? '',
    })
    let result: Awaited<ReturnType<typeof readStoredFileStream>>
    try {
      result = await readStoredFileStream(driver, attachment.partitionCode, attachment.storagePath)
    } catch (error) {
      if (isAttachmentStorageConfigurationError(error)) throw error
      throw new CrudHttpError(404, { error: 'File not available' })
    }
    return {
      stream: result.stream,
      size: result.size ?? (attachment.fileSize > 0 ? attachment.fileSize : undefined),
      ...scopedReadHeaders(attachment, input, result.contentType),
    }
  }

  async resolveScopedDownloadUrl(input: ResolveScopedDownloadUrlInput): Promise<ScopedDownloadUrl | null> {
    const attachment = await this.findReadableScoped(input)
    const driver = await resolveDriverForRecord(this.storageDriverFactory, attachment, {
      tenantId: attachment.tenantId ?? '',
      organizationId: attachment.organizationId ?? '',
    })
    if (!driver.getDownloadUrl) return null
    const expiresInSeconds = Math.max(1, Math.floor(input.expiresInSeconds ?? SCOPED_DOWNLOAD_URL_TTL_SECONDS))
    const headers = scopedReadHeaders(attachment, input, undefined)
    let url: string
    try {
      url = await driver.getDownloadUrl(attachment.partitionCode, attachment.storagePath, {
        contentType: headers.contentType,
        contentDisposition: headers.contentDisposition,
        expiresInSeconds,
      })
    } catch (error) {
      if (isAttachmentStorageConfigurationError(error)) throw error
      throw new CrudHttpError(404, { error: 'File not available' })
    }
    return { url, expiresAt: new Date(Date.now() + expiresInSeconds * 1000) }
  }

  async openScoped(input: Omit<ReadScopedAttachmentInput, 'forceDownload'>): Promise<OpenedScopedAttachment> {
    const attachment = await this.findReadableScoped(input)
    const legacyUpload = attachment.entityId === 'sync_excel:upload' && attachment.partitionCode === 'privateAttachments'
    const metadata = attachment.storageMetadata
    const scope = { tenantId: attachment.tenantId ?? '', organizationId: attachment.organizationId ?? '' }
    const [organizationDirectory, tenantDirectory, fileName, extraDirectory] = attachment.storagePath.split('/')
    const legacyLocal = legacyUpload
      && metadata?.module === 'sync_excel'
      && metadata.temporary === true
      && metadata.uploadId === attachment.recordId
      && organizationDirectory === `org_${scope.organizationId}`
      && tenantDirectory === `tenant_${scope.tenantId}`
      && Boolean(fileName && /^[0-9]+_[a-f0-9]{12}_[a-zA-Z0-9._-]+$/.test(fileName))
      && extraDirectory === undefined

    const driver = legacyLocal
      ? this.storageDriverFactory.resolveForAttachment('local')
      : await resolveDriverForRecord(this.storageDriverFactory, attachment, scope)
    if (!legacyLocal && driver.key !== (attachment.storageDriver || 'local')) {
      throw new CrudHttpError(503, { error: await translateAttachmentError(UPLOAD_SERVICE_UNAVAILABLE_MESSAGE) })
    }
    let local: Awaited<ReturnType<typeof driver.toLocalPath>> | undefined
    try {
      local = await driver.toLocalPath(attachment.partitionCode, attachment.storagePath)
      const { filePath, cleanup } = local
      await fs.access(filePath)
      return { openStream: () => createReadStream(filePath), release: cleanup }
    } catch (error) {
      await local?.cleanup().catch((cleanupError: unknown) => {
        getTelemetryRuntime()?.reportError(cleanupError, { module: 'attachments', code: 'attachments.scoped_open_cleanup_failed' })
      })
      getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.scoped_open_failed' })
      const inlineCsv = legacyUpload ? metadata?.inlineCsvBase64 : undefined
      if (typeof inlineCsv === 'string' && inlineCsv.length > 0) {
        return { openStream: () => Readable.from([Buffer.from(inlineCsv, 'base64')]), release: async () => {} }
      }
      throw new CrudHttpError(404, { error: 'File not available' })
    }
  }

  async describeScoped(input: DescribeScopedAttachmentInput): Promise<DescribedScopedAttachment> {
    return toDescribedScopedAttachment(await this.findReadableScoped(input, describeAccessActions(input.access)))
  }

  async listScopedOwnerAttachmentIds(input: ListScopedOwnerAttachmentIdsInput): Promise<string[]> {
    const { auth, expectedOwner } = input
    if (!auth.tenantId || !auth.orgId) return throwAttachmentAccessError(403)
    const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }
    const limit = Number.isSafeInteger(input.limit) ? Math.max(1, Math.min(input.limit, 100)) : 100
    const attachments = await findWithDecryption(
      this.em,
      Attachment,
      { ...expectedOwner, ...scope },
      { fields: ['id'], orderBy: { id: 'asc' }, limit },
      scope,
    )
    const described = await this.describeManyScoped({
      auth,
      items: attachments.map(({ id: attachmentId }) => ({ attachmentId, expectedOwner })),
    })
    return described.map(({ id }) => id)
  }

  async reassignScopedAttachments(input: ReassignScopedAttachmentsInput, em: EntityManager): Promise<boolean> {
    if (!em.isInTransaction()) throw new Error('[internal] Reassigning attachments requires a transaction')
    const { auth, attachmentIds, expectedOwner, destination } = input
    if (!auth.tenantId || !auth.orgId) return throwAttachmentAccessError(403)
    const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }
    const attachments = await findWithDecryption(
      em,
      Attachment,
      { id: { $in: attachmentIds }, ...expectedOwner, ...scope },
      ATTACHMENT_ROW_WRITE_LOCK,
      scope,
    )
    if (attachments.length !== attachmentIds.length) return false

    if (attachments.length === 0) return true

    const partitionCodes = [...new Set(attachments.map((attachment) => attachment.partitionCode))]
    const partitions = await findWithDecryption(
      em,
      AttachmentPartition,
      { code: { $in: partitionCodes }, ...attachmentPartitionVisibility(scope) },
      undefined,
      scope,
    )
    const resolvePartition = indexAttachmentPartitions(partitions)
    const partitionsByCode = new Map<string, AttachmentPartition>()
    for (const code of partitionCodes) {
      const partition = resolvePartition(code, scope)
      if (!partition) return throwAttachmentAccessError(404)
      partitionsByCode.set(code, partition)
    }
    for (const partition of partitionsByCode.values()) await ensureAttachmentPartitionProtection(em, partition)

    const context = this.resolveAccessContext?.()
    const changes = []
    for (const attachment of attachments) {
      const partition = partitionsByCode.get(attachment.partitionCode)!
      const accessInput = { context, em, auth, partition, action: 'reassign' as const, requireAuthForPublic: true, requireParentEntityAccess: Boolean(context) }
      const sourceAccess = await evaluateAttachmentAccess({ ...accessInput, attachment })
      if (!sourceAccess.ok) await throwAttachmentAccessError(sourceAccess.status)
      const storageMetadata = input.moveAssignments
        ? moveAttachmentOwnerAssignments(attachment, destination)
        : attachment.storageMetadata
      const destinationAccess = await evaluateAttachmentAccess({
        ...accessInput, attachment: { ...attachment, ...destination, storageMetadata },
      })
      if (!destinationAccess.ok) await throwAttachmentAccessError(destinationAccess.status)
      changes.push({ attachment, storageMetadata })
    }
    for (const { attachment, storageMetadata } of changes) {
      attachment.entityId = destination.entityId
      attachment.recordId = destination.recordId
      if (input.moveAssignments) attachment.storageMetadata = storageMetadata
    }
    await em.flush()
    return true
  }

  async describeManyScoped(input: DescribeManyScopedAttachmentsInput): Promise<DescribedScopedAttachment[]> {
    if (input.items.length === 0) return []
    const { auth } = input
    const decryptionScope = { tenantId: auth.tenantId, organizationId: auth.orgId }
    const attachmentIds = [...new Set(input.items.map((item) => item.attachmentId))]
    const attachments = await findWithDecryption(
      this.em,
      Attachment,
      {
        id: { $in: attachmentIds },
        tenantId: auth.tenantId ?? null,
        organizationId: auth.orgId ?? null,
      },
      undefined,
      decryptionScope,
    )
    const attachmentsById = new Map(attachments.map((attachment) => [attachment.id, attachment]))
    const partitionCodes = [...new Set(attachments.map((attachment) => attachment.partitionCode))]
    const partitions = partitionCodes.length
      ? await findWithDecryption(this.em, AttachmentPartition, { code: { $in: partitionCodes }, ...attachmentPartitionVisibility(decryptionScope) }, undefined, decryptionScope)
      : []
    const partitionsByCode = indexAttachmentPartitions(partitions)

    const accessContext = this.resolveAccessContext?.()
    if (accessContext?.parentFeatureCache) {
      await primeAttachmentParentFeatures(accessContext.container, attachments, accessContext.parentFeatureCache, 'view', this.em)
    }
    const described: DescribedScopedAttachment[] = []
    for (const item of input.items) {
      const attachment = attachmentsById.get(item.attachmentId)
      if (!attachment) throw new CrudHttpError(404, { error: 'Attachment not found' })
      const partition = partitionsByCode(attachment.partitionCode, attachment)
      if (!partition) throw new CrudHttpError(500, { error: 'Attachment partition is not configured' })
      await this.assertScopedAccess({ ...item, auth }, attachment, partition, accessContext, describeAccessActions(item.access))
      described.push(toDescribedScopedAttachment(attachment))
    }
    return described
  }

  async describeManyAuthorized(input: AuthorizeManyAttachmentsInput): Promise<AuthorizedAttachmentMetadata[]> {
    const onDenied = input.onDenied ?? 'throw'
    const tenantId = normalizeNonEmptyScopeId(input.auth?.tenantId)
    const organizationId = normalizeNonEmptyScopeId(input.auth?.orgId)
    if (!tenantId || !organizationId) {
      if (onDenied === 'omit') return []
      return throwAttachmentAccessError(403)
    }
    if (input.attachmentIds.length === 0) return []

    const validIds = Array.from(
      new Set(input.attachmentIds.filter((id) => typeof id === 'string' && ATTACHMENT_ID_SCHEMA.safeParse(id).success)),
    )
    if (validIds.length === 0) {
      if (onDenied === 'omit') return []
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }

    const scope = { tenantId, organizationId }
    const pinnedAuth: NonNullable<AuthContext> = { ...input.auth, tenantId, orgId: organizationId }
    const attachments = await findWithDecryption(
      this.em,
      Attachment,
      { id: { $in: validIds }, tenantId, organizationId },
      undefined,
      scope,
    )
    const scopedAttachments = attachments.filter(
      (attachment) => attachment.tenantId === tenantId && attachment.organizationId === organizationId,
    )
    const attachmentsById = new Map(scopedAttachments.map((attachment) => [attachment.id, attachment]))
    const partitionCodes = [...new Set(scopedAttachments.map((attachment) => attachment.partitionCode))]
    const partitions = partitionCodes.length > 0
      ? await findWithDecryption(
          this.em,
          AttachmentPartition,
          { code: { $in: partitionCodes }, ...attachmentPartitionVisibility(scope) },
          undefined,
          scope,
        )
      : []
    const resolvePartition = indexAttachmentPartitions(partitions)

    const accessContext = this.resolveAccessContext?.()
    if (accessContext?.parentFeatureCache && scopedAttachments.length > 0) {
      await primeAttachmentParentFeatures(
        accessContext.container,
        scopedAttachments,
        accessContext.parentFeatureCache,
        'view',
        this.em,
      )
    }

    const requirePrivateReadFeature = input.requirePrivateReadFeature ?? true
    const described: AuthorizedAttachmentMetadata[] = []
    for (const attachmentId of input.attachmentIds) {
      if (typeof attachmentId !== 'string' || !ATTACHMENT_ID_SCHEMA.safeParse(attachmentId).success) {
        if (onDenied === 'omit') continue
        throw new CrudHttpError(404, { error: 'Attachment not found' })
      }
      const attachment = attachmentsById.get(attachmentId)
      if (!attachment) {
        if (onDenied === 'omit') continue
        throw new CrudHttpError(404, { error: 'Attachment not found' })
      }
      const partition = resolvePartition(attachment.partitionCode, scope)
      assertAttachmentStoragePartitionExists(Boolean(partition))
      if (!partition) {
        if (onDenied === 'omit') continue
        throw new CrudHttpError(500, { error: 'Attachment partition is not configured' })
      }
      if (!partitionMatchesScope(partition, tenantId, organizationId)) {
        if (onDenied === 'omit') continue
        throw new CrudHttpError(403, { error: 'Attachment partition is not accessible for this scope' })
      }
      const access = await evaluateAttachmentAccess({
        auth: pinnedAuth,
        attachment,
        partition,
        action: 'read',
        context: accessContext,
        em: this.em,
        requireAuthForPublic: true,
        requireParentEntityAccess: true,
        requirePrivateReadFeature,
      })
      if (!access.ok) {
        if (onDenied === 'omit') continue
        await throwAttachmentAccessError(access.status)
      }
      described.push(toAuthorizedAttachmentMetadata(attachment))
    }
    return described
  }

  async readAuthorized(input: AuthorizeAttachmentReadInput): Promise<AuthorizedAttachmentContent> {
    if (input.signal?.aborted) {
      throw createAttachmentReadAbortError()
    }
    const tenantId = normalizeNonEmptyScopeId(input.auth?.tenantId)
    const organizationId = normalizeNonEmptyScopeId(input.auth?.orgId)
    if (!tenantId || !organizationId) {
      return throwAttachmentAccessError(403)
    }
    if (typeof input.attachmentId !== 'string' || !ATTACHMENT_ID_SCHEMA.safeParse(input.attachmentId).success) {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }

    const scope = { tenantId, organizationId }
    const pinnedAuth: NonNullable<AuthContext> = { ...input.auth, tenantId, orgId: organizationId }
    const attachment = await findOneWithDecryption(
      this.em,
      Attachment,
      { id: input.attachmentId, tenantId, organizationId },
      undefined,
      scope,
    )
    if (!attachment || attachment.tenantId !== tenantId || attachment.organizationId !== organizationId) {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }
    const partition = await resolveAttachmentPartition(this.em, attachment.partitionCode, scope, { decrypt: true })
    assertAttachmentStoragePartitionExists(Boolean(partition))
    if (!partition) {
      throw new CrudHttpError(500, { error: 'Attachment partition is not configured' })
    }
    if (!partitionMatchesScope(partition, tenantId, organizationId)) {
      throw new CrudHttpError(403, { error: 'Attachment partition is not accessible for this scope' })
    }

    const accessContext = this.resolveAccessContext?.()
    const access = await evaluateAttachmentAccess({
      auth: pinnedAuth,
      attachment,
      partition,
      action: 'read',
      context: accessContext,
      em: this.em,
      requireAuthForPublic: true,
      requireParentEntityAccess: true,
      requirePrivateReadFeature: input.requirePrivateReadFeature ?? true,
    })
    if (!access.ok) {
      await throwAttachmentAccessError(access.status)
    }

    const hasMaxBytes = input.maxBytes !== undefined
    if (hasMaxBytes) {
      const maxBytes = input.maxBytes!
      if (!Number.isFinite(maxBytes) || maxBytes < 0 || attachment.fileSize > maxBytes) {
        throw new CrudHttpError(413, {
          error: 'Attachment exceeds the maximum allowed size.',
          code: 'ATTACHMENT_SIZE_LIMIT_EXCEEDED',
        })
      }
    }

    if (input.signal?.aborted) {
      throw createAttachmentReadAbortError()
    }

    const driver = await resolveDriverForRecord(this.storageDriverFactory, attachment, scope)

    if (hasMaxBytes) {
      if (!supportsBoundedStreamRead(driver)) {
        throw new CrudHttpError(503, {
          error: 'Attachment storage driver does not support bounded streaming reads.',
          code: 'ATTACHMENT_BOUNDED_READ_UNSUPPORTED',
        })
      }
      let stream: Readable
      try {
        stream = await driver.readStream(attachment.partitionCode, attachment.storagePath)
      } catch (error) {
        if (isAttachmentStorageConfigurationError(error)) throw error
        throw new CrudHttpError(404, { error: 'File not available' })
      }
      const buffer = await readStreamWithinLimit(stream, input.maxBytes!, input.signal)
      return {
        ...toAuthorizedAttachmentMetadata(attachment),
        buffer,
      }
    }

    if (input.signal && supportsBoundedStreamRead(driver)) {
      let stream: Readable
      try {
        stream = await driver.readStream(attachment.partitionCode, attachment.storagePath)
      } catch (error) {
        if (isAttachmentStorageConfigurationError(error)) throw error
        throw new CrudHttpError(404, { error: 'File not available' })
      }
      const buffer = await readStreamWithinLimit(stream, Number.MAX_SAFE_INTEGER, input.signal)
      return {
        ...toAuthorizedAttachmentMetadata(attachment),
        buffer,
      }
    }

    try {
      const stored = await driver.read(attachment.partitionCode, attachment.storagePath)
      return {
        ...toAuthorizedAttachmentMetadata(attachment),
        buffer: stored.buffer,
      }
    } catch (error) {
      if (isAttachmentStorageConfigurationError(error)) throw error
      throw new CrudHttpError(404, { error: 'File not available' })
    }
  }

  private async findReadableScoped(
    input: DescribeScopedAttachmentInput,
    actions: readonly AttachmentAccessAction[] = ['read'],
  ): Promise<Attachment> {
    // Scope the lookup at the database boundary so a foreign-tenant row is
    // never materialized, then keep checkAttachmentAccess below as defense in
    // depth. This service only ever stores fully scoped rows, so global rows
    // and super-admin status deliberately do not widen the requested scope —
    // a super admin reads another tenant's attachment by switching scope, not
    // by bypassing the filter.
    const attachment = await findOneWithDecryption(
      this.em,
      Attachment,
      {
        id: input.attachmentId,
        tenantId: input.auth.tenantId ?? null,
        organizationId: input.auth.orgId ?? null,
      },
      undefined,
      { tenantId: input.auth.tenantId, organizationId: input.auth.orgId },
    )
    if (!attachment) throw new CrudHttpError(404, { error: 'Attachment not found' })
    const partition = await resolveAttachmentPartition(this.em, attachment.partitionCode, attachment, { decrypt: true })
    assertAttachmentStoragePartitionExists(Boolean(partition))
    if (!partition) throw new CrudHttpError(500, { error: 'Attachment partition is not configured' })
    await this.assertScopedAccess(input, attachment, partition, this.resolveAccessContext?.(), actions)
    return attachment
  }

  private async assertScopedAccess(
    input: DescribeScopedAttachmentInput,
    attachment: Attachment,
    partition: AttachmentPartition,
    accessContext: AttachmentAccessContext | undefined,
    actions: readonly AttachmentAccessAction[],
  ): Promise<void> {
    for (const action of actions) {
      const access = await evaluateAttachmentAccess({
        auth: input.auth, attachment, partition, action,
        context: accessContext, requireAuthForPublic: true, requireParentEntityAccess: Boolean(accessContext),
      })
      if (!access.ok) await throwAttachmentAccessError(access.status)
    }
    if (!partitionMatchesScope(partition, input.auth.tenantId, input.auth.orgId)) {
      throw new CrudHttpError(403, { error: 'Attachment partition is not accessible for this scope' })
    }
    if (input.requirePrivatePartition && partition.isPublic) {
      throw new CrudHttpError(403, { error: 'Attachment partition is not accessible for this resource' })
    }
    assertScopedAttachmentOwner(attachment, input)
  }

  async readScopedForOwner(input: ReadScopedAttachmentForOwnerInput): Promise<ReadScopedAttachmentResult> {
    const tenantId = typeof input.tenantId === 'string' ? input.tenantId.trim() : ''
    const organizationId = typeof input.organizationId === 'string' ? input.organizationId.trim() : ''
    const partitionCode = input.expectedPartitionCode === undefined
      ? resolveDefaultPartitionCode(input.expectedOwner?.entityId)
      : typeof input.expectedPartitionCode === 'string' ? input.expectedPartitionCode.trim() : ''
    if (!tenantId || !organizationId || !partitionCode || !input.expectedOwner?.entityId || !input.expectedOwner?.recordId) {
      throw new CrudHttpError(500, {
        error: '[internal] Owner-scoped attachment reads require a tenant, organization, partition and owner',
      })
    }
    if (!ATTACHMENT_ID_SCHEMA.safeParse(input.attachmentId).success) {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }
    const scope = { tenantId, organizationId }
    const attachment = await findOneWithDecryption(
      this.em,
      Attachment,
      { id: input.attachmentId, tenantId, organizationId },
      undefined,
      scope,
    )
    if (!attachment || attachment.tenantId !== tenantId || attachment.organizationId !== organizationId) {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }
    const partition = await resolveAttachmentPartition(this.em, attachment.partitionCode, scope, { decrypt: true })
    if (!partition) throw new CrudHttpError(500, { error: '[internal] Attachment partition is not configured' })
    if (!partitionMatchesScope(partition, tenantId, organizationId)) {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }
    if (requiresOwnerAccessResolver(attachment, partition)) {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }
    assertScopedAttachmentOwner(attachment, { ...input, expectedPartitionCode: partitionCode })
    return this.serveAttachment(attachment, input)
  }

  private async serveAttachment(
    attachment: Attachment,
    input: { forceDownload?: boolean; rendition?: ImageRenditionSize },
  ): Promise<ReadScopedAttachmentResult> {
    if (input.rendition && (input.forceDownload || !canRenderInlineAttachment(attachment.mimeType))) {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }

    const driver = await resolveDriverForRecord(this.storageDriverFactory, attachment, {
      tenantId: attachment.tenantId ?? '',
      organizationId: attachment.organizationId ?? '',
    })
    const readStoredBytes = async () => {
      try {
        return await driver.read(attachment.partitionCode, attachment.storagePath)
      } catch (error) {
        if (isAttachmentStorageConfigurationError(error)) throw error
        if (input.rendition && !isMissingStorageObject(error)) throw error
        throw new CrudHttpError(404, { error: 'File not available' })
      }
    }

    if (input.rendition) {
      const rendered = await renderImageRendition({
        attachment,
        readSource: async () => (await readStoredBytes()).buffer,
        size: input.rendition,
        strictInputErrors: true,
      })
      if (!rendered.ok) {
        const error = 'reason' in rendered
          ? await translateAttachmentError({
              key: 'attachments.errors.imageDecodeFailed',
              fallback: 'Image could not be rendered',
            })
          : rendered.error
        throw new CrudHttpError(rendered.status, { error })
      }
      return {
        buffer: rendered.buffer,
        contentType: attachment.mimeType,
        contentDisposition: buildAttachmentContentDisposition(attachment.fileName, 'inline'),
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
      }
    }

    const result = await readStoredBytes()
    return { buffer: result.buffer, ...scopedReadHeaders(attachment, input, result.contentType) }
  }

  async releaseScoped(
    input: ReleaseScopedAttachmentInput,
    options: { em?: EntityManager; flush?: boolean } = {},
  ): Promise<AttachmentProviderCleanup | void> {
    const em = options.em ?? this.em
    // The type makes `expectedAssignment` mandatory, but this service is handed
    // out through untyped DI resolution and consumed through structural ports in
    // other packages, so the shared-reference guard is enforced at runtime too:
    // without it a caller could destroy an attachment other records still link.
    const expectedAssignment = input.expectedAssignment
    if (!expectedAssignment) {
      throw new CrudHttpError(500, {
        error: 'Attachment release requires the expected assignment of the releasing record',
      })
    }
    const isInTransaction = (em as { isInTransaction?: () => boolean }).isInTransaction
    if (
      options.flush !== false
      && typeof isInTransaction === 'function'
      && isInTransaction.call(em)
    ) {
      throw new CrudHttpError(500, {
        error: 'Attachment release inside an ambient transaction requires flush: false and deferred provider cleanup',
      })
    }
    const deferredOutsideTransaction = options.flush === false
      && typeof isInTransaction === 'function'
      && !isInTransaction.call(em)
    if (deferredOutsideTransaction) {
      logger.warn(
        '[deprecated] attachmentService.releaseScoped({ flush: false }) called outside a transaction; wrap it in a transaction so the storage reference lock is held until commit',
        { attachmentId: input.attachmentId },
      )
    }
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const attachment = await findOneWithDecryption(
      em,
      Attachment,
      {
        id: input.attachmentId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      },
      undefined,
      scope,
    )
    if (!attachment) throw new CrudHttpError(404, { error: 'Attachment not found' })
    if (
      attachment.entityId !== input.expectedOwner.entityId
      || attachment.recordId !== input.expectedOwner.recordId
      || (input.expectedPartitionCode && attachment.partitionCode !== input.expectedPartitionCode)
    ) {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    }
    const assignments = readAttachmentMetadata(attachment.storageMetadata).assignments ?? []
    if (!assignments.some((candidate) => assignmentMatches(candidate, expectedAssignment))) {
      throw new CrudHttpError(409, { error: 'Attachment is still referenced by another record' })
    }
    if (assignments.some((candidate) => !assignmentMatches(candidate, expectedAssignment))) {
      throw new CrudHttpError(409, { error: 'Attachment is still referenced by another record' })
    }

    const driver = await resolveDriverForRecord(this.storageDriverFactory, attachment, scope)
    const deleteProviderBytes = () => driver.delete(attachment.partitionCode, attachment.storagePath)
    if (options.flush === false) {
      const removal = deferredOutsideTransaction
        ? resolveAttachmentStorageRelease(await listAttachmentStorageReferences(em, attachment), attachment.id)
        : await lockAttachmentStorageForRemoval(em, attachment)
      if (!removal.removed) throw new CrudHttpError(404, { error: 'Attachment not found' })
      const purge = await purgeDocumentStructure(
        em,
        { attachmentId: attachment.id, tenantId: input.tenantId, organizationId: input.organizationId },
        { flush: false },
      )
      em.remove(attachment)
      const { indexedSectionIds } = purge
      return async () => {
        if (indexedSectionIds.length > 0) await enqueuePurgedSectionSearchDelete(scope, indexedSectionIds)
        if (removal.releaseStorage) await deleteProviderBytes()
        await this.emitReleasedSideEffects(attachment)
      }
    }
    const removal = await removeAttachmentRecord(em, attachment)
    if (!removal.removed) throw new CrudHttpError(404, { error: 'Attachment not found' })
    if (removal.releaseStorage) await deleteProviderBytes()
    await this.emitReleasedSideEffects(attachment)
  }

  async releaseOwnedScoped(input: ReleaseOwnedScopedAttachmentsInput): Promise<ReleaseOwnedScopedAttachmentsResult> {
    const ownerEntityId = typeof input.owner?.entityId === 'string' ? input.owner.entityId.trim() : ''
    const ownerRecordId = typeof input.owner?.recordId === 'string' ? input.owner.recordId.trim() : ''
    if (!ownerEntityId || !ownerRecordId || !input.tenantId || !input.organizationId) {
      throw new CrudHttpError(500, { error: 'Owned attachment release requires an owner and a tenant and organization scope' })
    }
    const isInTransaction = (this.em as { isInTransaction?: () => boolean }).isInTransaction
    if (typeof isInTransaction === 'function' && isInTransaction.call(this.em)) {
      throw new CrudHttpError(500, {
        error: 'Owned attachment release commits its own transaction before provider cleanup; call it outside a transaction',
      })
    }
    const owner = { entityId: ownerEntityId, recordId: ownerRecordId }
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const result: ReleaseOwnedScopedAttachmentsResult = { deleted: 0, repointed: 0, detached: 0 }
    const removedRows: Array<{ row: Attachment; indexedSectionIds: string[] }> = []
    const providerCleanups: Array<{ attachmentId: string; run: AttachmentProviderCleanup }> = []

    // One driver per partition for this call; an owner's rows usually share one partition. Drivers
    // are resolved before the transaction (from a non-locking read of the owner's partitions), so
    // resolution I/O does not run while the owner's rows and their storage siblings are locked; only
    // a partition first seen under the lock is resolved inside it. A partition whose resolution
    // fails here is retried lazily inside, so it fails the release only if a removed row needs it.
    const drivers = new Map<string, ReturnType<StorageDriverFactory['resolveForPartition']>>()
    const resolveDriver = (partitionCode: string) => {
      let driver = drivers.get(partitionCode)
      if (!driver) {
        driver = this.storageDriverFactory.resolveForPartition(partitionCode, scope)
        drivers.set(partitionCode, driver)
      }
      return driver
    }
    for (const partitionCode of await listOwnedAttachmentPartitionCodes(this.em, owner, scope)) {
      try {
        await resolveDriver(partitionCode)
      } catch (error) {
        logger.warn('Storage driver resolution failed before an owned attachment release; retried under the lock if needed', {
          partitionCode,
          err: error,
        })
        drivers.delete(partitionCode)
      }
    }
    await this.em.transactional(async (tx) => {
      const candidateIds = await lockOwnedAttachmentRows(tx, owner, scope)
      if (!candidateIds.length) return
      const rows = await findWithDecryption(
        tx,
        Attachment,
        { id: { $in: candidateIds }, tenantId: scope.tenantId, organizationId: scope.organizationId },
        { orderBy: { id: 'asc' }, refresh: true },
        scope,
      )
      // Rows removed earlier in this transaction still answer the storage-reference lock until
      // the flush, so they are discounted here; otherwise two rows sharing one stored object,
      // both released now, would each see the other and keep the bytes forever.
      const removedIds = new Set<string>()
      for (const row of rows) {
        const metadata = readAttachmentMetadata(row.storageMetadata)
        const assignments = metadata.assignments ?? []
        const remaining = assignments.filter((assignment) => (
          assignment.type !== owner.entityId || assignment.id !== owner.recordId
        ))
        const isPrimary = row.entityId === owner.entityId && row.recordId === owner.recordId
        if (isPrimary && !remaining.length) {
          // Re-read the row's storage references instead of trusting the locked set: a copy that
          // committed after the combined lock (it inserts a new row and locks nothing of ours)
          // shares the object, and only a fresh read sees it, so its bytes are kept. The read does
          // not lock: taking a late sibling's lock here, after the id-ordered statement, could
          // deadlock against a release of that sibling. Not locking it is safe, because every
          // other release locks all references of the object, this row among them, and so waits
          // for this commit and then sees this row gone (READ COMMITTED). One read per removed row;
          // `releaseOwnedScoped` is meant for owners with a bounded number of rows.
          const referenceIds = (await listAttachmentStorageReferences(tx, row)).filter((id) => !removedIds.has(id))
          const removal = resolveAttachmentStorageRelease(referenceIds, row.id)
          if (!removal.removed) continue
          if (removal.releaseStorage) {
            const driver = await resolveDriver(row.partitionCode)
            const partitionCode = row.partitionCode
            const storagePath = row.storagePath
            providerCleanups.push({ attachmentId: row.id, run: () => driver.delete(partitionCode, storagePath) })
          }
          const purge = await purgeDocumentStructure(
            tx,
            { attachmentId: row.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
            { flush: false },
          )
          removedIds.add(row.id)
          removedRows.push({ row, indexedSectionIds: purge.indexedSectionIds })
          tx.remove(row)
          result.deleted += 1
          continue
        }
        if (remaining.length === assignments.length && !isPrimary) continue
        row.storageMetadata = { ...metadata, assignments: remaining }
        if (isPrimary) {
          row.entityId = remaining[0].type
          row.recordId = remaining[0].id
          result.repointed += 1
        } else {
          result.detached += 1
        }
      }
      await tx.flush()
    })

    // Best-effort: the rows are committed as removed, so a failure must not misreport the release.
    for (const removed of removedRows) {
      if (removed.indexedSectionIds.length > 0) await enqueuePurgedSectionSearchDelete(scope, removed.indexedSectionIds)
    }
    for (const cleanup of providerCleanups) {
      try {
        await cleanup.run()
      } catch (error) {
        reportOwnedReleaseFailure('Owned attachment provider cleanup failed', 'attachments.release_cleanup_failed', cleanup.attachmentId, error)
      }
    }
    for (const removed of removedRows) {
      try {
        await this.emitReleasedSideEffects(removed.row)
      } catch (error) {
        reportOwnedReleaseFailure('Owned attachment release side effects failed', 'attachments.release_side_effects_failed', removed.row.id, error)
      }
    }
    return result
  }

  async listByRecordRefs(
    scope: PrivacyAttachmentScope,
    refs: readonly AttachmentRecordOwnerRef[],
  ): Promise<AttachmentSummaryForExport[]> {
    if (!scope.tenantId || refs.length === 0) return []
    const uniqueRefs = Array.from(
      new Map(
        refs
          .filter((ref) => ref.entityType && ref.recordId)
          .map((ref) => [
            `${ref.entityType}\0${ref.recordId}\0${ref.organizationId === undefined ? '*' : (ref.organizationId ?? 'null')}`,
            ref,
          ]),
      ).values(),
    )
    if (uniqueRefs.length === 0) return []

    const results: AttachmentSummaryForExport[] = []
    const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? undefined }
    const batchSize = 100

    for (let offset = 0; offset < uniqueRefs.length; offset += batchSize) {
      const batch = uniqueRefs.slice(offset, offset + batchSize)
      const where: Record<string, unknown> = {
        tenantId: scope.tenantId,
        $or: batch.map((ref) => {
          const base = { entityId: ref.entityType, recordId: ref.recordId }
          if (ref.organizationId === undefined) return base
          if (ref.organizationId === null) return { ...base, organizationId: null }
          return {
            ...base,
            $or: [{ organizationId: ref.organizationId }, { organizationId: null }],
          }
        }),
      }
      if (scope.organizationId) {
        where.$and = [
          { $or: [{ organizationId: scope.organizationId }, { organizationId: null }] },
        ]
      }
      const rows = await findWithDecryption(
        this.em,
        Attachment,
        where,
        { orderBy: { createdAt: 'asc', id: 'asc' } },
        decryptScope,
      )
      for (const row of rows) {
        const rowOrgId = row.organizationId ?? null
        const matchesBatchRef = batch.some((ref) => {
          if (ref.entityType !== row.entityId || ref.recordId !== row.recordId) return false
          if (ref.organizationId === undefined) return true
          if (ref.organizationId === null) return rowOrgId === null
          return rowOrgId === ref.organizationId || rowOrgId === null
        })
        if (!matchesBatchRef) continue
        results.push({
          attachmentId: row.id,
          fileName: row.fileName,
          mimeType: row.mimeType,
          fileSize: Math.max(0, Number(row.fileSize ?? 0)),
          entityId: row.entityId,
          recordId: row.recordId,
          partitionCode: row.partitionCode,
          createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt ?? ''),
        })
      }
    }

    const deduped = Array.from(new Map(results.map((item) => [item.attachmentId, item])).values())
    deduped.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.attachmentId.localeCompare(b.attachmentId))
    return deduped
  }

  async readByIds(
    scope: PrivacyAttachmentScope,
    ids: readonly string[],
  ): Promise<AttachmentReadByIdsEntry[]> {
    if (!scope.tenantId || ids.length === 0) return []
    const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0)))
    if (uniqueIds.length === 0) return []

    const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? undefined }
    const where: Record<string, unknown> = {
      tenantId: scope.tenantId,
      id: { $in: uniqueIds },
    }
    if (scope.organizationId) {
      where.$or = [{ organizationId: scope.organizationId }, { organizationId: null }]
    }

    const rows = await findWithDecryption(
      this.em,
      Attachment,
      where,
      { orderBy: { createdAt: 'asc', id: 'asc' } },
      decryptScope,
    )

    return rows.map((row) => ({
      id: row.id,
      fileName: row.fileName,
      mimeType: row.mimeType,
      fileSize: Math.max(0, Number(row.fileSize ?? 0)),
      partitionCode: row.partitionCode,
      entityId: row.entityId,
      recordId: row.recordId,
      organizationId: row.organizationId ?? null,
      tenantId: row.tenantId ?? null,
      openStream: async (): Promise<Readable> => {
        const resolvedOrgId = row.organizationId ?? scope.organizationId ?? null
        const driver = await resolveDriverForRecord(
          this.storageDriverFactory,
          row,
          resolvedOrgId ? { tenantId: scope.tenantId, organizationId: resolvedOrgId } : undefined,
        )
        if (typeof driver.readStream === 'function') {
          return driver.readStream(row.partitionCode, row.storagePath)
        }
        const stored = await driver.read(row.partitionCode, row.storagePath)
        return Readable.from(stored.buffer)
      },
    }))
  }

  async deleteByIds(
    scope: PrivacyAttachmentScope,
    ids: readonly string[],
    opts: {
      dryRun?: boolean
      touchedRefs?: readonly AttachmentRecordOwnerRef[]
      requirePrimaryOwnerInTouchedRefs?: boolean
    } = {},
  ): Promise<AttachmentDeleteByIdsResult> {
    if (!scope.tenantId || ids.length === 0) {
      return { deleted: 0, skippedShared: [], failedIds: [] }
    }
    const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0)))
    if (uniqueIds.length === 0) {
      return { deleted: 0, skippedShared: [], failedIds: [] }
    }

    const touchedRefs = opts.touchedRefs
    const requirePrimaryOwner = opts.requirePrimaryOwnerInTouchedRefs === true
    const touchedSet = new Set(
      (touchedRefs ?? []).map((ref) => `${ref.entityType}\0${ref.recordId}`),
    )
    const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? undefined }
    const scopeWhere = {
      tenantId: scope.tenantId,
      ...(scope.organizationId
        ? { $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }
        : {}),
    }
    const where: FilterQuery<Attachment> = { ...scopeWhere, id: { $in: uniqueIds } }

    const rows = await findWithDecryption(
      this.em,
      Attachment,
      where,
      { orderBy: { createdAt: 'asc', id: 'asc' } },
      decryptScope,
    )

    const skippedShared: string[] = []
    const failedIds: string[] = []
    let deleted = 0

    const matchesPrimaryOwnerRef = (
      entityType: string,
      recordId: string,
      attachmentOrgId: string | null | undefined,
    ): boolean => {
      if (!touchedRefs || touchedRefs.length === 0) return false
      const normalizedAttachmentOrg = attachmentOrgId ?? null
      return touchedRefs.some((ref) => {
        if (ref.entityType !== entityType || ref.recordId !== recordId) return false
        if (ref.organizationId === undefined) return true
        if (ref.organizationId === null) return normalizedAttachmentOrg === null
        return normalizedAttachmentOrg === null || ref.organizationId === normalizedAttachmentOrg
      })
    }

    const isPreservedByOwnershipOrSharing = (attachment: Attachment): boolean => {
      if (
        requirePrimaryOwner &&
        !matchesPrimaryOwnerRef(attachment.entityId, attachment.recordId, attachment.organizationId)
      ) {
        return true
      }
      if (touchedSet.size === 0) return false
      return (readAttachmentMetadata(attachment.storageMetadata).assignments ?? []).some((assignment) => {
        const isOwner = assignment.type === attachment.entityId && assignment.id === attachment.recordId
        return !isOwner && !touchedSet.has(`${assignment.type}\0${assignment.id}`)
      })
    }

    if (opts.dryRun) {
      for (const row of rows) {
        if (isPreservedByOwnershipOrSharing(row)) skippedShared.push(row.id)
        else deleted += 1
      }
      return { deleted, skippedShared, failedIds }
    }

    const rowsById = new Map(rows.map((row) => [row.id, row]))
    for (const id of uniqueIds) {
      try {
        const row = rowsById.get(id)
        if (row) {
          const retained = await this.em.fork().transactional(async (tx) => {
            const removal = await lockAttachmentStorageForRemoval(tx, row)
            if (!removal.removed) return false
            const locked = await findOneWithDecryption<Attachment>(
              tx, Attachment, { ...scopeWhere, id }, { refresh: true }, decryptScope,
            )
            if (!locked) return false
            if (locked.partitionCode !== row.partitionCode || locked.storagePath !== row.storagePath) {
              throw new Error('[internal] Attachment storage changed during privacy cleanup')
            }
            if (isPreservedByOwnershipOrSharing(locked)) return true
            const organizationId = locked.organizationId ?? scope.organizationId ?? null
            const purge = organizationId ? await purgeDocumentStructure(
              tx,
              { attachmentId: id, tenantId: scope.tenantId, organizationId },
              { flush: false },
            ) : null
            tx.persist(tx.create(AttachmentPrivacyCleanup, {
              id,
              tenantId: scope.tenantId,
              organizationId,
              partitionCode: locked.partitionCode,
              storagePath: removal.releaseStorage ? locked.storagePath : null,
              indexedSectionIds: purge?.indexedSectionIds ?? [],
            }))
            tx.remove(locked)
            await tx.flush()
            return false
          })
          if (retained) {
            skippedShared.push(id)
            continue
          }
        }

        const cleaned = await this.em.fork().transactional(async (tx) => {
          const cleanup = await findOneWithDecryption<AttachmentPrivacyCleanup>(
            tx, AttachmentPrivacyCleanup, { ...scopeWhere, id },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, decryptScope,
          )
          if (!cleanup) return false
          const { partitionCode, storagePath, indexedSectionIds, tenantId, organizationId } = cleanup
          if (indexedSectionIds.length > 0) {
            const eventBus = this.resolveSectionSearchEventBus?.()
            if (!eventBus || !organizationId) {
              throw new Error('[internal] Durable section search cleanup requires a scoped event bus')
            }
            await deletePurgedDocumentSectionSearch(eventBus, { tenantId, organizationId }, indexedSectionIds)
          }
          await clearAttachmentThumbnailCache(partitionCode, id, { throwOnFailure: true })
          if (storagePath && (await lockAttachmentStorageReferences(tx, { partitionCode, storagePath })).length === 0) {
            const driver = await resolveDriverForRecord(
              this.storageDriverFactory,
              { partitionCode, storageDriver: row?.storageDriver ?? null },
              organizationId ? { tenantId, organizationId } : undefined,
            )
            if (driver.deleteStrict) await driver.deleteStrict(partitionCode, storagePath)
            else await driver.delete(partitionCode, storagePath)
          }
          tx.remove(cleanup)
          await tx.flush()
          return true
        })
        if (cleaned) deleted += 1
      } catch (error) {
        logger.warn('Failed to purge attachment during privacy post-erase', {
          err: error,
          attachmentId: id,
          tenantId: scope.tenantId,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'attachments',
          code: 'attachments.privacy_delete_failed',
          attributes: { attachmentId: id },
        })
        failedIds.push(id)
      }
    }

    return { deleted, skippedShared, failedIds }
  }

  async enumerateForDataExit(
    scope: DataExitScope,
    options: { signal?: AbortSignal } = {},
  ): Promise<AttachmentDataExitObjectRef[]> {
    const tenantId = normalizeNonEmptyScopeId(scope?.tenantId)
    if (!tenantId) {
      throw new Error('[internal] attachments_data_exit_scope_invalid')
    }
    if (scope.organizationId !== null && scope.organizationId !== undefined) {
      const normalizedOrg = normalizeNonEmptyScopeId(scope.organizationId)
      if (!normalizedOrg) {
        throw new Error('[internal] attachments_data_exit_scope_invalid')
      }
    }
    const organizationId = scope.organizationId ? scope.organizationId.trim() : null
    const decryptScope = { tenantId, organizationId: organizationId ?? undefined }
    const verifiedPartitions = new Set<string>()
    const byId = new Map<string, AttachmentDataExitObjectRef>()
    let lastId: string | null = null

    while (true) {
      if (options.signal?.aborted) {
        throw createDataExitAbortError()
      }
      const where: FilterQuery<Attachment> = {
        tenantId,
        organizationId: organizationId ?? { $ne: null },
        partitionCode: { $ne: DATA_EXIT_PARTITION_CODE },
        ...(lastId ? { id: { $gt: lastId } } : {}),
      }
      const rows: Attachment[] = await findWithDecryption(
        this.em,
        Attachment,
        where,
        {
          fields: ['id', 'tenantId', 'organizationId', 'partitionCode', 'mimeType', 'fileSize', 'storagePath'],
          orderBy: { id: 'asc' },
          limit: DATA_EXIT_PAGE_SIZE,
        },
        decryptScope,
      )
      if (rows.length === 0) break

      for (const row of rows) {
        if (options.signal?.aborted) {
          throw createDataExitAbortError()
        }
        const rowTenantId = normalizeNonEmptyScopeId(row.tenantId)
        const rowOrgId = normalizeNonEmptyScopeId(row.organizationId)
        // Enforce strict per-row scope isolation: reject foreign, global, or partial-null rows.
        if (rowTenantId !== tenantId || !rowOrgId) continue
        if (organizationId !== null && rowOrgId !== organizationId) continue
        if (row.partitionCode === DATA_EXIT_PARTITION_CODE) continue

        if (
          typeof row.id !== 'string'
          || !DATA_EXIT_UUID_RE.test(row.id)
          || typeof row.partitionCode !== 'string'
          || !DATA_EXIT_PARTITION_CODE_RE.test(row.partitionCode)
          || !isSafeDataExitRelativePath(row.storagePath)
          || !isStoragePathWithinScope(row.storagePath, rowTenantId, rowOrgId)
        ) {
          throw new Error('[internal] attachments_data_exit_storage_boundary_violation')
        }

        const partitionKey = `${row.partitionCode}\0${rowOrgId}`
        if (!verifiedPartitions.has(partitionKey)) {
          if (!this.storageDriverFactory || typeof this.storageDriverFactory.resolveForPartition !== 'function') {
            throw new Error('[internal] attachments_data_exit_storage_unavailable')
          }
          try {
            await this.storageDriverFactory.resolveForPartition(row.partitionCode, {
              tenantId: rowTenantId,
              organizationId: rowOrgId,
            })
          } catch (error) {
            logger.warn('Attachment storage partition unavailable during GDPR return enumeration', {
              tenantId: rowTenantId,
              organizationId: rowOrgId,
            })
            getTelemetryRuntime()?.reportError(error, {
              module: 'attachments',
              code: 'attachments.data_exit_storage_unavailable',
              attributes: { tenantId: rowTenantId, organizationId: rowOrgId },
            })
            throw new Error('[internal] attachments_data_exit_storage_unavailable')
          }
          verifiedPartitions.add(partitionKey)
        }

        const numericSize = Number(row.fileSize ?? 0)
        byId.set(row.id, {
          id: row.id,
          // Logical archive-relative path only; never expose backend storagePath or credentials.
          path: `files/${row.id}`,
          contentType: typeof row.mimeType === 'string' && row.mimeType.trim().length > 0 ? row.mimeType : null,
          sizeBytes: Number.isFinite(numericSize) && numericSize > 0 ? numericSize : 0,
        })
      }

      const nextLastId = rows[rows.length - 1]?.id ?? null
      if (rows.length < DATA_EXIT_PAGE_SIZE || !nextLastId || nextLastId === lastId) break
      lastId = nextLastId
    }

    return Array.from(byId.values()).sort((left, right) => left.id.localeCompare(right.id))
  }
}
