import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { attachmentPartitionVisibility, indexAttachmentPartitions, resolveAttachmentPartition } from '@open-mercato/core/modules/attachments/lib/partitionScope'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards, type RouteMutationGuardResult } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { checkRateLimit, rateLimitErrorSchema, RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_ERROR_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { resolveAttachmentsUploadRateLimitConfig } from '@open-mercato/core/modules/attachments/lib/ocrLimits'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { Attachment, AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'
import { buildAttachmentImageUrl, slugifyAttachmentFileName } from '@open-mercato/core/modules/attachments/lib/imageUrls'
import { StorageDriverFactory, type StorageDriver } from '@open-mercato/core/modules/attachments/lib/drivers'
import { assertAttachmentStoragePartitionExists, getAttachmentStoragePolicy, isAttachmentStorageConfigurationError } from '@open-mercato/core/modules/attachments/lib/drivers/storageValidation'
import {
  ATTACHMENT_STORAGE_ERROR_DESCRIPTION,
  attachmentStorageErrorSchema,
  withAttachmentStorageErrors,
} from '@open-mercato/core/modules/attachments/lib/storageErrors'
import { checkAttachmentAccess } from '@open-mercato/core/modules/attachments/lib/access'
import { readAttachmentMetadata } from '@open-mercato/core/modules/attachments/lib/metadata'
import { clearAttachmentThumbnailCache } from '@open-mercato/core/modules/attachments/lib/thumbnailCache'
import { enqueuePurgedSectionSearchDelete, purgeDocumentStructure } from '@open-mercato/core/modules/attachments/lib/documentStructure/purge'
import { lockAttachmentStorageForRemoval, removeAttachmentRecord } from '@open-mercato/core/modules/attachments/lib/storageReferences'
import {
  isMultipartUploadLimitError,
  parseMultipartFormDataWithinUploadLimit,
  resolveDefaultAttachmentMaxUploadBytes,
} from '@open-mercato/core/modules/attachments/lib/upload-limits'
import type { ScopedAttachmentUploadErrorCode } from '@open-mercato/core/modules/attachments/lib/scoped-upload-service'
import type { OpenApiResponseDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { isPortalEvidenceEditableStatus } from '../../../data/constants'
import { WarrantyClaim } from '../../../data/entities'
import { WARRANTY_CLAIM_RESOURCE_KIND } from '../../../commands/shared'
import { CUSTOMER_VISIBLE_ATTACHMENT_TAG, isCustomerVisibleAttachment } from '../../../lib/attachmentVisibility'
import { loadPortalOwnedClaim } from '../../../lib/portalClaimAccess'
import { resolvePortalAttachmentUploadService } from '../../../lib/portalAttachmentUpload'
import { resolveAuthorizedLinkedCustomerAuth } from '../../../lib/portalAuthGuard'

const CLAIM_ATTACHMENT_ENTITY_ID = 'warranty_claims:warranty_claim'
const logger = createLogger('warranty_claims').child({ route: 'portal-attachments' })
const ATTACHMENT_ERROR_TRANSLATIONS: Partial<Record<ScopedAttachmentUploadErrorCode, readonly [string, string]>> = {
  dangerous_executable: ['attachments.errors.dangerousExecutable', 'Executable file types are not allowed as attachments.'],
  max_upload_size: ['attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.'],
  active_content: ['attachments.errors.activeContentBlocked', 'Active content uploads are not allowed.'],
}

export const metadata = {
  GET: { requireAuth: false },
  POST: { requireAuth: false },
  PUT: { requireAuth: false },
  DELETE: { requireAuth: false },
}

const attachmentQuerySchema = z.object({
  claimId: z.string().uuid(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
})

const uploadBodySchema = z.object({
  claimId: z.string().uuid(),
  file: z.string().min(1).describe('Binary file payload; supplied as multipart form-data'),
})

const replaceBodySchema = uploadBodySchema.extend({
  attachmentId: z.string().uuid(),
})

const deleteQuerySchema = z.object({
  attachmentId: z.string().uuid(),
})

type PortalContext = {
  auth: CustomerAuthContext
  customerId: string
  tenantId: string
  organizationId: string
  em: EntityManager
  container: Awaited<ReturnType<typeof createRequestContainer>>
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toISOString()
}

async function resolvePortalContext(req: Request, requiredFeature: string): Promise<PortalContext | Response> {
  const container = await createRequestContainer()
  const authOrResponse = await resolveAuthorizedLinkedCustomerAuth(req, requiredFeature, container)
  if (authOrResponse instanceof Response) return authOrResponse
  const auth = authOrResponse
  const em = container.resolve('em') as EntityManager
  return {
    auth,
    customerId: auth.customerEntityId,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    em,
    container,
  }
}

function attachmentAuth(context: PortalContext): NonNullable<AuthContext> {
  return {
    sub: context.auth.sub,
    tenantId: context.tenantId,
    orgId: context.organizationId,
    email: context.auth.email,
  }
}

async function loadOwnedClaim(context: PortalContext, claimId: string): Promise<WarrantyClaim | null> {
  return loadPortalOwnedClaim(
    context.em,
    {
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      customerId: context.customerId,
    },
    claimId,
  )
}

async function runPortalAttachmentGuard(
  req: Request,
  context: PortalContext,
  claimId: string,
  operation: 'create' | 'update' | 'delete',
  mutationPayload: Record<string, unknown>,
): Promise<RouteMutationGuardResult> {
  return runRouteMutationGuards({
    container: context.container,
    req,
    auth: {
      userId: context.auth.sub,
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      userFeatures: [],
    },
    input: {
      resourceKind: WARRANTY_CLAIM_RESOURCE_KIND,
      resourceId: claimId,
      operation,
      mutationPayload,
    },
  })
}

function serializeAttachment(attachment: Attachment) {
  const metadata = readAttachmentMetadata(attachment.storageMetadata)
  return {
    id: attachment.id,
    url: attachment.url,
    downloadUrl: `/api/warranty_claims/portal/attachments?attachmentId=${encodeURIComponent(attachment.id)}`,
    fileName: attachment.fileName,
    fileSize: attachment.fileSize,
    mimeType: attachment.mimeType ?? null,
    partitionCode: attachment.partitionCode,
    content: attachment.content ?? null,
    thumbnailUrl: buildAttachmentImageUrl(attachment.id, {
      width: 320,
      height: 320,
      slug: slugifyAttachmentFileName(attachment.fileName),
    }),
    tags: metadata.tags ?? [],
    assignments: metadata.assignments ?? [],
    createdAt: toIso(attachment.createdAt),
  }
}

async function resolveStorageDriverFactory(context: PortalContext): Promise<StorageDriverFactory> {
  try {
    const resolved = context.container.resolve('storageDriverFactory') as StorageDriverFactory | null
    return resolved ?? new StorageDriverFactory(context.em)
  } catch {
    return new StorageDriverFactory(context.em)
  }
}

function isAttachmentsModuleEnabled(): boolean {
  return Boolean(getEntityIds(false).attachments?.attachment)
}

async function loadOwnedVisibleAttachment(
  context: PortalContext,
  attachmentId: string,
): Promise<{ attachment: Attachment; claim: WarrantyClaim } | null> {
  if (!isAttachmentsModuleEnabled()) return null
  const scope = { tenantId: context.tenantId, organizationId: context.organizationId }
  const attachment = await findOneWithDecryption(
    context.em,
    Attachment,
    {
      id: attachmentId,
      entityId: CLAIM_ATTACHMENT_ENTITY_ID,
      tenantId: context.tenantId,
      organizationId: context.organizationId,
    },
    {},
    scope,
  )
  if (!attachment) return null
  const claim = await loadOwnedClaim(context, attachment.recordId)
  if (!claim) return null
  if (!isCustomerVisibleAttachment(readAttachmentMetadata(attachment.storageMetadata).tags)) return null
  return { attachment, claim }
}

async function resolvePortalAttachmentDriver(context: PortalContext, attachment: Attachment) {
  const factory = await resolveStorageDriverFactory(context)
  const scope = {
    tenantId: attachment.tenantId ?? context.tenantId,
    organizationId: attachment.organizationId ?? context.organizationId,
  }
  if (typeof factory.resolveForAttachmentRecord === 'function') {
    return factory.resolveForAttachmentRecord(
      { partitionCode: attachment.partitionCode, storageDriver: attachment.storageDriver },
      scope,
    )
  }
  return factory.resolveForPartition(attachment.partitionCode, scope)
}

async function resolvePortalAttachmentDriverForDelete(
  context: PortalContext,
  attachment: Attachment,
): Promise<StorageDriver | undefined> {
  // Always resolve/validate storage BEFORE removing the DB record (#7941) so
  // strict policy, Enterprise edition_unavailable, retired-key, or driver_mismatch
  // rejections fail closed with 503 and never orphan stored bytes.
  try {
    return await resolvePortalAttachmentDriver(context, attachment)
  } catch (error) {
    if (getAttachmentStoragePolicy() === 'strict' || isAttachmentStorageConfigurationError(error)) {
      throw error
    }
    logger.error('Failed to resolve portal attachment storage before delete', {
      err: error,
      attachmentId: attachment.id,
    })
    return undefined
  }
}

async function assertEditableOwnedClaimLocked(
  em: EntityManager,
  context: PortalContext,
  claimId: string,
  translate: (key: string, fallback?: string) => string,
): Promise<void> {
  const lockedClaim = await loadPortalOwnedClaim(
    em,
    {
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      customerId: context.customerId,
    },
    claimId,
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
  )
  if (!lockedClaim) {
    throw new CrudHttpError(404, {
      ok: false,
      error: translate('warranty_claims.errors.notFound', 'Claim not found.'),
    })
  }
  if (!isPortalEvidenceEditableStatus(lockedClaim.status)) {
    throw new CrudHttpError(400, {
      ok: false,
      error: translate('warranty_claims.errors.invalidTransition', 'That status change is not allowed.'),
    })
  }
}

async function assertLockedPortalAttachment(
  em: EntityManager,
  context: PortalContext,
  claimId: string,
  expectedAttachment: Attachment,
  translate: (key: string, fallback?: string) => string,
): Promise<void> {
  const scope = { tenantId: context.tenantId, organizationId: context.organizationId }
  const attachment = await findOneWithDecryption(em, Attachment, {
    id: expectedAttachment.id,
    entityId: CLAIM_ATTACHMENT_ENTITY_ID,
    recordId: claimId,
    partitionCode: expectedAttachment.partitionCode,
    storagePath: expectedAttachment.storagePath,
    ...scope,
  }, { refresh: true }, scope)
  if (!attachment || !isCustomerVisibleAttachment(readAttachmentMetadata(attachment.storageMetadata).tags)) {
    throw new CrudHttpError(404, {
      ok: false,
      error: translate('warranty_claims.errors.notFound', 'Claim not found.'),
    })
  }
}

async function cleanupRemovedPortalAttachment(
  context: PortalContext,
  attachment: Attachment,
  options: { releaseStorage: boolean; driver?: StorageDriver },
): Promise<void> {
  await clearAttachmentThumbnailCache(attachment.partitionCode, attachment.id).catch((error) => {
    logger.error('Failed to clean portal attachment thumbnails', { err: error, attachmentId: attachment.id })
    reportTelemetryError(error, {
      module: 'warranty_claims',
      code: 'warranty_claims.portal_attachment_thumbnail_cleanup_failed',
      attributes: { attachmentId: attachment.id },
    })
  })
  if (attachment.storagePath && options.releaseStorage && options.driver) {
    try {
      await options.driver.delete(attachment.partitionCode, attachment.storagePath)
    } catch (error) {
      logger.error('Failed to remove portal attachment storage', { err: error, attachmentId: attachment.id })
      reportTelemetryError(error, {
        module: 'warranty_claims',
        code: 'warranty_claims.portal_attachment_storage_delete_failed',
        attributes: { attachmentId: attachment.id },
      })
    }
  }

  let dataEngine: DataEngine | null = null
  try {
    dataEngine = context.container.resolve<DataEngine>('dataEngine') ?? null
  } catch {
    dataEngine = null
  }
  if (dataEngine) {
    const { attachmentCrudEvents, attachmentCrudIndexer } = await import('@open-mercato/core/modules/attachments/lib/crud')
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
}

async function deletePortalAttachment(
  context: PortalContext,
  owned: { attachment: Attachment; claim: WarrantyClaim },
  translate: (key: string, fallback?: string) => string,
): Promise<void> {
  const { attachment, claim } = owned
  const resolvedDriver = await resolvePortalAttachmentDriverForDelete(context, attachment)
  const removal = await removeAttachmentRecord(context.em, attachment, {
    beforeLock: () => assertEditableOwnedClaimLocked(context.em, context, claim.id, translate),
    beforeRemove: () => assertLockedPortalAttachment(context.em, context, claim.id, attachment, translate),
  })
  if (!removal.removed) return
  await cleanupRemovedPortalAttachment(context, attachment, {
    releaseStorage: removal.releaseStorage,
    driver: resolvedDriver,
  })
}

async function streamOwnedAttachment(
  context: PortalContext,
  attachmentId: string,
  translate: (key: string, fallback?: string) => string,
): Promise<Response> {
  const owned = await loadOwnedVisibleAttachment(context, attachmentId)
  if (!owned) {
    return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.notFound', 'Claim not found.') }, { status: 404 })
  }
  const { attachment } = owned
  const partition = await resolveAttachmentPartition(context.em, attachment.partitionCode, attachment)
  assertAttachmentStoragePartitionExists(Boolean(partition))
  if (!partition) {
    return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.load_failed', 'Failed to load warranty claim data.') }, { status: 500 })
  }
  const access = checkAttachmentAccess(attachmentAuth(context), attachment, partition, { requireAuthForPublic: true })
  if (!access.ok) {
    return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.notFound', 'Claim not found.') }, { status: 404 })
  }
  const driver = await resolvePortalAttachmentDriver(context, attachment)
  let buffer: Buffer
  try {
    buffer = (await driver.read(attachment.partitionCode, attachment.storagePath)).buffer
  } catch (error) {
    if (isAttachmentStorageConfigurationError(error)) throw error
    return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.notFound', 'Claim not found.') }, { status: 404 })
  }
  const headers: Record<string, string> = {
    'Cache-Control': 'private, max-age=60',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${slugifyAttachmentFileName(attachment.fileName)}"`,
    'X-Content-Type-Options': 'nosniff',
  }
  if (attachment.fileSize > 0) headers['Content-Length'] = String(attachment.fileSize)
  return new NextResponse(new Uint8Array(buffer), { status: 200, headers })
}

async function GETImpl(req: Request) {
  const contextOrResponse = await resolvePortalContext(req, 'portal.warranty_claims.view')
  if (contextOrResponse instanceof Response) return contextOrResponse
  const context = contextOrResponse
  return await runWithDatabaseExecutionContext({ kind: 'tenant', tenantId: context.tenantId, source: 'portal', operation: 'portal-request' }, async () => {
    const { translate } = await resolveTranslations()
    const url = new URL(req.url)
    const attachmentId = url.searchParams.get('attachmentId')
    if (attachmentId) {
      const attachmentIdParsed = z.string().uuid().safeParse(attachmentId)
      if (!attachmentIdParsed.success) {
        return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.invalidInput', 'Invalid input') }, { status: 400 })
      }
      return streamOwnedAttachment(context, attachmentIdParsed.data, translate)
    }
    const parsed = attachmentQuerySchema.safeParse({
      claimId: url.searchParams.get('claimId') ?? undefined,
      page: url.searchParams.get('page') ?? undefined,
      pageSize: url.searchParams.get('pageSize') ?? undefined,
    })
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.invalidInput', 'Invalid input') }, { status: 400 })
    }
    const claim = await loadOwnedClaim(context, parsed.data.claimId)
    if (!claim) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.notFound', 'Claim not found.') }, { status: 404 })
    }
    const filter = {
      entityId: CLAIM_ATTACHMENT_ENTITY_ID,
      recordId: claim.id,
      tenantId: context.tenantId,
      organizationId: context.organizationId,
    }
    const page = parsed.data.page ?? 1
    const pageSize = parsed.data.pageSize ?? 100
    if (!isAttachmentsModuleEnabled()) {
      return NextResponse.json({ items: [], total: 0, page, pageSize, totalPages: 1 })
    }
    const attachments = await findWithDecryption(
      context.em,
      Attachment,
      filter,
      { orderBy: { createdAt: 'DESC' } },
      { tenantId: context.tenantId, organizationId: context.organizationId },
    )
    const partitionCodes = Array.from(new Set(attachments.map((attachment) => attachment.partitionCode)))
    const partitionScope = { tenantId: context.tenantId, organizationId: context.organizationId }
    const partitions = partitionCodes.length
      ? await context.em.find(AttachmentPartition, { code: { $in: partitionCodes }, ...attachmentPartitionVisibility(partitionScope) })
      : []
    const partitionsByCode = indexAttachmentPartitions(partitions)
    const auth = attachmentAuth(context)
    const visible = attachments.filter((attachment) => {
      const partition = partitionsByCode(attachment.partitionCode, attachment)
      if (!partition) return false
      if (!isCustomerVisibleAttachment(readAttachmentMetadata(attachment.storageMetadata).tags)) return false
      return checkAttachmentAccess(auth, attachment, partition, { requireAuthForPublic: true }).ok
    })

    const pagedVisible = visible.slice((page - 1) * pageSize, page * pageSize)

    return NextResponse.json({
      items: pagedVisible.map(serializeAttachment),
      total: visible.length,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(visible.length / pageSize)),
    })
  })
}

function uploadTooLargeResponse(t: Awaited<ReturnType<typeof resolveTranslations>>['t']): Response {
  return NextResponse.json({
    ok: false,
    error: t('attachments.errors.maxUploadSize', 'Attachment exceeds the maximum upload size.'),
    code: 'max_upload_size',
  }, { status: 413 })
}

async function handleUpload(req: Request, replacement: boolean): Promise<Response> {
  const contextOrResponse = await resolvePortalContext(req, 'portal.warranty_claims.manage')
  if (contextOrResponse instanceof Response) return contextOrResponse
  const context = contextOrResponse
  return await runWithDatabaseExecutionContext({ kind: 'tenant', tenantId: context.tenantId, source: 'portal', operation: 'portal-request' }, async () => {
    const { t, translate } = await resolveTranslations()
    let rateLimiterService: RateLimiterService | null = null
    try {
      rateLimiterService = context.container.resolve<RateLimiterService>('rateLimiterService') ?? null
    } catch {
      logger.warn('Portal attachment upload rate limiter unavailable; throttle skipped')
    }
    if (rateLimiterService) {
      const rateLimitResponse = await checkRateLimit(
        rateLimiterService,
        resolveAttachmentsUploadRateLimitConfig(),
        `portal:${context.tenantId}:${context.auth.sub}`,
        t(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
      )
      if (rateLimitResponse) return rateLimitResponse
    }
    const contentType = req.headers.get('content-type') || ''
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.invalidInput', 'Invalid input') }, { status: 400 })
    }
    let form: FormData
    try {
      form = await parseMultipartFormDataWithinUploadLimit(req)
    } catch (error) {
      if (isMultipartUploadLimitError(error)) return uploadTooLargeResponse(t)
      throw error
    }
    const parsed = uploadBodySchema.safeParse({
      claimId: form.get('claimId') ?? undefined,
      file: form.get('file') instanceof File ? (form.get('file') as File).name : '',
    })
    const parsedAttachmentId = replacement
      ? z.string().uuid().safeParse(form.get('attachmentId') ?? undefined)
      : null
    if (!parsed.success || (replacement && !parsedAttachmentId?.success)) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.invalidInput', 'Invalid input') }, { status: 400 })
    }
    const claim = await loadOwnedClaim(context, parsed.data.claimId)
    if (!claim) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.notFound', 'Claim not found.') }, { status: 404 })
    }
    if (replacement && !isPortalEvidenceEditableStatus(claim.status)) {
      return NextResponse.json(
        { ok: false, error: translate('warranty_claims.errors.invalidTransition', 'That status change is not allowed.') },
        { status: 400 },
      )
    }
    const file = form.get('file')
    if (!(file instanceof File)) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.portal.detail.fileRequired', 'Choose a file before uploading.') }, { status: 400 })
    }
    if (file.size > resolveDefaultAttachmentMaxUploadBytes()) return uploadTooLargeResponse(t)
    const buffer = Buffer.from(await file.arrayBuffer())

    const attachmentId = replacement && parsedAttachmentId?.success ? parsedAttachmentId.data : null
    if (attachmentId && !isAttachmentsModuleEnabled()) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.portal.detail.attachmentError', 'Attachment upload failed.') }, { status: 503 })
    }
    const replacementTarget = attachmentId
      ? await loadOwnedVisibleAttachment(context, attachmentId)
      : null
    if (replacement && (!replacementTarget || replacementTarget.claim.id !== claim.id)) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.notFound', 'Claim not found.') }, { status: 404 })
    }

    const guarded = await runPortalAttachmentGuard(req, context, claim.id, replacement ? 'update' : 'create', {
      claimId: claim.id,
      attachmentId,
      fileName: file.name,
      fileSize: file.size,
      mimeType: file.type,
    })
    if (!guarded.ok) {
      return guarded.response
    }

    const replacementDriver = replacementTarget
      ? await resolvePortalAttachmentDriverForDelete(context, replacementTarget.attachment)
      : undefined

    const uploadService = resolvePortalAttachmentUploadService(context.container)
    if (!uploadService) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.portal.detail.attachmentError', 'Attachment upload failed.') }, { status: 503 })
    }

    let replacedAttachmentRemoved = false
    let replacedAttachmentReleaseStorage = false
    let replacedAttachmentIndexedSectionIds: string[] = []
    let attachment: Attachment
    try {
      attachment = await uploadService.upload({
        tenantId: context.tenantId,
        organizationId: context.organizationId,
        entityId: CLAIM_ATTACHMENT_ENTITY_ID,
        recordId: claim.id,
        fileName: file.name,
        buffer,
        declaredMimeType: file.type,
        tags: [CUSTOMER_VISIBLE_ATTACHMENT_TAG],
        persistLink: replacementTarget
          ? async (tx) => {
              await assertEditableOwnedClaimLocked(tx, context, claim.id, translate)
              const removal = await lockAttachmentStorageForRemoval(tx, replacementTarget.attachment)
              if (!removal.removed) {
                throw new CrudHttpError(404, {
                  ok: false,
                  error: translate('warranty_claims.errors.notFound', 'Claim not found.'),
                })
              }
              await assertLockedPortalAttachment(tx, context, claim.id, replacementTarget.attachment, translate)
              const oldScope = {
                tenantId: replacementTarget.attachment.tenantId ?? null,
                organizationId: replacementTarget.attachment.organizationId ?? null,
              }
              const purge = await purgeDocumentStructure(
                tx,
                { attachmentId: replacementTarget.attachment.id, ...oldScope },
                { flush: false },
              )
              replacedAttachmentIndexedSectionIds = purge.indexedSectionIds
              replacedAttachmentReleaseStorage = removal.releaseStorage
              replacedAttachmentRemoved = true
              tx.remove(tx.getReference(Attachment, replacementTarget.attachment.id))
              await tx.flush()
            }
          : undefined,
      })
    } catch (error) {
      if (isCrudHttpError(error) && !isAttachmentStorageConfigurationError(error)) {
        return NextResponse.json(error.body, { status: error.status })
      }
      const { isScopedAttachmentUploadError } = await import('@open-mercato/core/modules/attachments/lib/scoped-upload-service')
      if (isScopedAttachmentUploadError(error)) {
        const [key, fallback] = ATTACHMENT_ERROR_TRANSLATIONS[error.code]
          ?? ['warranty_claims.portal.detail.attachmentError', 'Attachment upload failed.']
        return NextResponse.json(
          { ok: false, error: t(key, fallback), code: error.code },
          { status: error.status },
        )
      }
      throw error
    }

    if (replacementTarget && replacedAttachmentRemoved) {
      if (replacedAttachmentIndexedSectionIds.length > 0) {
        await enqueuePurgedSectionSearchDelete(
          {
            tenantId: replacementTarget.attachment.tenantId ?? null,
            organizationId: replacementTarget.attachment.organizationId ?? null,
          },
          replacedAttachmentIndexedSectionIds,
          context.container,
        )
      }
      await cleanupRemovedPortalAttachment(context, replacementTarget.attachment, {
        releaseStorage: replacedAttachmentReleaseStorage,
        driver: replacementDriver,
      })
    }
    await guarded.runAfterSuccess()

    return NextResponse.json({
      ok: true,
      item: {
        ...serializeAttachment(attachment),
        entityType: 'attachments:attachment',
      },
    })
  })
}

