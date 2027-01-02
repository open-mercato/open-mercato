import { attachmentPartitionVisibility } from '../lib/partitionScope'
import { attachmentErrorSchema } from './openapi'
import { withAttachmentStorageErrors } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import { createAttachmentAccessContext } from '../lib/access-runner'
import { requiresAttachmentAccessScan, scanAuthorizedAttachments } from '../lib/access-query'
import { authorizeAttachmentParentEntityRequest } from '../lib/parent-entity-access'
import { attachmentAccessErrorBody, withAttachmentAccessErrors } from '../lib/access-errors'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { buildAttachmentImageUrl, slugifyAttachmentFileName } from '../lib/imageUrls'
import { sanitizePartitionCode } from '../lib/partitions'
import { Attachment, AttachmentPartition } from '../data/entities'
import { isSuperAdminAuth } from '../lib/access'
import { resolveAttachmentRequestScope } from '../lib/requestScope'
import {
  bindAttachmentAuthToAuthorizedOrganization,
  buildAttachmentReadOrganizationFilter,
  resolveAttachmentReadOrganizationIds,
} from '../lib/scope'
import {
  normalizeAttachmentAssignments,
  normalizeAttachmentTags,
  readAttachmentMetadata,
  type AttachmentAssignment,
} from '../lib/metadata'
import type { EntityManager } from '@mikro-orm/postgresql'
import { splitCustomFieldPayload } from '@open-mercato/shared/lib/crud/custom-fields'
import { logCrudAccess } from '@open-mercato/shared/lib/crud/factory'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { canRenderInlineAttachment } from '../lib/security'
import {
  isMultipartUploadLimitError,
  isMultipartRequestWithinUploadLimit,
  parseMultipartFormDataWithinUploadLimit,
} from '../lib/upload-limits'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveAttachmentsUploadRateLimitConfig } from '../lib/ocrLimits'
import { checkRateLimit, RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_ERROR_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import {
  ATTACHMENT_AUDIT_RESOURCE_KIND,
  buildAttachmentCommandContext,
  executeAttachmentCommand,
} from '../lib/audit'
import {
  CREATE_ATTACHMENT_COMMAND_ID,
  DELETE_ATTACHMENT_COMMAND_ID,
  createAttachmentCommand,
  deleteAttachmentCommand,
} from '../commands/attachments'

const logger = createLogger('attachments')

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
  const readOrgIds = resolveAttachmentReadOrganizationIds(requestScope, auth)
  if (Array.isArray(readOrgIds) && readOrgIds.length === 0) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  const scopedAuth = { ...auth, orgId }
  const parentAccess = await authorizeAttachmentParentEntityRequest({
    container,
    em,
    auth: scopedAuth,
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
  const superAdmin = isSuperAdminAuth(auth)
  const filter: Record<string, unknown> = {
    entityId,
    recordId,
    tenantId: auth.tenantId!,
    ...buildAttachmentReadOrganizationFilter(readOrgIds, { isSuperAdmin: superAdmin }),
  }
  const orderBy: Record<string, 'ASC' | 'DESC'> = { createdAt: 'DESC', id: 'DESC' }
  const usePaging = typeof page === 'number' && typeof pageSize === 'number'
  const currentPage = usePaging ? Math.max(1, page) : null
  const currentPageSize = usePaging ? pageSize : null
  const pageOffset = usePaging ? (currentPage! - 1) * currentPageSize! : undefined
  const multiOrgRead = readOrgIds === null || readOrgIds.length > 1
  const scope = { tenantId: auth.tenantId ?? null, organizationId: multiOrgRead ? null : (readOrgIds[0] ?? orgId ?? null) }
  const partitions = await em.find(AttachmentPartition, attachmentPartitionVisibility(scope, multiOrgRead || !orgId))
  const protectedScan = requiresAttachmentAccessScan(partitions)
  const needsRowScan = protectedScan || (multiOrgRead && !superAdmin)
  let items: Attachment[]
  let total: number | null
  if (needsRowScan) {
    const scanned = await scanAuthorizedAttachments({
      auth: scopedAuth,
      context: createAttachmentAccessContext(container),
      partitions,
      offset: pageOffset,
      limit: currentPageSize ?? ATTACHMENT_LIST_MAX_PAGE_SIZE,
      resolveAuthForAttachment: (attachment) =>
        bindAttachmentAuthToAuthorizedOrganization(auth, requestScope, attachment),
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
  const responseItems = items.map((attachment) => {
    const metadata = readAttachmentMetadata(attachment.storageMetadata)
    return {
      id: attachment.id,
      url: attachment.url,
      fileName: attachment.fileName,
      fileSize: attachment.fileSize,
      createdAt: attachment.createdAt,
      mimeType: attachment.mimeType ?? null,
      partitionCode: attachment.partitionCode,
      content: attachment.content ?? null,
      thumbnailUrl: canRenderInlineAttachment(attachment.mimeType)
        ? buildAttachmentImageUrl(attachment.id, {
            width: 320,
            height: 320,
            slug: slugifyAttachmentFileName(attachment.fileName),
          })
        : undefined,
      tags: metadata.tags ?? [],
      assignments: metadata.assignments ?? [],
    }
  })

  const distinctItemOrgIds = Array.from(
    new Set(
      items
        .map((item) => item.organizationId ?? null)
        .filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  )
  const auditOrganizationId = multiOrgRead
    ? (distinctItemOrgIds.length === 1 ? distinctItemOrgIds[0] : null)
    : (orgId ?? null)
  const auditAuth = multiOrgRead ? { ...auth, orgId: auditOrganizationId } : scopedAuth

  await logCrudAccess({
    container,
    auth: auditAuth,
    request: req,
    items: responseItems,
    idField: 'id',
    resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
    organizationId: auditOrganizationId,
    tenantId: auth.tenantId,
    query: parsedQuery.data,
    accessType: 'read:list',
    fields: ['id', 'fileName', 'fileSize', 'mimeType', 'partitionCode', 'tags', 'assignments', 'content'],
  })

  return NextResponse.json({
    items: responseItems,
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

  const uploadScope = await resolveAttachmentRequestScope(container, auth, req)
  if (uploadScope.denied) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const orgId = uploadScope.organizationId
  if (!orgId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const buf = Buffer.from(await file.arrayBuffer())
  const result = await executeAttachmentCommand({
    commandId: CREATE_ATTACHMENT_COMMAND_ID,
    handler: createAttachmentCommand,
    input: {
      tenantId,
      organizationId: orgId,
      entityId,
      recordId,
      fieldKey: fieldKey || undefined,
      fileName: file.name,
      fileSize: file.size,
      declaredMimeType: (file as { type?: string }).type ?? null,
      buffer: buf,
      partitionOverride,
      tags,
      assignmentsFromForm,
      customFieldValues,
    },
    ctx: buildAttachmentCommandContext({
      container,
      auth,
      organizationId: orgId,
      request: req,
    }),
  })

  return NextResponse.json({
    ok: true,
    item: result.item,
  })
}

async function deleteAttachment(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || (!auth.orgId && !auth.isSuperAdmin)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const url = new URL(req.url)
  const id = url.searchParams.get('id') || ''
  if (!id) return NextResponse.json({ error: 'Attachment id is required' }, { status: 400 })
  const container = await createRequestContainer()
  // Resolve the currently selected organization (#3765) so a multi-org admin who
  // switched the header org deletes within that org, not their pinned home org.
  // A superadmin browsing with "All organizations" selected has no concrete org,
  // so resolution returns null and the delete falls back to a tenant-only scope
  // (#3764) — letting them remove any attachment in the tenant.
  const deleteScope = await resolveAttachmentRequestScope(container, auth, req)
  if (deleteScope.denied) return NextResponse.json({ error: 'Attachment not found' }, { status: 404 })
  const orgId = deleteScope.organizationId

  await executeAttachmentCommand({
    commandId: DELETE_ATTACHMENT_COMMAND_ID,
    handler: deleteAttachmentCommand,
    input: {
      attachmentId: id,
      tenantId: auth.tenantId,
      organizationId: orgId,
      clearThumbnailCache: true,
    },
    ctx: buildAttachmentCommandContext({
      container,
      auth,
      organizationId: orgId,
      request: req,
    }),
  })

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
