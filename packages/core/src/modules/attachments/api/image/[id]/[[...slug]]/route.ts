import { resolveAttachmentPartition } from '../../../../lib/partitionScope'
import { withAttachmentStorageErrors } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import {
  assertAttachmentStoragePartitionExists,
  isAttachmentStorageConfigurationError,
} from '@open-mercato/core/modules/attachments/lib/drivers/storageValidation'
import { isStorageDriverError } from '@open-mercato/shared/lib/storage/storage-driver'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '../../../../lib/access-runner'
import { attachmentAccessErrorResponse } from '../../../../lib/access-errors'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { renderImageRendition } from '@open-mercato/core/modules/attachments/lib/imageRendition'
import { canRenderInlineAttachment } from '@open-mercato/core/modules/attachments/lib/security'
import { checkAttachmentAccess, isSuperAdminAuth } from '@open-mercato/core/modules/attachments/lib/access'
import type { EntityManager } from '@mikro-orm/postgresql'
import { attachmentsTag, imageQuerySchema, attachmentErrorSchema } from '../../../openapi'
import { StorageDriverFactory } from '../../../../lib/drivers'
import { resolveAttachmentRequestScope } from '@open-mercato/core/modules/attachments/lib/requestScope'
import {
  bindAttachmentAuthToAuthorizedOrganization,
  buildAttachmentReadOrganizationFilter,
  resolveAttachmentReadOrganizationIds,
} from '../../../../lib/scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { logCrudAccess } from '@open-mercato/shared/lib/crud/factory'
import { ATTACHMENT_AUDIT_RESOURCE_KIND } from '../../../../lib/audit'
import { isIP } from 'node:net'
import {
  checkRateLimit,
  getClientIp,
  rateLimitErrorSchema,
  rateLimitUnavailableResponse,
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { readRateLimitEnabled } from '@open-mercato/shared/lib/ratelimit/config'

const logger = createLogger('attachments').child({ component: 'image' })
const imageRateLimit = { keyPrefix: 'attachments:image', points: 120, duration: 60 }
const anonymousImageRateLimit = { keyPrefix: 'attachments:image:anonymous', points: 600, duration: 60 }

const MISSING_STORAGE_OBJECT_CODES = new Set([
  'ENOENT',
  'NoSuchKey',
  'NotFound',
  'BlobNotFound',
  'object_not_found',
])

function isMissingStorageObjectError(error: unknown): boolean {
  if (isStorageDriverError(error) && error.code === 'object_not_found') return true
  if (!error || typeof error !== 'object') return false
  const candidate = error as {
    code?: unknown
    Code?: unknown
    name?: unknown
    details?: { errorCode?: unknown }
  }
  const values = [candidate.code, candidate.Code, candidate.name, candidate.details?.errorCode]
  return values.some((value) => typeof value === 'string' && MISSING_STORAGE_OBJECT_CODES.has(value))
}

const attachmentIdSchema = z.string().uuid()

const querySchema = z.object({
  width: z.coerce.number().int().min(1).max(4000).optional(),
  height: z.coerce.number().int().min(1).max(4000).optional(),
  cropType: z.enum(['cover', 'contain']).optional(),
})

export const metadata = {
  GET: { requireAuth: false },
}

async function checkImageRequestBudget(
  req: NextRequest,
  auth: AuthContext,
  container: Awaited<ReturnType<typeof createRequestContainer>>,
) {
  if (!readRateLimitEnabled()) return null
  const rateLimiter = container.resolve<RateLimiterService>('rateLimiterService', { allowUnregistered: true })
  if (!rateLimiter) {
    const { t } = await resolveTranslations()
    return rateLimitUnavailableResponse(t(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK))
  }

  const ip = getClientIp(req, rateLimiter.trustProxyDepth)
  const principal = auth?.sub || auth?.userId
  const clientKey = principal
    ? `principal:${auth?.tenantId ?? ''}:${principal}`
    : ip && isIP(ip) ? `ip:${ip}` : null
  const response = await checkRateLimit(
    rateLimiter,
    clientKey ? imageRateLimit : anonymousImageRateLimit,
    clientKey ?? 'anonymous',
    RATE_LIMIT_ERROR_FALLBACK,
    { failClosed: true, unavailableMessage: RATE_LIMIT_UNAVAILABLE_FALLBACK },
  )
  if (!response) return null
  const { t } = await resolveTranslations()
  const message = response.status === 503
    ? t(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)
    : t(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return NextResponse.json({ error: message }, { status: response.status, headers })
}

async function readAttachmentImage(
  req: NextRequest,
  context: { params: Promise<{ id: string; slug?: string[] | undefined }> }
) {
  const { id } = await context.params
  if (!id) {
    return NextResponse.json({ error: 'Attachment id is required' }, { status: 400 })
  }
  const parsedId = attachmentIdSchema.safeParse(id)
  if (!parsedId.success) {
    return NextResponse.json({ error: 'Invalid attachment id' }, { status: 400 })
  }
  const parsedQuery = querySchema.safeParse(
    Object.fromEntries(new URL(req.url).searchParams.entries())
  )
  if (!parsedQuery.success) {
    return NextResponse.json({ error: 'Invalid size parameters' }, { status: 400 })
  }
  const { width, height, cropType } = parsedQuery.data

  const auth = await getAuthFromRequest(req)
  const container = await createRequestContainer()
  const rejection = await checkImageRequestBudget(req, auth, container)
  if (rejection) return rejection

  const em = container.resolve('em') as EntityManager
  const storageDriverFactory =
    (container.resolve('storageDriverFactory') as StorageDriverFactory | null) ?? new StorageDriverFactory(em)

  const requestScope = await resolveAttachmentRequestScope(container, auth, req)
  if (requestScope.denied) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const readOrgIds = resolveAttachmentReadOrganizationIds(requestScope, auth)
  if (auth && !isSuperAdminAuth(auth) && Array.isArray(readOrgIds) && readOrgIds.length === 0) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const findFilter: Record<string, unknown> = { id: parsedId.data }
  if (auth && !isSuperAdminAuth(auth)) {
    if (auth.tenantId) {
      findFilter.$or = [
        { tenantId: auth.tenantId, ...buildAttachmentReadOrganizationFilter(readOrgIds) },
        { tenantId: null, organizationId: null },
      ]
    } else {
      findFilter.tenantId = null
      findFilter.organizationId = null
    }
  }
  const attachment = await em.findOne(Attachment, findFilter)
  if (!attachment) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const partition = await resolveAttachmentPartition(em, attachment.partitionCode, attachment)
  assertAttachmentStoragePartitionExists(Boolean(partition))
  if (!partition) {
    return NextResponse.json({ error: 'Partition misconfigured' }, { status: 500 })
  }
  const scopedAuth = bindAttachmentAuthToAuthorizedOrganization(auth, requestScope, attachment)
  const access = await evaluateAttachmentAccess({
    auth: scopedAuth, attachment, partition, requirePrivateReadFeature: true, allowOrganizationLogoRender: true,
    requireParentEntityAccess: !partition.isPublic, action: 'render',
    context: createAttachmentAccessContext(container), em,
  })
  if (!access.ok) return attachmentAccessErrorResponse(access)
  if (!canRenderInlineAttachment(attachment.mimeType)) {
    return NextResponse.json({ error: 'Unsupported media type' }, { status: 400 })
  }

  const storageScope = {
    tenantId: attachment.tenantId ?? '',
    organizationId: attachment.organizationId ?? '',
  }
  const driver = typeof storageDriverFactory.resolveForAttachmentRecord === 'function'
    ? await storageDriverFactory.resolveForAttachmentRecord(
        { partitionCode: attachment.partitionCode, storageDriver: attachment.storageDriver },
        storageScope,
      )
    : await storageDriverFactory.resolveForPartition(attachment.partitionCode, storageScope)
  try {
    const rendition = await renderImageRendition({
      attachment,
      readSource: async () => (await driver.read(attachment.partitionCode, attachment.storagePath)).buffer,
      size: { width, height, cropType },
    })
    if (!rendition.ok) {
      const error = 'reason' in rendition
        ? (await resolveTranslations()).t('attachments.errors.imageDecodeFailed', 'Image could not be rendered')
        : rendition.error
      return NextResponse.json({ error }, { status: rendition.status })
    }
    // Deliberate thumbnail policy (#14672): skip access logging for resized
    // thumbnail renditions (width/height specified) and public partitions to
    // avoid noisy log spam on library/gallery page views (listing endpoints
    // already record `read:list`). Authenticated full-resolution unresized reads
    // of private images are logged so they cannot bypass the file download trail.
    const isResizedThumbnail = width !== undefined || height !== undefined
    if (!isResizedThumbnail && !partition.isPublic) {
      await logCrudAccess({
        container,
        auth: scopedAuth,
        request: req,
        items: [attachment],
        idField: 'id',
        resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
        organizationId: attachment.organizationId ?? scopedAuth?.orgId ?? null,
        tenantId: attachment.tenantId ?? scopedAuth?.tenantId ?? null,
        query: { id: attachment.id },
        accessType: 'read:item',
        fields: ['id', 'fileName', 'mimeType', 'fileSize', 'partitionCode', 'entityId', 'recordId'],
      })
    }

    const responseBody = new Uint8Array(rendition.buffer)

    return new NextResponse(responseBody, {
      headers: {
        'Content-Type': attachment.mimeType || 'image/jpeg',
        'Cache-Control': access.protected ? 'private, no-store' : checkAttachmentAccess(null, attachment, partition).ok ? 'public, max-age=3600' : 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (error) {
    if (isAttachmentStorageConfigurationError(error)) throw error
    if (isMissingStorageObjectError(error)) {
      logger.warn('Attachment image missing from storage', {
        attachmentId: attachment.id,
        partitionCode: attachment.partitionCode,
        storagePath: attachment.storagePath,
        err: error,
      })
      return NextResponse.json({ error: 'File not available', code: 'STORAGE_FILE_MISSING' }, { status: 404 })
    }
    logger.error('Image read failed', { err: error })
    return NextResponse.json({ error: 'Failed to render image' }, { status: 500 })
  }
}

export const GET = withAttachmentStorageErrors(readAttachmentImage)

export const openApi: OpenApiRouteDoc = {
  tag: attachmentsTag,
  summary: 'Serve resized images',
  methods: {
    GET: {
      summary: 'Serve image with optional resizing',
      description: 'Returns an image attachment with optional on-the-fly resizing and cropping. Resized images are cached for performance. Private partitions require current attachments.view permission in addition to scope and owner policies, before cached images are read. Resized thumbnails (width/height specified) and public images intentionally skip access-log writes to avoid per-page thumbnail noise, while authenticated unresized private image reads are logged. Only works with image MIME types. Path parameter: {id} - Attachment UUID. Query parameters: ?width=N (1-4000 pixels), ?height=N (1-4000 pixels), ?cropType=cover|contain (resize behavior).',
      responses: [
        {
          status: 200,
          description: 'Binary image content (Content-Type: image/jpeg, image/png, etc.)',
          schema: z.any().describe('Binary image content - actual Content-Type header set to image MIME type, not application/json'),
        },
      ],
      errors: [
        { status: 503, description: 'Attachment storage configuration rejected by policy or request budget unavailable', schema: attachmentErrorSchema },
        { status: 400, description: 'Invalid parameters, missing ID, or non-image attachment', schema: attachmentErrorSchema },
        { status: 401, description: 'Unauthorized - authentication required for private partitions', schema: attachmentErrorSchema },
        { status: 403, description: 'Forbidden - insufficient permissions', schema: attachmentErrorSchema },
        { status: 404, description: 'Image not found', schema: attachmentErrorSchema },
        { status: 422, description: 'Stored image cannot be decoded', schema: attachmentErrorSchema },
        { status: 429, description: 'Image request budget exceeded', schema: rateLimitErrorSchema },
        { status: 500, description: 'Partition misconfigured or image rendering failed', schema: attachmentErrorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: attachmentErrorSchema },
      ],
    },
  },
}