async function POSTImpl(req: Request) {
  return handleUpload(req, false)
}

async function PUTImpl(req: Request) {
  return handleUpload(req, true)
}

async function DELETEImpl(req: Request) {
  const contextOrResponse = await resolvePortalContext(req, 'portal.warranty_claims.manage')
  if (contextOrResponse instanceof Response) return contextOrResponse
  const context = contextOrResponse
  return await runWithDatabaseExecutionContext({ kind: 'tenant', tenantId: context.tenantId, source: 'portal', operation: 'portal-request' }, async () => {
    const { translate } = await resolveTranslations()
    const url = new URL(req.url)
    const parsed = deleteQuerySchema.safeParse({
      attachmentId: url.searchParams.get('attachmentId') ?? undefined,
    })
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.invalidInput', 'Invalid input') }, { status: 400 })
    }
    const owned = await loadOwnedVisibleAttachment(context, parsed.data.attachmentId)
    if (!owned) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.notFound', 'Claim not found.') }, { status: 404 })
    }
    if (!isPortalEvidenceEditableStatus(owned.claim.status)) {
      return NextResponse.json(
        { ok: false, error: translate('warranty_claims.errors.invalidTransition', 'That status change is not allowed.') },
        { status: 400 },
      )
    }
    const guarded = await runPortalAttachmentGuard(req, context, owned.claim.id, 'delete', {
      claimId: owned.claim.id,
      attachmentId: owned.attachment.id,
    })
    if (!guarded.ok) return guarded.response

    try {
      await deletePortalAttachment(context, owned, translate)
    } catch (error) {
      if (isCrudHttpError(error) && !isAttachmentStorageConfigurationError(error)) {
        return NextResponse.json(error.body, { status: error.status })
      }
      throw error
    }
    await guarded.runAfterSuccess()
    return NextResponse.json({ ok: true })
  })
}

