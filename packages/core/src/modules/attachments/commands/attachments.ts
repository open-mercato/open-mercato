import { randomUUID } from 'crypto'
import { LockMode, QueryOrder } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { z } from 'zod'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createVisibleDefinitionScopeClause } from '@open-mercato/core/modules/entities/lib/definition-scope-where'
import { E } from '#generated/entities.ids.generated'
import { Attachment, AttachmentPartition } from '../data/entities'
import { assertAttachmentScopeInvariant } from '../lib/access'
import { attachmentAccessErrorBody, throwAttachmentAccessError } from '../lib/access-errors'
import { prepareAttachmentMutation } from '../lib/access-mutation'
import { ensureAttachmentPartitionProtection } from '../lib/access-protection'
import { assertAttachmentOwnerAccess } from '../lib/access-query'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '../lib/access-runner'
import { ATTACHMENT_AUDIT_RESOURCE_KIND } from '../lib/audit'
import { attachmentCrudEvents, attachmentCrudIndexer } from '../lib/crud'
import { enqueuePurgedSectionSearchDelete, purgeDocumentStructure } from '../lib/documentStructure/purge'
import { StorageDriverFactory } from '../lib/drivers'
import { assertAttachmentStoragePartitionExists, getAttachmentStoragePolicy } from '../lib/drivers/storageValidation'
import { buildAttachmentFileUrl, buildAttachmentImageUrl, slugifyAttachmentFileName } from '../lib/imageUrls'
import {
  mergeAttachmentMetadata,
  normalizeAttachmentAssignments,
  normalizeAttachmentTags,
  readAttachmentMetadata,
  upsertAssignment,
  type AttachmentAssignment,
} from '../lib/metadata'
import { resolveDefaultAttachmentOcrEnabled } from '../lib/ocrConfig'
import { isAttachmentOcrAvailable } from '../lib/ocrHost'
import { requestOcrProcessing } from '../lib/ocrQueue'
import { shouldUseLlmOcr } from '../lib/ocrService'
import { canUseAttachmentPartition, resolveAttachmentPartition } from '../lib/partitionScope'
import {
  RESERVED_SYSTEM_PARTITION_CODES,
  ensureDefaultPartitions,
  resolveDefaultPartitionCode,
  sanitizePartitionCode,
} from '../lib/partitions'
import type { AttachmentQuotaService } from '../lib/quota-service'
import {
  canRenderInlineAttachment,
  detectAttachmentMimeType,
  hasDangerousExecutableUploadName,
  isActiveContentAttachment,
  sanitizeAttachmentDisplayName,
  sanitizeUploadedFileName,
} from '../lib/security'
import { lockAttachmentStorageForRemoval } from '../lib/storageReferences'
import { extractAttachmentContent } from '../lib/textExtraction'
import { clearAttachmentThumbnailCache } from '../lib/thumbnailCache'
import { ATTACHMENT_TRANSFER_MAX_IDS } from '../lib/transferLimits'
import { resolveAttachmentMaxBytes, willExceedAttachmentTenantQuota } from '../lib/upload-limits'
import { assertUploadOwnerAccess } from '../lib/upload-owner-access'
import { withUploadProvenance } from '../lib/uploadProvenance'

const logger = createLogger('attachments')

const LIBRARY_ENTITY_ID = 'attachments:library'

export const CREATE_ATTACHMENT_COMMAND_ID = 'attachments.attachment.create'
export const UPDATE_ATTACHMENT_COMMAND_ID = 'attachments.attachment.update'
export const DELETE_ATTACHMENT_COMMAND_ID = 'attachments.attachment.delete'
export const TRANSFER_ATTACHMENTS_COMMAND_ID = 'attachments.attachment.transfer'

type TranslateFn = (key: string, fallback?: string) => string

async function resolveTranslator(): Promise<TranslateFn> {
  const translations = await resolveTranslations()
  return (key: string, fallback?: string) => {
    if (typeof translations.translate === 'function') {
      return translations.translate(key, fallback)
    }
    if (typeof translations.t === 'function') {
      return translations.t(key, fallback)
    }
    return fallback ?? key
  }
}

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

type AttachmentsUsageDb = {
  attachments: {
    tenant_id: string | null
    file_size: number
  }
}

