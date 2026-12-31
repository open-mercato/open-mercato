import { resolveAttachmentPartition } from '../../../../lib/partitionScope'
import { withAttachmentStorageErrors } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import { assertAttachmentStoragePartitionExists } from '@open-mercato/core/modules/attachments/lib/drivers/storageValidation'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '../../../../lib/access-runner'
import { attachmentAccessErrorResponse } from '../../../../lib/access-errors'
import { NextRequest, NextResponse } from 'next/server'
import sharp, { type ResizeOptions } from 'sharp'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import {
  buildThumbnailCacheKey,
  readThumbnailCache,
  writeThumbnailCache,
} from '@open-mercato/core/modules/attachments/lib/thumbnailCache'
import { canRenderInlineAttachment } from '@open-mercato/core/modules/attachments/lib/security'
import { checkAttachmentAccess, isSuperAdminAuth } from '@open-mercato/core/modules/attachments/lib/access'
import type { EntityManager } from '@mikro-orm/postgresql'
import { attachmentsTag, imageQuerySchema, attachmentErrorSchema } from '../../../openapi'
import {
  MAX_IMAGE_SOURCE_PIXELS,
  validateImageDimensions,
  validateImageMagicBytes,
} from '@open-mercato/core/modules/attachments/lib/imageSafety'
import { StorageDriverFactory } from '../../../../lib/drivers'
import { resolveAttachmentRequestScope } from '@open-mercato/core/modules/attachments/lib/requestScope'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('attachments').child({ component: 'image' })

const attachmentIdSchema = z.string().uuid()

const querySchema = z.object({
  width: z.coerce.number().int().min(1).max(4000).optional(),
  height: z.coerce.number().int().min(1).max(4000).optional(),
  cropType: z.enum(['cover', 'contain']).optional(),
})

export const metadata = {
  GET: { requireAuth: false },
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
  const em = container.resolve('em') as EntityManager
  const storageDriverFactory =
    (container.resolve('storageDriverFactory') as StorageDriverFactory | null) ?? new StorageDriverFactory(em)

  const requestScope = await resolveAttachmentRequestScope(container, auth, req)
  if (requestScope.denied) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  const scopedAuth = auth ? { ...auth, orgId: requestScope.organizationId } : auth
  const findFilter: Record<string, unknown> = { id: parsedId.data }
  if (scopedAuth && !isSuperAdminAuth(scopedAuth)) {
    const scopedBranch: Record<string, unknown> = {}
    if (scopedAuth.tenantId) scopedBranch.tenantId = scopedAuth.tenantId
    if (scopedAuth.orgId) scopedBranch.organizationId = scopedAuth.orgId
    if (Object.keys(scopedBranch).length > 0) {
      findFilter.$or = [scopedBranch, { tenantId: null, organizationId: null }]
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
  if (!partition.isPublic && attachment.tenantId == null && attachment.organizationId == null && scopedAuth && !isSuperAdminAuth(scopedAuth)) {
    return attachmentAccessErrorResponse({ ok: false, status: 403, reason: 'private_global_attachment' })
  }
  const access = await evaluateAttachmentAccess({
    auth: scopedAuth, attachment, partition, requirePrivateReadFeature: true, allowOrganizationLogoRender: true,
    requireParentEntityAccess: !partition.isPublic, action: 'render',
    context: createAttachmentAccessContext(container), em,
  })
  if (!access.ok) return attachmentAccessErrorResponse(access)
  if (!canRenderInlineAttachment(attachment.mimeType)) {
    return NextResponse.json({ error: 'Unsupported media type' }, { status: 400 })
  }

  const driver = await storageDriverFactory.resolveForPartition(attachment.partitionCode, {
    tenantId: attachment.tenantId ?? '',
    organizationId: attachment.organizationId ?? '',
  })
  const cacheKey = buildThumbnailCacheKey(width, height, cropType)
  try {
    let buffer: Buffer | null = null
    if (cacheKey) {
      buffer = await readThumbnailCache(attachment.partitionCode, attachment.id, cacheKey)
    }
    if (!buffer) {
      const { buffer: input } = await driver.read(attachment.partitionCode, attachment.storagePath)
      const magicBytesValidation = validateImageMagicBytes(input, attachment.mimeType)
      if (!magicBytesValidation.ok) {
        return NextResponse.json({ error: magicBytesValidation.error }, { status: magicBytesValidation.status })
      }

      const dimensionsValidation = await validateImageDimensions(input)
      if (!dimensionsValidation.ok) {
        return NextResponse.json({ error: dimensionsValidation.error }, { status: dimensionsValidation.status })
      }

      let transformer = sharp(input, {
        failOn: 'error',
        limitInputPixels: MAX_IMAGE_SOURCE_PIXELS,
      })
      if (width || height) {
        const resizeOptions: ResizeOptions = {
          width: width || undefined,
          height: height || undefined,
          fit: cropType === 'contain' ? 'contain' : 'cover',
        }
        if (cropType === 'contain') {
          resizeOptions.background = { r: 0, g: 0, b: 0, alpha: 0 }
        }
        transformer = transformer.resize(resizeOptions)
      }
      buffer = await transformer.toBuffer()
      if (cacheKey) {
        void writeThumbnailCache(attachment.partitionCode, attachment.id, cacheKey, buffer).catch((cacheError) => {
          logger.error('Thumbnail cache write failed', { err: cacheError })
        })
      }
    }
    if (!buffer) {
      return NextResponse.json({ error: 'Failed to render image' }, { status: 500 })
    }
    const responseBody = new Uint8Array(buffer)

    return new NextResponse(responseBody, {
      headers: {
        'Content-Type': attachment.mimeType || 'image/jpeg',
        'Cache-Control': access.protected ? 'private, no-store' : checkAttachmentAccess(null, attachment, partition).ok ? 'public, max-age=3600' : 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (error) {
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
      description: 'Returns an image attachment with optional on-the-fly resizing and cropping. Resized images are cached for performance. Private partitions require current attachments.view permission in addition to scope and owner policies, before cached images are read. Only works with image MIME types. Path parameter: {id} - Attachment UUID. Query parameters: ?width=N (1-4000 pixels), ?height=N (1-4000 pixels), ?cropType=cover|contain (resize behavior).',
      responses: [
        {
          status: 200,
          description: 'Binary image content (Content-Type: image/jpeg, image/png, etc.)',
          schema: z.any().describe('Binary image content - actual Content-Type header set to image MIME type, not application/json'),
        },
      ],
      errors: [
        { status: 503, description: 'Attachment storage configuration rejected by policy', schema: attachmentErrorSchema },
        { status: 400, description: 'Invalid parameters, missing ID, or non-image attachment', schema: attachmentErrorSchema },
        { status: 401, description: 'Unauthorized - authentication required for private partitions', schema: attachmentErrorSchema },
        { status: 403, description: 'Forbidden - insufficient permissions', schema: attachmentErrorSchema },
        { status: 404, description: 'Image not found', schema: attachmentErrorSchema },
        { status: 500, description: 'Partition misconfigured or image rendering failed', schema: attachmentErrorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: attachmentErrorSchema },
      ],
    },
  },
}