export const GET = withAttachmentStorageErrors(GETImpl)
export const POST = withAttachmentStorageErrors(POSTImpl)
export const PUT = withAttachmentStorageErrors(PUTImpl)
export const DELETE = withAttachmentStorageErrors(DELETEImpl)

const assignmentSchema = z.object({
  type: z.string(),
  id: z.string(),
  href: z.string().nullable().optional(),
  label: z.string().nullable().optional(),
})

const attachmentItemSchema = z.object({
  id: z.string(),
  url: z.string(),
  downloadUrl: z.string(),
  fileName: z.string(),
  fileSize: z.number().int().nonnegative(),
  mimeType: z.string().nullable(),
  partitionCode: z.string(),
  content: z.string().nullable(),
  thumbnailUrl: z.string(),
  tags: z.array(z.string()),
  assignments: z.array(assignmentSchema),
  createdAt: z.string().nullable(),
})

const portalErrorSchema = z.object({ ok: z.literal(false), error: z.string() })

const storageUnavailableError: OpenApiResponseDoc = {
  status: 503,
  description: ATTACHMENT_STORAGE_ERROR_DESCRIPTION,
  schema: attachmentStorageErrorSchema,
}

const uploadUnavailableError: OpenApiResponseDoc = {
  status: 503,
  description: `Attachment upload service unavailable, or ${ATTACHMENT_STORAGE_ERROR_DESCRIPTION}`,
  schema: z.union([portalErrorSchema, attachmentStorageErrorSchema]),
}

