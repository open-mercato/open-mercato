import { attachmentCustomerReferences, collectAttachmentCustomerReferences, customerReferenceKey, lockCustomerReferences } from '../lib/customerReferenceGuard'
import { attachmentPartitionVisibility, canUseAttachmentPartition, resolveAttachmentPartition } from '../lib/partitionScope'
import { attachmentErrorSchema } from './openapi'
import { withAttachmentStorageErrors } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import { assertAttachmentStoragePartitionExists, getAttachmentStoragePolicy } from '@open-mercato/core/modules/attachments/lib/drivers/storageValidation'
import { LockMode, QueryOrder } from '@mikro-orm/core'
import { createVisibleDefinitionScopeClause } from '@open-mercato/core/modules/entities/lib/definition-scope-where'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { prepareAttachmentMutation } from '../lib/access-mutation'
import { assertUploadOwnerAccess } from '../lib/upload-owner-access'
import { attachmentAccessErrorBody, throwAttachmentAccessError } from '../lib/access-errors'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '../lib/access-runner'
import { assertAttachmentOwnerAccess, requiresAttachmentAccessScan, scanAuthorizedAttachments } from '../lib/access-query'
import { authorizeAttachmentParentEntityRequest } from '../lib/parent-entity-access'
import { withAttachmentAccessErrors } from '../lib/access-errors'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { z } from 'zod'
import { sql } from 'kysely'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { buildAttachmentFileUrl, buildAttachmentImageUrl, slugifyAttachmentFileName } from '../lib/imageUrls'
import { ensureAttachmentPartitionProtection } from '../lib/access-protection'
import { RESERVED_SYSTEM_PARTITION_CODES, ensureDefaultPartitions, resolveDefaultPartitionCode, sanitizePartitionCode } from '../lib/partitions'
import { Attachment, AttachmentPartition } from '../data/entities'
import { extractAttachmentContent } from '../lib/textExtraction'
import { requestOcrProcessing } from '../lib/ocrQueue'
import { StorageDriverFactory } from '../lib/drivers'
import { shouldUseLlmOcr } from '../lib/ocrService'
import { isAttachmentOcrAvailable } from '../lib/ocrHost'
import { clearAttachmentThumbnailCache } from '../lib/thumbnailCache'
import { lockAttachmentStorageForRemoval } from '../lib/storageReferences'
import { enqueuePurgedSectionSearchDelete, purgeDocumentStructure } from '../lib/documentStructure/purge'
import { assertAttachmentScopeInvariant } from '../lib/access'
import { withUploadProvenance } from '../lib/uploadProvenance'
import { resolveAttachmentRequestScope } from '../lib/requestScope'
import { collectAttachmentDealIds, lockLiveAttachmentDealReferences } from '../lib/dealReferenceGuard'
import {
  mergeAttachmentMetadata,
  normalizeAttachmentAssignments,
  normalizeAttachmentTags,
  readAttachmentMetadata,
  upsertAssignment,
  type AttachmentAssignment,
} from '../lib/metadata'
import { randomUUID } from 'crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { emitCrudSideEffects, setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { attachmentCrudEvents, attachmentCrudIndexer } from '../lib/crud'
import { E } from '#generated/entities.ids.generated'
import { resolveDefaultAttachmentOcrEnabled } from '../lib/ocrConfig'
import {
  canRenderInlineAttachment,
  detectAttachmentMimeType,
  hasDangerousExecutableUploadName,
  isActiveContentAttachment,
  sanitizeAttachmentDisplayName,
  sanitizeUploadedFileName,
} from '../lib/security'
import {
  isMultipartUploadLimitError,
  isMultipartRequestWithinUploadLimit,
  parseMultipartFormDataWithinUploadLimit,
  resolveAttachmentMaxBytes,
  willExceedAttachmentTenantQuota,
} from '../lib/upload-limits'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { AttachmentQuotaService } from '../lib/quota-service'
import { resolveAttachmentsUploadRateLimitConfig } from '../lib/ocrLimits'
import { checkRateLimit, RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_ERROR_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'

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

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['attachments.view'] },
  POST: { requireAuth: true, requireFeatures: ['attachments.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['attachments.manage'] },
}

const ATTACHMENT_LIST_MAX_PAGE_SIZE = 100

const attachmentQuerySchema = z.object({
  entityId: z.string().min(1).describe('Entity identifier that owns the attachments'),
  recordId: z.string().min(1).describe('Record identifier within the entity'),
  page: z.coerce.number().min(1).optional(),
  pageSize: z.coerce.number().min(1).max(ATTACHMENT_LIST_MAX_PAGE_SIZE).optional(),
})

const attachmentAssignmentSchema = z.object({
  type: z.string().describe('Assignment type identifier'),
  id: z.string().describe('Assignment record identifier'),
  href: z.string().nullable().optional().describe('Optional link to the related record'),
  label: z.string().nullable().optional().describe('Optional label for the assignment'),
})

const attachmentItemSchema = z.object({
  id: z.string().describe('Attachment identifier'),
  url: z.string().describe('Public path to the stored asset'),
  fileName: z.string().describe('Original filename'),
  fileSize: z.number().int().nonnegative().describe('File size in bytes'),
  createdAt: z.string().describe('Upload timestamp (ISO 8601)'),
  mimeType: z.string().nullable().optional().describe('MIME type of the file'),
  thumbnailUrl: z.string().optional().describe('Helper route that renders a thumbnail'),
  partitionCode: z.string().optional().describe('Partition identifier'),
  tags: z.array(z.string()).optional().describe('Tags assigned to the attachment'),
  content: z.string().nullable().optional().describe('Extracted text or markdown content'),
  assignments: z.array(attachmentAssignmentSchema).optional().describe('Records that reference this attachment'),
})

const attachmentListResponseSchema = z.object({
  items: z.array(attachmentItemSchema),
  total: z.number().int().nonnegative().optional(),
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).optional(),
  totalPages: z.number().int().min(1).optional(),
})

