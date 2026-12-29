import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { withAttachmentAccessErrors } from '../../lib/access-errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
<<<<<<< HEAD
import { mergeAttachmentMetadata, readAttachmentMetadata } from '../../lib/metadata'
=======
import { ATTACHMENT_TRANSFER_MAX_IDS } from '../../lib/transferLimits'
import { buildAttachmentCommandContext, executeAttachmentCommand } from '../../lib/audit'
import {
  TRANSFER_ATTACHMENTS_COMMAND_ID,
  transferAttachmentsCommand,
} from '../../commands/attachments'
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
import {
  attachmentsTag,
  transferAttachmentsRequestSchema,
  transferAttachmentsResponseSchema,
  attachmentErrorSchema,
} from '../openapi'

const transferSchema = z.object({
  entityId: z.string().min(1),
  attachmentIds: z.array(z.string().uuid()).min(1),
  fromRecordId: z.string().min(1).optional(),
  toRecordId: z.string().min(1),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['attachments.manage'] },
}

async function transferAttachments(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const json = await readJsonSafe(req, null)
  const parsed = transferSchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
  }
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const outcome = await executeAttachmentCommand({
    commandId: TRANSFER_ATTACHMENTS_COMMAND_ID,
    handler: transferAttachmentsCommand,
    input: {
      tenantId: auth.tenantId,
      organizationId,
      entityId: parsed.data.entityId,
      attachmentIds: parsed.data.attachmentIds,
      ...(parsed.data.fromRecordId !== undefined ? { fromRecordId: parsed.data.fromRecordId } : {}),
      toRecordId: parsed.data.toRecordId,
    },
    ctx: buildAttachmentCommandContext({
      container,
      auth,
      organizationId,
      request: req,
    }),
    flushDataEngineOnDirectFallback: false,
  })

  return NextResponse.json({ ok: true, updated: outcome.updated })
}

export const POST = withAttachmentAccessErrors(transferAttachments)

export const openApi: OpenApiRouteDoc = {
  tag: attachmentsTag,
  summary: 'Transfer attachments between records',
  methods: {
    POST: {
      summary: 'Transfer attachments to different record',
      description: 'Transfers one or more attachments from one record to another within the same entity type. Updates attachment assignments and metadata to reflect the new record.',
      requestBody: {
        contentType: 'application/json',
        schema: transferAttachmentsRequestSchema,
      },
      responses: [
        { status: 200, description: 'Attachments transferred successfully', schema: transferAttachmentsResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: attachmentErrorSchema },
        { status: 401, description: 'Unauthorized', schema: attachmentErrorSchema },
        { status: 404, description: 'Attachments not found', schema: attachmentErrorSchema },
        { status: 500, description: 'Attachment model missing', schema: attachmentErrorSchema },
        { status: 403, description: 'Owner policy denies access', schema: attachmentErrorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: attachmentErrorSchema },
      ],
    },
  },
}