async function readTenantAttachmentUsageBytes(em: EntityManager, tenantId: string): Promise<number> {
  try {
    const db = em.getKysely<AttachmentsUsageDb>()
    const row = await db
      .selectFrom('attachments')
      .select(sql<string | number | null>`sum(file_size)`.as('total_size'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()
    const total = row?.total_size
    if (typeof total === 'number') return Number.isFinite(total) ? total : 0
    if (typeof total === 'string') {
      const parsed = Number(total)
      return Number.isFinite(parsed) ? parsed : 0
    }
    return 0
  } catch (error) {
    throw new Error('Attachment quota accounting is unavailable.', { cause: error })
  }
}

function areJsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export type CreateAttachmentCommandInput = {
  tenantId: string
  organizationId: string
  entityId: string
  recordId: string
  fieldKey?: string
  fileName: string
  fileSize: number
  declaredMimeType?: string | null
  buffer: Buffer
  partitionOverride?: string | null
  tags: string[]
  assignmentsFromForm: AttachmentAssignment[]
  customFieldValues: Record<string, unknown>
}

export type CreateAttachmentCommandResult = {
  attachmentId: string
  entityId: string
  recordId: string
  tenantId: string
  organizationId: string
  mimeType: string
  partitionCode: string
  item: {
    id: string
    url: string
    fileName: string
    fileSize: number
    partitionCode: string
    thumbnailUrl?: string
    content: string | null
    tags: string[]
    assignments: AttachmentAssignment[]
    customFields?: Record<string, unknown>
  }
}

export const createAttachmentCommand: CommandHandler<
  CreateAttachmentCommandInput,
  CreateAttachmentCommandResult
> = {
  id: CREATE_ATTACHMENT_COMMAND_ID,
  isUndoable: false,
  async execute(input, ctx) {
    const t = await resolveTranslator()
    const auth = ctx.auth
    if (!auth) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }
    const {
      tenantId,
      organizationId: orgId,
      entityId,
      recordId,
      fieldKey,
      fileName,
      fileSize,
      declaredMimeType,
      buffer: buf,
      partitionOverride,
      tags,
      assignmentsFromForm,
      customFieldValues,
    } = input
    const container = ctx.container
    const em = container.resolve('em') as EntityManager
    const dataEngine = container.resolve('dataEngine') as DataEngine | null
    let attachmentQuotaService: AttachmentQuotaService | null = null
    let attachmentQuotaRecoveryScheduler: ((
      payload: { reservationId: string; tenantId: string; organizationId: string },
      delayMs: number,
    ) => Promise<void>) | null = null
    try {
      attachmentQuotaService = container.resolve('attachmentQuotaService') as AttachmentQuotaService
      attachmentQuotaRecoveryScheduler = container.resolve('attachmentQuotaRecoveryScheduler') as (
        payload: { reservationId: string; tenantId: string; organizationId: string },
        delayMs: number,
      ) => Promise<void>
    } catch {
      // Legacy fallback below when the quota service is not registered in this container.
    }
    const storageDriverFactory =
      (container.resolve('storageDriverFactory') as StorageDriverFactory | null) ?? new StorageDriverFactory(em)
    const scopedAuth = { ...auth, orgId }
    const primaryOwner = { type: entityId.trim(), id: recordId.trim() }
    const assignments = entityId === LIBRARY_ENTITY_ID ? assignmentsFromForm : upsertAssignment(assignmentsFromForm, primaryOwner)
    const metadata = withUploadProvenance(mergeAttachmentMetadata(null, { assignments, tags }), scopedAuth)

    await assertUploadOwnerAccess({
      auth,
      container,
      em,
      scope: { tenantId, organizationId: orgId },
      owners: [primaryOwner, ...assignmentsFromForm],
    })
    if (getAttachmentStoragePolicy() === 'legacy') await ensureDefaultPartitions(em)

    // Optional per-field validations
    let partitionFromField: string | null = null
    let fieldMaxAttachmentSizeMb: number | null = null
    if (fieldKey) {
      try {
        const { CustomFieldDef } = await import('@open-mercato/core/modules/entities/data/entities')
        const def = await em.findOne(CustomFieldDef, {
          entityId,
          key: fieldKey,
          ...createVisibleDefinitionScopeClause({ tenantId, organizationId: orgId }),
          isActive: true,
          deletedAt: null,
        }, {
          orderBy: {
            tenantId: QueryOrder.DESC_NULLS_LAST,
            organizationId: QueryOrder.DESC_NULLS_LAST,
            updatedAt: QueryOrder.DESC,
          },
        })
        const cfg: Record<string, unknown> = def?.configJson ?? {}
        const ext = (fileName || '').split('.').pop()?.toLowerCase() || ''
        if (Array.isArray(cfg.acceptExtensions) && cfg.acceptExtensions.length) {
          const allowed = new Set(cfg.acceptExtensions.map((extension: unknown) => String(extension).toLowerCase().replace(/^\./, '')))
          if (!allowed.has(ext)) {
            throw new CrudHttpError(400, { error: 'File type not allowed' })
          }
        }
        if (typeof cfg.maxAttachmentSizeMb === 'number' && cfg.maxAttachmentSizeMb > 0) {
          fieldMaxAttachmentSizeMb = cfg.maxAttachmentSizeMb
        }
        if (typeof cfg.partitionCode === 'string' && cfg.partitionCode.trim().length > 0) {
          partitionFromField = sanitizePartitionCode(cfg.partitionCode)
        }
      } catch (error) {
        if (isCrudHttpError(error)) throw error
        logger.warn('Failed to load attachment custom field definition; skipping field constraints', {
          err: error,
          entityId,
          fieldKey,
        })
      }
    }
    if (
      (partitionOverride && RESERVED_SYSTEM_PARTITION_CODES.has(partitionOverride))
      || (partitionFromField && RESERVED_SYSTEM_PARTITION_CODES.has(partitionFromField))
    ) {
      throw new CrudHttpError(400, {
        error: t('attachments.errors.systemPartitionUpload', 'This storage partition is reserved for system use and cannot receive uploads.'),
      })
    }
    const effectiveMaxBytes = resolveAttachmentMaxBytes(fieldMaxAttachmentSizeMb)
    if (fileSize > effectiveMaxBytes) {
      throw new CrudHttpError(413, {
        error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.'),
      })
    }
    if (!attachmentQuotaService) {
      try {
        const tenantUsageBytes = await readTenantAttachmentUsageBytes(em, tenantId)
        if (willExceedAttachmentTenantQuota(tenantUsageBytes, fileSize)) {
          throw new CrudHttpError(413, {
            error: t('attachments.errors.quotaExceeded', 'Attachment storage quota exceeded for this tenant.'),
          })
        }
      } catch (error) {
        if (isCrudHttpError(error)) throw error
        logger.error('Attachment quota accounting failed', { err: error })
        getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.quota_accounting_failed' })
        throw new CrudHttpError(500, {
          error: t('attachments.errors.quotaUnavailable', 'Storage quota accounting is unavailable.'),
        })
      }
    }
    if (hasDangerousExecutableUploadName(fileName, buf)) {
      throw new CrudHttpError(400, {
        error: t('attachments.errors.dangerousExecutable', 'Executable file types are not allowed as attachments.'),
      })
    }
    const safeName = sanitizeUploadedFileName(fileName)
    const displayName = sanitizeAttachmentDisplayName(fileName)
    const fileMimeType = detectAttachmentMimeType(buf, safeName, declaredMimeType ?? '')
    if (isActiveContentAttachment(buf, safeName, fileMimeType)) {
      throw new CrudHttpError(400, {
        error: t('attachments.errors.activeContentBlocked', 'Active content uploads are not allowed.'),
      })
    }
    const defaultPartitionCode = resolveDefaultPartitionCode(entityId)
    const resolvedPartitionCode = partitionOverride ?? partitionFromField ?? defaultPartitionCode
    const partitionCodeCandidates = Array.from(
      new Set(
        [partitionOverride, partitionFromField, resolvedPartitionCode].filter(
          (code): code is string => typeof code === 'string' && code.length > 0,
        ),
      ),
    )
    let partition: AttachmentPartition | null = null
    for (const code of partitionCodeCandidates) {
      const record = await resolveAttachmentPartition(em, code, { tenantId, organizationId: orgId })
      assertAttachmentStoragePartitionExists(Boolean(record))
      if (record) {
        partition = record
        break
      }
    }
    if (!partition) {
      partition = await resolveAttachmentPartition(em, defaultPartitionCode, { tenantId, organizationId: orgId })
    }
    if (!partition || !canUseAttachmentPartition(partition, { tenantId, organizationId: orgId })) {
      assertAttachmentStoragePartitionExists(false)
      throw new CrudHttpError(400, { error: 'Storage partition is not configured.' })
    }
    if (RESERVED_SYSTEM_PARTITION_CODES.has(partition.code)) {
      throw new CrudHttpError(400, {
        error: t('attachments.errors.systemPartitionUpload', 'This storage partition is reserved for system use and cannot receive uploads.'),
      })
    }
    const requestedPublicOverride =
      typeof partitionOverride === 'string' &&
      partitionOverride.length > 0 &&
      partition.code === partitionOverride &&
      partition.isPublic === true &&
      partition.code !== defaultPartitionCode &&
      partition.code !== partitionFromField
    if (requestedPublicOverride) {
      throw new CrudHttpError(403, {
        error: t('attachments.errors.publicPartitionBlocked', 'Public storage partitions cannot be selected explicitly for this upload.'),
      })
    }
    const attachmentId = randomUUID()
    assertAttachmentScopeInvariant({ tenantId, organizationId: orgId })
    // Creating an attachment adds owner links. Apply the same manage policy as reassignment
    // to the proposed row and every destination before reserving quota or storing bytes.
    const ownerAccess = await evaluateAttachmentAccess({
      auth: scopedAuth,
      context: createAttachmentAccessContext(container),
      em,
      partition,
      attachment: {
        id: attachmentId,
        entityId,
        recordId,
        partitionCode: partition.code,
        tenantId,
        organizationId: orgId,
        fileName: displayName,
        mimeType: fileMimeType,
        storageMetadata: metadata,
      },
      action: 'create',
      requireAuthForPublic: true,
      requireParentEntityAccess: true,
      requireAllParentEntities: true,
    })
    if (!ownerAccess.ok) {
      throw new CrudHttpError(ownerAccess.status, await attachmentAccessErrorBody(ownerAccess.status))
    }

    await ensureAttachmentPartitionProtection(em, partition)
    const uploadDriver = await storageDriverFactory.resolveForPartition(partition.code, { tenantId, organizationId: orgId })
    const preparedStoragePath = attachmentQuotaService
      ? uploadDriver.prepareStoragePath?.({
          partitionCode: partition.code,
          orgId,
          tenantId,
          fileName: safeName,
        })
      : undefined
    if (attachmentQuotaService && !preparedStoragePath) {
      throw new CrudHttpError(500, {
        error: t('attachments.errors.quotaRecoveryUnsupported', 'Storage driver cannot participate in quota recovery.'),
      })
    }
    let quotaReservation: { id: string; leaseToken: string; expiresAt: Date } | null = null
    if (attachmentQuotaService) {
      try {
        quotaReservation = await attachmentQuotaService.reserve({
          tenantId,
          organizationId: orgId,
          bytes: buf.length,
          source: 'attachment',
          storageDriver: uploadDriver.key,
          storagePath: preparedStoragePath!,
          partitionCode: partition.code,
        })
        if (!attachmentQuotaRecoveryScheduler) throw new Error('Attachment quota recovery is unavailable.')
        await attachmentQuotaRecoveryScheduler({
          reservationId: quotaReservation.id,
          tenantId,
          organizationId: orgId,
        }, Math.max(1_000, quotaReservation.expiresAt.getTime() - Date.now()))
        if (typeof attachmentQuotaService.beginStorage === 'function') {
          await attachmentQuotaService.beginStorage(quotaReservation.id, quotaReservation.leaseToken)
        }
      } catch (error) {
        if (quotaReservation) {
          const reservationId = quotaReservation.id
          await attachmentQuotaService.release(reservationId, quotaReservation.leaseToken).catch((releaseError) => {
            logger.warn('Failed to release attachment quota reservation after reserve failure', {
              err: releaseError,
              reservationId,
            })
          })
          quotaReservation = null
        }
        const code = (error as { code?: unknown })?.code
        if (code === 'quota_exceeded') {
          throw new CrudHttpError(413, {
            error: t('attachments.errors.quotaExceeded', 'Attachment storage quota exceeded for this tenant.'),
          })
        }
        if (code === 'quota_target_exists') {
          throw new CrudHttpError(409, {
            error: t('attachments.errors.storagePathExists', 'The target storage path already exists.'),
          })
        }
        logger.error('Attachment quota reservation failed', { err: error })
        getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.quota_reservation_failed' })
        throw new CrudHttpError(500, {
          error: t('attachments.errors.quotaUnavailable', 'Storage quota accounting is unavailable.'),
        })
      }
    }
    let storedPath: string
    try {
      const stored = await uploadDriver.store({
        partitionCode: partition.code,
        orgId,
        tenantId,
        fileName: safeName,
        buffer: buf,
        storagePath: preparedStoragePath,
      })
      storedPath = stored.storagePath
      if (quotaReservation) {
        await attachmentQuotaService!.markStored(quotaReservation.id, quotaReservation.leaseToken)
      }
    } catch (error) {
      if (isStorageObjectAlreadyExistsError(error)) {
        if (quotaReservation) {
          const reservationId = quotaReservation.id
          await attachmentQuotaService!.release(reservationId, quotaReservation.leaseToken).catch((releaseError) => {
            logger.warn('Failed to release attachment quota reservation after storage conflict', {
              err: releaseError,
              reservationId,
            })
          })
        }
        throw new CrudHttpError(409, {
          error: t('attachments.errors.storagePathExists', 'The target storage path already exists.'),
        })
      }
      logger.error('Failed to persist file', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.storage_write_failed' })
      if (preparedStoragePath) {
        try {
          const driverWithPending = uploadDriver as {
            deletePendingUpload?: (partitionCode: string, storagePath: string) => Promise<void>
          }
          if (typeof driverWithPending.deletePendingUpload === 'function') {
            await driverWithPending.deletePendingUpload(partition.code, preparedStoragePath)
          } else if (typeof uploadDriver.deleteStrict === 'function') {
            await uploadDriver.deleteStrict(partition.code, preparedStoragePath)
          } else {
            await uploadDriver.delete(partition.code, preparedStoragePath)
          }
          if (quotaReservation) {
            await attachmentQuotaService!.release(quotaReservation.id, quotaReservation.leaseToken)
          }
        } catch (cleanupError) {
          logger.error('Failed to compensate attachment storage', { err: cleanupError })
          getTelemetryRuntime()?.reportError(cleanupError, { module: 'attachments', code: 'attachments.storage_compensation_failed' })
        }
      }
      throw new CrudHttpError(500, { error: 'Failed to persist attachment.' })
    }

    const requiresOcr =
      typeof partition.requiresOcr === 'boolean'
        ? partition.requiresOcr
        : resolveDefaultAttachmentOcrEnabled()
    let extractedContent: string | null = null
    const wantsLlmOcr = requiresOcr && shouldUseLlmOcr(fileMimeType, safeName)
    const useLlmOcr = wantsLlmOcr ? await isAttachmentOcrAvailable() : false

    if (requiresOcr && !useLlmOcr) {
      const { filePath: localPath, cleanup } = await uploadDriver.toLocalPath(partition.code, storedPath)
      try {
        extractedContent = await extractAttachmentContent({
          filePath: localPath,
          mimeType: fileMimeType,
        })
      } catch (error) {
        logger.error('Failed to extract attachment content', { err: error })
        getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.content_extraction_failed' })
      } finally {
        await cleanup().catch((cleanupError) => {
          logger.warn('Failed to clean up temporary extracted attachment path', { err: cleanupError })
        })
      }
    }

    const att = em.create(Attachment, {
      id: attachmentId,
      entityId,
      recordId,
      organizationId: orgId,
      tenantId,
      fileName: displayName,
      mimeType: fileMimeType,
      fileSize: buf.length,
      partitionCode: partition.code,
      storageDriver: uploadDriver.key || partition.storageDriver || 'local',
      storagePath: storedPath,
      url: buildAttachmentFileUrl(attachmentId),
      content: extractedContent,
      storageMetadata: metadata,
    })
    // Persist the attachment row and its custom-field values atomically so a
    // custom-field failure cannot leave behind a committed orphan attachment.
    try {
      await em.transactional(async (tx) => {
        await assertAttachmentOwnerAccess({
          em: tx,
          context: createAttachmentAccessContext(container),
          auth: scopedAuth,
          attachment: att,
          action: 'create',
          commitBoundary: true,
          requireAllParentEntities: true,
        })
        await tx.persist(att).flush()
        if (dataEngine) {
          await setCustomFieldsIfAny({
            dataEngine,
            entityId: E.attachments.attachment,
            recordId: attachmentId,
            tenantId,
            organizationId: orgId,
            values: customFieldValues,
          })
        }
        if (quotaReservation) {
          await attachmentQuotaService!.completeAttachment(quotaReservation.id, quotaReservation.leaseToken, tx)
        }
      })
    } catch (error) {
      try {
        await (uploadDriver.deleteStrict?.(partition.code, storedPath)
          ?? uploadDriver.delete(partition.code, storedPath))
        if (quotaReservation) {
          await attachmentQuotaService!.release(quotaReservation.id, quotaReservation.leaseToken)
        }
      } catch (cleanupError) {
        logger.error('Failed to compensate attachment persistence', { err: cleanupError })
        getTelemetryRuntime()?.reportError(cleanupError, { module: 'attachments', code: 'attachments.persistence_compensation_failed' })
      }
      if (isCrudHttpError(error)) throw error
      logger.error('Failed to persist attachment with custom attributes', { err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.persistence_failed' })
      throw new CrudHttpError(500, { error: 'Failed to save attachment attributes.' })
    }

    if (useLlmOcr) {
      try {
        await requestOcrProcessing(em, att, uploadDriver, storedPath)
      } catch (error) {
        logger.error('Failed to queue OCR processing', { err: error })
        getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.ocr_queue_failed' })
      }
    } else if (wantsLlmOcr) {
      logger.warn('OCR requested but no document OCR provider is available; falling back to native text extraction when supported')
    }

    if (dataEngine) {
      await emitCrudSideEffects({
        dataEngine,
        action: 'created',
        entity: att,
        identifiers: {
          id: att.id,
          organizationId: att.organizationId ?? null,
          tenantId: att.tenantId ?? null,
        },
        events: attachmentCrudEvents,
        indexer: attachmentCrudIndexer,
      })
    }

    return {
      attachmentId,
      entityId,
      recordId,
      tenantId,
      organizationId: orgId,
      mimeType: fileMimeType,
      partitionCode: partition.code,
      item: {
        id: attachmentId,
        url: att.url,
        fileName: displayName,
        fileSize: buf.length,
        partitionCode: partition.code,
        thumbnailUrl: canRenderInlineAttachment(fileMimeType)
          ? buildAttachmentImageUrl(attachmentId, {
              width: 320,
              height: 320,
              slug: slugifyAttachmentFileName(safeName),
            })
          : undefined,
        content: extractedContent ?? null,
        tags: metadata.tags ?? [],
        assignments: metadata.assignments ?? [],
        customFields: Object.keys(customFieldValues).length ? customFieldValues : undefined,
      },
    }
  },
  async buildLog({ result }) {
    const translate = await resolveTranslator()
    return {
      actionLabel: translate('attachments.audit.attachment.create', 'Upload attachment'),
      resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
      resourceId: result.attachmentId,
      parentResourceKind: result.entityId,
      parentResourceId: result.recordId,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      replayable: false,
      context: {
        fileName: result.item.fileName,
        fileSize: result.item.fileSize,
        mimeType: result.mimeType,
        partitionCode: result.partitionCode,
        entityId: result.entityId,
        recordId: result.recordId,
        tags: result.item.tags,
      },
    }
  },
}

const updateAttachmentPayloadSchema = z.object({
  tags: z.array(z.string()).optional(),
  assignments: z
    .array(
      z.object({
        type: z.string().min(1),
        id: z.string().min(1),
        href: z.string().nullable().optional(),
        label: z.string().nullable().optional(),
      }),
    )
    .optional(),
})

export type UpdateAttachmentCommandInput = {
  attachmentId: string
  tenantId: string
  organizationId: string
  tags?: string[]
  assignments?: AttachmentAssignment[]
  customFields: Record<string, unknown>
}

export type UpdateAttachmentCommandResult = {
  attachmentId: string
  entityId: string
  recordId: string
  tenantId: string
  organizationId: string
  fileName: string
  partitionCode: string
  tags: string[]
  assignments: AttachmentAssignment[]
  customFields: Record<string, unknown>
  changes: Record<string, { from: unknown; to: unknown }> | null
}

export const updateAttachmentCommand: CommandHandler<
  UpdateAttachmentCommandInput,
  UpdateAttachmentCommandResult
> = {
  id: UPDATE_ATTACHMENT_COMMAND_ID,
  isUndoable: false,
  async execute(input, ctx) {
    const auth = ctx.auth
    const req = ctx.request
    if (!auth || !req) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }
    const { attachmentId, tenantId, organizationId, tags, assignments, customFields } = input
    const container = ctx.container
    const scopedAuth = { ...auth, orgId: organizationId }
    const em = container.resolve('em') as EntityManager
    const dataEngine = container.resolve('dataEngine') as DataEngine | null
    const patchFilter: Record<string, unknown> = {
      id: attachmentId,
      tenantId,
      organizationId,
    }
    const accessContext = createAttachmentAccessContext(container)
    const basePayload = {
      ...(tags !== undefined ? { tags } : {}),
      ...(assignments !== undefined ? { assignments } : {}),
    }
    const outcome = await em.transactional(async (tx) => {
      const record = await findOneWithDecryption(tx, Attachment, patchFilter, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
        refresh: true,
      }, { tenantId, organizationId })
      if (!record) return throwAttachmentAccessError(404)
      const beforeMetadata = readAttachmentMetadata(record.storageMetadata)
      const guard = await prepareAttachmentMutation({
        container,
        req,
        auth,
        organizationId,
        recordId: record.id,
        operation: 'update',
        payload: { ...basePayload, customFields },
      })
      const effective = splitCustomFieldPayload(guard.modifiedPayload ?? { ...basePayload, customFields })
      const effectiveParsed = updateAttachmentPayloadSchema.safeParse(effective.base)
      if (!effectiveParsed.success) return throwAttachmentAccessError(403)
      const patch: Record<string, unknown> = {}
      if (effectiveParsed.data.tags) patch.tags = normalizeAttachmentTags(effectiveParsed.data.tags)
      if (effectiveParsed.data.assignments) patch.assignments = normalizeAttachmentAssignments(effectiveParsed.data.assignments)
      const nextMetadata = mergeAttachmentMetadata(record.storageMetadata, patch)
      await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth: scopedAuth, attachment: record, action: 'reassign', persistProtection: true })
      await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth: scopedAuth, attachment: { ...record, storageMetadata: nextMetadata }, action: 'reassign' })
      await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth: scopedAuth, attachment: { ...record, storageMetadata: nextMetadata }, action: 'metadata' })
      record.storageMetadata = nextMetadata
      await tx.flush()
      if (dataEngine && Object.keys(effective.custom).length) {
        await setCustomFieldsIfAny({
          dataEngine,
          entityId: E.attachments.attachment,
          recordId: record.id,
          tenantId: record.tenantId ?? tenantId,
          organizationId: record.organizationId ?? organizationId,
          values: effective.custom,
        })
      }
      const afterMetadata = readAttachmentMetadata(record.storageMetadata)
      const changes: Record<string, { from: unknown; to: unknown }> = {}
      if (!areJsonEqual(beforeMetadata.tags ?? [], afterMetadata.tags ?? [])) {
        changes.tags = { from: beforeMetadata.tags ?? [], to: afterMetadata.tags ?? [] }
      }
      if (!areJsonEqual(beforeMetadata.assignments ?? [], afterMetadata.assignments ?? [])) {
        changes.assignments = { from: beforeMetadata.assignments ?? [], to: afterMetadata.assignments ?? [] }
      }
      if (Object.keys(effective.custom).length > 0) {
        changes.customFields = { from: null, to: Object.keys(effective.custom) }
      }
      return {
        record,
        afterMetadata,
        custom: effective.custom,
        guard,
        changes: Object.keys(changes).length > 0 ? changes : null,
      }
    })
    const { record } = outcome
    await outcome.guard.runAfterSuccess()

    if (dataEngine) {
      await emitCrudSideEffects({
        dataEngine,
        action: 'updated',
        entity: record,
        identifiers: {
          id: record.id,
          organizationId: record.organizationId ?? organizationId,
          tenantId: record.tenantId ?? tenantId ?? null,
        },
        events: attachmentCrudEvents,
        indexer: attachmentCrudIndexer,
      })
    }

    return {
      attachmentId: record.id,
      entityId: record.entityId,
      recordId: record.recordId,
      tenantId: record.tenantId ?? tenantId,
      organizationId: record.organizationId ?? organizationId,
      fileName: record.fileName,
      partitionCode: record.partitionCode,
      tags: outcome.afterMetadata.tags ?? [],
      assignments: outcome.afterMetadata.assignments ?? [],
      customFields: outcome.custom,
      changes: outcome.changes,
    }
  },
  async buildLog({ result }) {
    const translate = await resolveTranslator()
    return {
      actionLabel: translate('attachments.audit.attachment.update', 'Update attachment'),
      resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
      resourceId: result.attachmentId,
      parentResourceKind: result.entityId,
      parentResourceId: result.recordId,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      replayable: false,
      changes: result.changes ?? undefined,
      context: {
        fileName: result.fileName,
        partitionCode: result.partitionCode,
        entityId: result.entityId,
        recordId: result.recordId,
        tags: result.tags,
      },
    }
  },
}