const attachmentUploadBodySchema = z.object({
  entityId: z.string().min(1),
  recordId: z.string().min(1),
  fieldKey: z.string().optional(),
  file: z.string().min(1).describe('Binary file payload; supplied as multipart form-data'),
  customFields: z
    .string()
    .optional()
    .describe('JSON encoded map of custom field values collected from the upload form.'),
})

const attachmentDeleteQuerySchema = z.object({
  id: z.string().uuid(),
})

const uploadResponseSchema = z.object({
  ok: z.literal(true),
  item: z.object({
    id: z.string(),
    url: z.string(),
    fileName: z.string(),
    fileSize: z.number().int().nonnegative(),
    thumbnailUrl: z.string().optional(),
    content: z.string().nullable().optional(),
    tags: z.array(z.string()).optional(),
    assignments: z.array(attachmentAssignmentSchema).optional(),
    customFields: z.record(z.string(), z.unknown()).optional(),
  }),
})

const errorSchema = z.object({
  error: z.string(),
})

const LIBRARY_ENTITY_ID = 'attachments:library'

function parseCustomFieldsEntry(value: FormDataEntryValue | null): Record<string, unknown> {
  if (!value) return {}
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return {}
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return {}
    }
  }
  if (typeof value === 'object' && !Array.isArray(value) && !(value instanceof File)) {
    return { ...(value as Record<string, unknown>) }
  }
  return {}
}

function buildFormPayload(form: FormData): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  form.forEach((value, key) => {
    if (key === 'customFields') {
      payload.customFields = parseCustomFieldsEntry(value)
      return
    }
    payload[key] = value
  })
  return payload
}