const uploadRateLimitError: OpenApiResponseDoc = { status: 429, description: 'Attachment upload rate limit exceeded', schema: rateLimitErrorSchema }

export const openApi: OpenApiRouteDoc = {
  tag: 'Warranty Claims Portal',
  summary: 'Customer portal warranty claim attachments',
  methods: {
    GET: {
      summary: 'List attachments for an owned claim',
      query: attachmentQuerySchema,
      errors: [storageUnavailableError],
      responses: [
        {
          status: 200,
          description: 'Claim attachments',
          schema: z.object({ items: z.array(attachmentItemSchema) }),
        },
      ],
    },
    POST: {
      summary: 'Upload an attachment for an owned claim',
      errors: [uploadRateLimitError, uploadUnavailableError],
      requestBody: { contentType: 'multipart/form-data', schema: uploadBodySchema },
      responses: [
        {
          status: 200,
          description: 'Attachment uploaded',
          schema: z.object({ ok: z.boolean(), item: attachmentItemSchema.extend({ entityType: z.string() }) }),
        },
      ],
    },
    PUT: {
      summary: 'Replace an attachment on an owned claim',
      errors: [uploadRateLimitError, uploadUnavailableError],
      requestBody: { contentType: 'multipart/form-data', schema: replaceBodySchema },
      responses: [
        {
          status: 200,
          description: 'Attachment replaced',
          schema: z.object({ ok: z.boolean(), item: attachmentItemSchema.extend({ entityType: z.string() }) }),
        },
      ],
    },
    DELETE: {
      summary: 'Delete an attachment from an owned claim',
      query: deleteQuerySchema,
      errors: [storageUnavailableError],
      responses: [
        {
          status: 200,
          description: 'Attachment deleted',
          schema: z.object({ ok: z.literal(true) }),
        },
      ],
    },
  },
}