export type DeleteAttachmentCommandInput = {
  attachmentId: string
  tenantId: string
  organizationId: string | null
  strictStoragePreflight?: boolean
  clearThumbnailCache?: boolean
  guardOrganizationId?: string
}

export type DeleteAttachmentCommandResult = {
  attachmentId: string
  entityId: string
  recordId: string
  tenantId: string | null
  organizationId: string | null
  fileName: string
  mimeType: string
  fileSize: number
  partitionCode: string
}

export const deleteAttachmentCommand: CommandHandler<
  DeleteAttachmentCommandInput,
  DeleteAttachmentCommandResult
> = {
  id: DELETE_ATTACHMENT_COMMAND_ID,
  isUndoable: false,
  async execute(input, ctx) {
    const auth = ctx.auth
    const req = ctx.request
    if (!auth || !req) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }
    const {
      attachmentId,
      tenantId,
      organizationId,
      strictStoragePreflight = false,
      clearThumbnailCache = false,
      guardOrganizationId,
    } = input
    const container = ctx.container
    const em = container.resolve('em') as EntityManager
    const dataEngine = container.resolve('dataEngine') as DataEngine | null
    const storageDriverFactory =
      (container.resolve('storageDriverFactory') as StorageDriverFactory | null) ?? new StorageDriverFactory(em)
    const scopedAuth = { ...auth, orgId: organizationId }
    const deleteFilter: Record<string, unknown> = {
      id: attachmentId,
      tenantId,
    }
    if (organizationId) {
      deleteFilter.organizationId = organizationId
    }

    if (strictStoragePreflight && getAttachmentStoragePolicy() === 'strict') {
      const preflightRecord = await findOneWithDecryption(em, Attachment, deleteFilter, undefined, {
        tenantId,
        organizationId,
      })
      if (!preflightRecord) return throwAttachmentAccessError(404)
      await assertAttachmentOwnerAccess({
        em,
        context: createAttachmentAccessContext(container),
        auth: scopedAuth,
        attachment: preflightRecord,
        action: 'delete',
      })
      const preflightScope = {
        tenantId: preflightRecord.tenantId ?? tenantId,
        organizationId: preflightRecord.organizationId ?? organizationId ?? '',
      }
      if (typeof storageDriverFactory.resolveForAttachmentRecord === 'function') {
        await storageDriverFactory.resolveForAttachmentRecord(
          { partitionCode: preflightRecord.partitionCode, storageDriver: preflightRecord.storageDriver },
          preflightScope,
        )
      } else {
        await storageDriverFactory.resolveForPartition(preflightRecord.partitionCode, preflightScope)
      }
    }

    const outcome = await em.transactional(async (tx) => {
      const candidate = await findOneWithDecryption(tx, Attachment, deleteFilter, undefined, {
        tenantId,
        organizationId,
      })
      if (!candidate) return throwAttachmentAccessError(404)
      const removal = await lockAttachmentStorageForRemoval(tx, candidate)
      if (!removal.removed) return throwAttachmentAccessError(404)
      const record = await findOneWithDecryption(tx, Attachment, deleteFilter, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
        refresh: true,
      }, { tenantId, organizationId })
      if (!record) return throwAttachmentAccessError(404)
      const guard = guardOrganizationId !== undefined
        ? await prepareAttachmentMutation({
            container,
            req,
            auth,
            organizationId: guardOrganizationId,
            recordId: record.id,
            operation: 'delete',
          })
        : await prepareAttachmentMutation({
            container,
            req,
            auth: scopedAuth,
            recordId: record.id,
            operation: 'delete',
          })
      await assertAttachmentOwnerAccess({
        em: tx,
        context: createAttachmentAccessContext(container),
        auth: scopedAuth,
        attachment: record,
        action: 'delete',
      })
      const storageScope = {
        tenantId: record.tenantId ?? tenantId,
        organizationId: record.organizationId ?? organizationId ?? '',
      }
      const driver = record.storagePath
        ? (typeof storageDriverFactory.resolveForAttachmentRecord === 'function'
            ? await storageDriverFactory.resolveForAttachmentRecord(
                { partitionCode: record.partitionCode, storageDriver: record.storageDriver },
                storageScope,
              )
            : await storageDriverFactory.resolveForPartition(record.partitionCode, storageScope))
        : null
      const purgeScope = { tenantId: record.tenantId ?? null, organizationId: record.organizationId ?? null }
      const purge = await purgeDocumentStructure(tx, { attachmentId: record.id, ...purgeScope }, { flush: false })
      tx.remove(record)
      await tx.flush()
      return {
        record,
        driver,
        guard,
        releaseStorage: removal.releaseStorage,
        purgeScope,
        indexedSectionIds: purge.indexedSectionIds,
      }
    })

    const { record } = outcome
    if (outcome.indexedSectionIds.length > 0) {
      await enqueuePurgedSectionSearchDelete(outcome.purgeScope, outcome.indexedSectionIds)
    }
    if (clearThumbnailCache) {
      await clearAttachmentThumbnailCache(record.partitionCode, record.id).catch((error) => {
        logger.error('Failed to cleanup cached thumbnails', { err: error })
        getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.thumbnail_cleanup_failed' })
      })
    }
    if (outcome.driver && outcome.releaseStorage) {
      await outcome.driver.delete(record.partitionCode, record.storagePath)
    }
    await outcome.guard.runAfterSuccess()

    if (dataEngine) {
      await emitCrudSideEffects({
        dataEngine,
        action: 'deleted',
        entity: record,
        identifiers: {
          id: record.id,
          organizationId: record.organizationId ?? organizationId ?? null,
          tenantId: record.tenantId ?? tenantId ?? null,
        },
        events: attachmentCrudEvents,
        indexer: attachmentCrudIndexer,
      })
    }

    return {
      attachmentId: record.id,
      entityId: record.entityId,
      recordId: record.recordId,
      tenantId: record.tenantId ?? tenantId ?? null,
      organizationId: record.organizationId ?? organizationId ?? null,
      fileName: record.fileName,
      mimeType: record.mimeType,
      fileSize: record.fileSize,
      partitionCode: record.partitionCode,
    }
  },
  async buildLog({ result }) {
    const translate = await resolveTranslator()
    return {
      actionLabel: translate('attachments.audit.attachment.delete', 'Delete attachment'),
      resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
      resourceId: result.attachmentId,
      parentResourceKind: result.entityId,
      parentResourceId: result.recordId,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      replayable: false,
      context: {
        fileName: result.fileName,
        mimeType: result.mimeType,
        fileSize: result.fileSize,
        partitionCode: result.partitionCode,
        entityId: result.entityId,
        recordId: result.recordId,
      },
    }
  },
}