function parseFormTags(value: FormDataEntryValue | null): string[] {
  if (!value) return []
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return []
    try {
      const parsed = JSON.parse(trimmed)
      return normalizeAttachmentTags(parsed)
    } catch {
      return normalizeAttachmentTags(value)
    }
  }
  return []
}

function parseFormAssignments(value: FormDataEntryValue | null): AttachmentAssignment[] {
  if (!value) return []
  if (typeof value !== 'string') return []
  const trimmed = value.trim()
  if (!trimmed) return []
  try {
    const parsed = JSON.parse(trimmed)
    return normalizeAttachmentAssignments(parsed)
  } catch {
    return []
  }
}

async function listRecordAttachments(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || (!auth.orgId && !auth.isSuperAdmin)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const url = new URL(req.url)
  const parsedQuery = attachmentQuerySchema.safeParse({
    entityId: url.searchParams.get('entityId') || '',
    recordId: url.searchParams.get('recordId') || '',
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })
  if (!parsedQuery.success) {
    return NextResponse.json({ error: 'entityId and recordId are required' }, { status: 400 })
  }
  const { entityId, recordId, page, pageSize } = parsedQuery.data

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const requestScope = await resolveAttachmentRequestScope(container, auth, req)
  if (requestScope.denied) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const orgId = requestScope.organizationId
  const parentAccess = await authorizeAttachmentParentEntityRequest({
    container,
    em,
    auth: { ...auth, orgId },
    entityId,
    recordId,
    action: 'view',
    tenantId: auth.tenantId,
    organizationId: orgId,
  })
  if (!parentAccess.ok) {
    return NextResponse.json(
      await attachmentAccessErrorBody(parentAccess.status),
      { status: parentAccess.status },
    )
  }
  const filter: Record<string, unknown> = { entityId, recordId, tenantId: auth.tenantId! }
  if (orgId) filter.organizationId = orgId
  const orderBy: Record<string, 'ASC' | 'DESC'> = { createdAt: 'DESC', id: 'DESC' }
  const usePaging = typeof page === 'number' && typeof pageSize === 'number'
  const currentPage = usePaging ? Math.max(1, page) : null
  const currentPageSize = usePaging ? pageSize : null
  const pageOffset = usePaging ? (currentPage! - 1) * currentPageSize! : undefined
  const scope = { tenantId: auth.tenantId ?? null, organizationId: orgId ?? null }
  const partitions = await em.find(AttachmentPartition, attachmentPartitionVisibility(scope, !orgId))
  const protectedScan = requiresAttachmentAccessScan(partitions)
  let items: Attachment[]
  let total: number | null
  if (protectedScan) {
    const scanned = await scanAuthorizedAttachments({
      auth: { ...auth, orgId }, context: createAttachmentAccessContext(container), partitions,
      offset: pageOffset, limit: currentPageSize ?? ATTACHMENT_LIST_MAX_PAGE_SIZE,
      loadBatch: (offset, limit) => findWithDecryption(em, Attachment, filter, { orderBy, offset, limit }, scope),
    })
    items = scanned.records
    total = usePaging ? scanned.total : null
  } else {
    total = usePaging ? await em.count(Attachment, filter) : null
    items = await findWithDecryption(em, Attachment, filter, {
      orderBy, ...(usePaging ? { limit: currentPageSize!, offset: pageOffset } : { limit: ATTACHMENT_LIST_MAX_PAGE_SIZE }),
    }, scope)
  }
  const totalPages = usePaging && total !== null ? Math.max(1, Math.ceil(total / currentPageSize!)) : null
  return NextResponse.json({
    items: items.map((a: any) => {
      const metadata = readAttachmentMetadata(a.storageMetadata)
      return {
        id: a.id,
        url: a.url,
        fileName: a.fileName,
        fileSize: a.fileSize,
        createdAt: a.createdAt,
        mimeType: a.mimeType ?? null,
        partitionCode: a.partitionCode,
        content: a.content ?? null,
        thumbnailUrl: canRenderInlineAttachment(a.mimeType)
          ? buildAttachmentImageUrl(a.id, {
              width: 320,
              height: 320,
              slug: slugifyAttachmentFileName(a.fileName),
            })
          : undefined,
        tags: metadata.tags ?? [],
        assignments: metadata.assignments ?? [],
      }
    }),
    ...(usePaging
      ? {
          total,
          page: currentPage,
          pageSize: currentPageSize,
          totalPages,
        }
      : {}),
  }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export const GET = withAttachmentAccessErrors(listRecordAttachments)

async function uploadAttachment(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || (!auth.orgId && !auth.isSuperAdmin)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  // A superadmin browsing with "All organizations" selected has no concrete
  // organization scope, but an attachment must be stored under exactly one
  // organization (the scope invariant forbids partial-null rows). Reject with a
  // clear, actionable error instead of a 401 — a 401 makes the client-side
  // fetch layer treat it as session expiry, show a misleading toast, and reset
  // the in-progress form (#3764).
  if (!auth.orgId) {
    return NextResponse.json({
      error: t('attachments.errors.selectOrganization', 'Select a specific organization before uploading an attachment.'),
    }, { status: 400 })
  }
  const tenantId = auth.tenantId

  const container = await createRequestContainer()
  let rateLimiterService: RateLimiterService | null = null
  try {
    rateLimiterService = container.resolve('rateLimiterService') as RateLimiterService | null
  } catch (error) {
    // Fail-open: uploads proceed when the limiter cannot be resolved (minimal/test containers).
    logger.warn('Attachment upload rate limiter unavailable; throttle skipped', { err: error })
  }
  if (rateLimiterService) {
    const principal = typeof auth.sub === 'string' && auth.sub.length > 0
      ? auth.sub
      : (typeof auth.userId === 'string' && auth.userId.length > 0 ? auth.userId : null)
    if (!principal) {
      logger.warn('Attachment upload rate limit skipped: missing authenticated principal')
    } else {
      const rateLimitResponse = await checkRateLimit(
        rateLimiterService,
        resolveAttachmentsUploadRateLimitConfig(),
        `${tenantId}:${principal}`,
        t(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
      )
      if (rateLimitResponse) return rateLimitResponse
    }
  } else {
    logger.warn('Attachment upload rate limiter not registered; throttle skipped')
  }

  const contentType = req.headers.get('content-type') || ''
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return NextResponse.json({ error: 'Expected multipart/form-data' }, { status: 400 })
  }
  if (!isMultipartRequestWithinUploadLimit(req.headers.get('content-length'))) {
    return NextResponse.json({
      error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.'),
    }, { status: 413 })
  }

  let form: FormData
  try {
    form = await parseMultipartFormDataWithinUploadLimit(req)
  } catch (error) {
    if (isMultipartUploadLimitError(error)) {
      return NextResponse.json({
        error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.'),
      }, { status: 413 })
    }
    throw error
  }
  const formPayload = buildFormPayload(form)
  const customFieldValues = splitCustomFieldPayload(formPayload).custom
  const entityId = String(form.get('entityId') || '').trim()
  const recordId = String(form.get('recordId') || '').trim()
  const fieldKey = String(form.get('fieldKey') || '')
  const file = form.get('file') as unknown as File | null
  if (!entityId || !recordId || !file) return NextResponse.json({ error: 'entityId, recordId and file are required' }, { status: 400 })
  const partitionOverrideRaw = form.get('partitionCode')
  const partitionOverride =
    typeof partitionOverrideRaw === 'string' && partitionOverrideRaw.trim().length > 0
      ? sanitizePartitionCode(partitionOverrideRaw)
      : null
  const tags = parseFormTags(form.get('tags'))
  const assignmentsFromForm = parseFormAssignments(form.get('assignments'))
  const primaryOwner = { type: entityId.trim(), id: recordId.trim() }
  const assignments = entityId === LIBRARY_ENTITY_ID ? assignmentsFromForm : upsertAssignment(assignmentsFromForm, primaryOwner)

  const em = container.resolve('em') as EntityManager
  const dataEngine = container.resolve('dataEngine')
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
  const uploadScope = await resolveAttachmentRequestScope(container, auth, req)
  if (uploadScope.denied) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const orgId = uploadScope.organizationId
  if (!orgId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const scopedAuth = { ...auth, orgId }
  const metadata = withUploadProvenance(mergeAttachmentMetadata(null, { assignments, tags }), scopedAuth)
  await assertUploadOwnerAccess({
    auth, container, em, scope: { tenantId, organizationId: orgId },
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
      const ext = (file.name || '').split('.').pop()?.toLowerCase() || ''
      if (Array.isArray(cfg.acceptExtensions) && cfg.acceptExtensions.length) {
        const allowed = new Set(cfg.acceptExtensions.map((extension: unknown) => String(extension).toLowerCase().replace(/^\./, '')))
        if (!allowed.has(ext)) return NextResponse.json({ error: 'File type not allowed' }, { status: 400 })
      }
      if (typeof cfg.maxAttachmentSizeMb === 'number' && cfg.maxAttachmentSizeMb > 0) {
        fieldMaxAttachmentSizeMb = cfg.maxAttachmentSizeMb
      }
      if (typeof cfg.partitionCode === 'string' && cfg.partitionCode.trim().length > 0) {
        partitionFromField = sanitizePartitionCode(cfg.partitionCode)
      }
    } catch {}
  }
  if (
    (partitionOverride && RESERVED_SYSTEM_PARTITION_CODES.has(partitionOverride))
    || (partitionFromField && RESERVED_SYSTEM_PARTITION_CODES.has(partitionFromField))
  ) {
    return NextResponse.json({
      error: t('attachments.errors.systemPartitionUpload', 'This storage partition is reserved for system use and cannot receive uploads.'),
    }, { status: 400 })
  }
  const effectiveMaxBytes = resolveAttachmentMaxBytes(fieldMaxAttachmentSizeMb)
  if (file.size > effectiveMaxBytes) {
    return NextResponse.json({
      error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.'),
    }, { status: 413 })
  }
  if (!attachmentQuotaService) {
    try {
      const tenantUsageBytes = await readTenantAttachmentUsageBytes(em, tenantId)
      if (willExceedAttachmentTenantQuota(tenantUsageBytes, file.size)) {
        return NextResponse.json({
          error: t('attachments.errors.quotaExceeded', 'Attachment storage quota exceeded for this tenant.'),
        }, { status: 413 })
      }
    } catch (error) {
      logger.error('Attachment quota accounting failed', { err: error })
      return NextResponse.json({
        error: t('attachments.errors.quotaUnavailable', 'Storage quota accounting is unavailable.'),
      }, { status: 500 })
    }
  }
  const buf = Buffer.from(await file.arrayBuffer())
  if (hasDangerousExecutableUploadName(file.name, buf)) {
    return NextResponse.json({
      error: t('attachments.errors.dangerousExecutable', 'Executable file types are not allowed as attachments.'),
    }, { status: 400 })
  }
  const safeName = sanitizeUploadedFileName(file.name)
  const displayName = sanitizeAttachmentDisplayName(file.name)
  const fileMimeType = detectAttachmentMimeType(buf, safeName, (file as any).type)
  if (isActiveContentAttachment(buf, safeName, fileMimeType)) {
    return NextResponse.json({ error: t('attachments.errors.activeContentBlocked', 'Active content uploads are not allowed.') }, { status: 400 })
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
    return NextResponse.json({ error: 'Storage partition is not configured.' }, { status: 400 })
  }
  if (RESERVED_SYSTEM_PARTITION_CODES.has(partition.code)) {
    return NextResponse.json({
      error: t('attachments.errors.systemPartitionUpload', 'This storage partition is reserved for system use and cannot receive uploads.'),
    }, { status: 400 })
  }
  const requestedPublicOverride =
    typeof partitionOverride === 'string' &&
    partitionOverride.length > 0 &&
    partition.code === partitionOverride &&
    partition.isPublic === true &&
    partition.code !== defaultPartitionCode &&
    partition.code !== partitionFromField
  if (requestedPublicOverride) {
    return NextResponse.json({ error: t('attachments.errors.publicPartitionBlocked', 'Public storage partitions cannot be selected explicitly for this upload.') }, { status: 403 })
  }
  const attachmentId = randomUUID()
  assertAttachmentScopeInvariant({ tenantId, organizationId: orgId })
  // Creating an attachment adds owner links. Apply the same manage policy as reassignment
  // to the proposed row and every destination before reserving quota or storing bytes.
  const ownerAccess = await evaluateAttachmentAccess({
    auth: scopedAuth, context: createAttachmentAccessContext(container), em, partition,
    attachment: {
      id: attachmentId, entityId, recordId, partitionCode: partition.code,
      tenantId, organizationId: orgId, fileName: displayName, mimeType: fileMimeType,
      storageMetadata: metadata,
    },
    action: 'create', requireAuthForPublic: true, requireParentEntityAccess: true,
    requireAllParentEntities: true,
  })
  if (!ownerAccess.ok) {
    return NextResponse.json(await attachmentAccessErrorBody(ownerAccess.status), { status: ownerAccess.status })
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
    return NextResponse.json({
      error: t('attachments.errors.quotaRecoveryUnsupported', 'Storage driver cannot participate in quota recovery.'),
    }, { status: 500 })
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
        await attachmentQuotaService.release(quotaReservation.id, quotaReservation.leaseToken).catch(() => {})
        quotaReservation = null
      }
      const code = (error as { code?: unknown })?.code
      if (code === 'quota_exceeded') {
        return NextResponse.json({
          error: t('attachments.errors.quotaExceeded', 'Attachment storage quota exceeded for this tenant.'),
        }, { status: 413 })
      }
      if (code === 'quota_target_exists') {
        return NextResponse.json({
          error: t('attachments.errors.storagePathExists', 'The target storage path already exists.'),
        }, { status: 409 })
      }
      logger.error('Attachment quota reservation failed', { err: error })
      return NextResponse.json({
        error: t('attachments.errors.quotaUnavailable', 'Storage quota accounting is unavailable.'),
      }, { status: 500 })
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
        await attachmentQuotaService!.release(quotaReservation.id, quotaReservation.leaseToken).catch(() => {})
      }
      return NextResponse.json({
        error: t('attachments.errors.storagePathExists', 'The target storage path already exists.'),
      }, { status: 409 })
    }
    logger.error('Failed to persist file', { err: error })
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
      }
    }
    return NextResponse.json({ error: 'Failed to persist attachment.' }, { status: 500 })
  }

  const requiresOcr =
    typeof (partition as any).requiresOcr === 'boolean'
      ? Boolean((partition as any).requiresOcr)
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
    } finally {
      await cleanup().catch(() => {})
    }
  }

  const att = em.create(Attachment, {
    id: attachmentId,
    entityId,
    recordId,
    organizationId: orgId,
    tenantId: auth.tenantId!,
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
      await lockCustomerReferences(
        tx,
        collectAttachmentCustomerReferences({ entityId, recordId, assignments: metadata.assignments ?? [] }),
        { tenantId: auth.tenantId!, organizationId: orgId },
      )
      await lockLiveAttachmentDealReferences(
        tx,
        collectAttachmentDealIds({ entityId, recordId, assignments: metadata.assignments ?? [] }),
        { tenantId: auth.tenantId!, organizationId: orgId },
      )
      // Recheck owner access at the commit boundary (#8891 review) — the early
      // check above ran before storage/OCR; an editor's share or the owner
      // itself can be revoked/archived while that work was in flight. Use a
      // fresh context so this evaluation never reuses the earlier subject or
      // resolver cache. `commitBoundary: true` tells a resolver that owns a
      // locking protocol for its aggregate (e.g. Documents' pessimistic write
      // lock on archive/share mutations) to take that same lock on `tx` here,
      // so this recheck is serialized against those mutations rather than
      // racing them with a plain read (#8975 review).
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
    }
    // A commit-boundary owner-access denial must still surface as the usual
    // non-disclosing access error (e.g. 404), not the generic 500 below.
    if (isCrudHttpError(error)) return crudHttpErrorResponse(error)
    logger.error('Failed to persist attachment with custom attributes', { err: error })
    return NextResponse.json({ error: 'Failed to save attachment attributes.' }, { status: 500 })
  }

  if (useLlmOcr) {
    // Await so the durable `attachments-ocr` job is enqueued (or, when the queue is
    // unavailable, an in-process wait-queue overflow finishes its inline text
    // fallback) before the response returns.
    try {
      await requestOcrProcessing(em, att, uploadDriver, storedPath)
    } catch (error) {
      logger.error('Failed to queue OCR processing', { err: error })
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
    await dataEngine.flushOrmEntityChanges()
  }

  return NextResponse.json({
    ok: true,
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
  })
}