const transferPayloadSchema = z.object({
  entityId: z.string().min(1),
  attachmentIds: z.array(z.string().uuid()).min(1).max(ATTACHMENT_TRANSFER_MAX_IDS),
  fromRecordId: z.string().min(1).optional(),
  toRecordId: z.string().min(1),
})

export type TransferAttachmentsCommandInput = {
  tenantId: string
  organizationId: string
  entityId: string
  attachmentIds: string[]
  fromRecordId?: string
  toRecordId: string
}

export type TransferAttachmentsCommandResult = {
  updated: number
  entityId: string
  fromRecordIds: string[]
  toRecordId: string
  attachmentIds: string[]
  tenantId: string
  organizationId: string
}

export const transferAttachmentsCommand: CommandHandler<
  TransferAttachmentsCommandInput,
  TransferAttachmentsCommandResult
> = {
  id: TRANSFER_ATTACHMENTS_COMMAND_ID,
  isUndoable: false,
  async execute(input, ctx) {
    const auth = ctx.auth
    const req = ctx.request
    if (!auth || !req) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }
    const { tenantId, organizationId } = input
    const container = ctx.container
    const scopedAuth = { ...auth, orgId: organizationId }
    const em = container.resolve<EntityManager>('em')
    const initialPayload = {
      entityId: input.entityId,
      attachmentIds: input.attachmentIds,
      ...(input.fromRecordId !== undefined ? { fromRecordId: input.fromRecordId } : {}),
      toRecordId: input.toRecordId,
    }
    const guard = await prepareAttachmentMutation({
      container,
      req,
      auth,
      organizationId,
      operation: 'update',
      payload: initialPayload,
    })
    const effective = transferPayloadSchema.safeParse(guard.modifiedPayload ?? initialPayload)
    if (!effective.success) return throwAttachmentAccessError(403)
    const { attachmentIds, entityId, fromRecordId } = effective.data
    const sortedUniqueIds = [...new Set(attachmentIds)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    const filters: Record<string, unknown> = {
      id: { $in: sortedUniqueIds },
      entityId,
      tenantId,
      organizationId,
      ...(fromRecordId ? { recordId: fromRecordId } : {}),
    }
    const accessContext = createAttachmentAccessContext(container)
    const outcome = await em.transactional(async (tx) => {
      const records = await findWithDecryption(tx, Attachment, filters, {
        orderBy: { id: 'asc' },
        lockMode: LockMode.PESSIMISTIC_WRITE,
        refresh: true,
      }, { tenantId, organizationId })
      if (records.length !== sortedUniqueIds.length) return throwAttachmentAccessError(404)
      const changes = []
      const previousRecordIds = new Set<string>()
      let finalDestinationId = effective.data.toRecordId
      for (const record of records) {
        const recordPayload = { ...effective.data, attachmentIds: [record.id] }
        const recordGuard = await prepareAttachmentMutation({
          container,
          req,
          auth,
          organizationId,
          recordId: record.id,
          operation: 'update',
          payload: recordPayload,
        })
        const recordEffective = transferPayloadSchema.safeParse(recordGuard.modifiedPayload ?? recordPayload)
        if (!recordEffective.success
          || recordEffective.data.attachmentIds.length !== 1
          || recordEffective.data.attachmentIds[0] !== record.id
          || recordEffective.data.entityId !== record.entityId
          || (recordEffective.data.fromRecordId && recordEffective.data.fromRecordId !== record.recordId)) {
          return throwAttachmentAccessError(403)
        }
        const destinationId = recordEffective.data.toRecordId
        finalDestinationId = destinationId
        previousRecordIds.add(record.recordId)
        const metadata = readAttachmentMetadata(record.storageMetadata)
        const assignments = metadata.assignments?.map((assignment) => (
          assignment.type === entityId && assignment.id === (fromRecordId ?? record.recordId)
            ? { ...assignment, id: destinationId }
            : assignment
        )) ?? []
        const storageMetadata = mergeAttachmentMetadata(record.storageMetadata, { assignments })
        await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth: scopedAuth, attachment: record, action: 'reassign', persistProtection: true })
        await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth: scopedAuth, attachment: { ...record, recordId: destinationId, storageMetadata }, action: 'reassign' })
        changes.push({ record, storageMetadata, destinationId, guard: recordGuard })
      }
      for (const { record, storageMetadata, destinationId } of changes) {
        record.recordId = destinationId
        record.storageMetadata = storageMetadata
      }
      await tx.flush()
      return {
        updated: records.length,
        guards: changes.map((change) => change.guard),
        fromRecordIds: Array.from(previousRecordIds),
        toRecordId: finalDestinationId,
        attachmentIds: records.map((record) => record.id),
      }
    })
    await guard.runAfterSuccess()
    for (const recordGuard of outcome.guards) await recordGuard.runAfterSuccess()

    return {
      updated: outcome.updated,
      entityId,
      fromRecordIds: outcome.fromRecordIds,
      toRecordId: outcome.toRecordId,
      attachmentIds: outcome.attachmentIds,
      tenantId,
      organizationId,
    }
  },
  async buildLog({ result }) {
    const translate = await resolveTranslator()
    return {
      actionLabel: translate('attachments.audit.attachment.transfer', 'Reassign attachments'),
      resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
      resourceId: result.attachmentIds.length === 1 ? result.attachmentIds[0] : result.toRecordId,
      parentResourceKind: result.entityId,
      parentResourceId: result.toRecordId,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      replayable: false,
      changes: {
        recordId: {
          from: result.fromRecordIds.length === 1 ? result.fromRecordIds[0] : result.fromRecordIds,
          to: result.toRecordId,
        },
      },
      context: {
        attachmentIds: result.attachmentIds,
        entityId: result.entityId,
        fromRecordIds: result.fromRecordIds,
        toRecordId: result.toRecordId,
        updated: result.updated,
      },
    }
  },
}

registerCommand(createAttachmentCommand)
registerCommand(updateAttachmentCommand)
registerCommand(deleteAttachmentCommand)
registerCommand(transferAttachmentsCommand)