async function readTenantAttachmentUsageBytes(em: EntityManager, tenantId: string): Promise<number> {
  try {
    const db = em.getKysely<any>() as any
    const row = await db
      .selectFrom('attachments')
      .select(sql<string>`sum(file_size)`.as('total_size'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst() as { total_size: string | number | null } | undefined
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

async function deleteAttachment(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || (!auth.orgId && !auth.isSuperAdmin)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const url = new URL(req.url)
  const id = url.searchParams.get('id') || ''
  if (!id) return NextResponse.json({ error: 'Attachment id is required' }, { status: 400 })
  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const dataEngine = container.resolve('dataEngine')
  const storageDriverFactory =
    (container.resolve('storageDriverFactory') as StorageDriverFactory | null) ?? new StorageDriverFactory(em)
  // Resolve the currently selected organization (#3765) so a multi-org admin who
  // switched the header org deletes within that org, not their pinned home org.
  // A superadmin browsing with "All organizations" selected has no concrete org,
  // so resolution returns null and the delete falls back to a tenant-only scope
  // (#3764) — letting them remove any attachment in the tenant.
  const deleteScope = await resolveAttachmentRequestScope(container, auth, req)
  if (deleteScope.denied) return NextResponse.json({ error: 'Attachment not found' }, { status: 404 })
  const orgId = deleteScope.organizationId
  const deleteFilter: Record<string, unknown> = { id, tenantId: auth.tenantId! }
  if (orgId) deleteFilter.organizationId = orgId
  const scopedAuth = { ...auth, orgId }
  const outcome = await em.transactional(async (tx) => {
    const candidate = await findOneWithDecryption(tx, Attachment, deleteFilter, undefined, {
      tenantId: auth.tenantId, organizationId: orgId,
    })
    if (!candidate) return throwAttachmentAccessError(404)
    const expectedCustomerKey = customerReferenceKey(attachmentCustomerReferences(candidate))
    await lockCustomerReferences(tx, attachmentCustomerReferences(candidate), { tenantId: candidate.tenantId!, organizationId: candidate.organizationId })
    const removal = await lockAttachmentStorageForRemoval(tx, candidate)
    if (!removal.removed) return throwAttachmentAccessError(404)
    const record = await findOneWithDecryption(tx, Attachment, deleteFilter, {
      lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
    }, { tenantId: auth.tenantId, organizationId: orgId })
    if (!record) return throwAttachmentAccessError(404)
    if (customerReferenceKey(attachmentCustomerReferences(record)) !== expectedCustomerKey) return throwAttachmentAccessError(409)
    const guard = await prepareAttachmentMutation({ container, req, auth: scopedAuth, recordId: record.id, operation: 'delete' })
    await assertAttachmentOwnerAccess({ em: tx, context: createAttachmentAccessContext(container), auth: scopedAuth, attachment: record, action: 'delete' })
    const storageScope = {
      tenantId: record.tenantId ?? auth.tenantId!,
      organizationId: record.organizationId ?? orgId ?? '',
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
    return { record, driver, guard, releaseStorage: removal.releaseStorage, purgeScope, indexedSectionIds: purge.indexedSectionIds }
  })
  const { record } = outcome
  if (outcome.indexedSectionIds.length > 0) {
    await enqueuePurgedSectionSearchDelete(outcome.purgeScope, outcome.indexedSectionIds)
  }
  await clearAttachmentThumbnailCache(record.partitionCode, record.id).catch((error) => {
    logger.error('Failed to cleanup cached thumbnails', { err: error })
  })
  if (outcome.driver && outcome.releaseStorage) await outcome.driver.delete(record.partitionCode, record.storagePath)
  await outcome.guard.runAfterSuccess()
  if (dataEngine) {
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId ?? null,
        tenantId: record.tenantId ?? null,
      },
      events: attachmentCrudEvents,
      indexer: attachmentCrudIndexer,
    })
    await dataEngine.flushOrmEntityChanges()
  }
  return NextResponse.json({ ok: true })
}

export const POST = withAttachmentAccessErrors(withAttachmentStorageErrors(uploadAttachment))
export const DELETE = withAttachmentAccessErrors(withAttachmentStorageErrors(deleteAttachment))

export const openApi: OpenApiRouteDoc = {
  summary: 'Manage entity attachments',
  description: 'Upload and list attachments associated with module entities and records.',
  methods: {
    GET: {
      summary: 'List attachments for a record',
      description: 'Returns uploaded attachments for the given entity record, ordered by newest first. Without both page and pageSize, only the newest 100 attachments are returned; pass page and pageSize to page through the rest.',
      query: attachmentQuerySchema,
      responses: [
        { status: 200, description: 'Attachments found for the record', schema: attachmentListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing entity or record identifiers', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Owner policy denies access', schema: errorSchema },
        { status: 404, description: 'Attachment or owner is unavailable', schema: errorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: errorSchema },
      ],
    },
    POST: {
      summary: 'Upload attachment',
      description: 'Uploads a new attachment using multipart form-data and stores metadata for later retrieval.',
      requestBody: {
        contentType: 'multipart/form-data',
        schema: attachmentUploadBodySchema,
      },
      responses: [
        { status: 200, description: 'Attachment stored successfully', schema: uploadResponseSchema },
      ],
      errors: [
        { status: 503, description: 'Attachment storage configuration rejected by policy', schema: attachmentErrorSchema },
        { status: 400, description: 'Payload validation error', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Owner policy, partition, or field constraints deny the upload', schema: errorSchema },
        { status: 404, description: 'Attachment owner is unavailable', schema: errorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete attachment',
      description: 'Removes an uploaded attachment and deletes the stored asset.',
      query: attachmentDeleteQuerySchema,
      responses: [
        { status: 200, description: 'Attachment deleted', schema: z.object({ ok: z.literal(true) }) },
        { status: 404, description: 'Attachment not found', schema: errorSchema },
      ],
      errors: [
        { status: 503, description: 'Attachment storage configuration rejected by policy', schema: attachmentErrorSchema },
        { status: 400, description: 'Missing attachment identifier', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Owner policy denies access', schema: errorSchema },
        { status: 404, description: 'Attachment or owner is unavailable', schema: errorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: errorSchema },
      ],
    },
  },
}
