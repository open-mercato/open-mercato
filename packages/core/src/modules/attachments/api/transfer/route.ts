<<<<<<< HEAD
=======
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { withAttachmentAccessErrors } from '../../lib/access-errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
<<<<<<< HEAD
import { mergeAttachmentMetadata, readAttachmentMetadata } from '../../lib/metadata'
=======
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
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

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const json = await req.json().catch(() => null)
  const parsed = transferSchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
  }
  const { attachmentIds, entityId, fromRecordId, toRecordId } = parsed.data
  const { resolve } = await createRequestContainer()
  const em = resolve('em') as any
  let AttachmentEntity: any
  try {
    const mod = await import('@open-mercato/core/modules/attachments/data/entities')
    AttachmentEntity = mod.Attachment
  } catch {
    return NextResponse.json({ error: 'Attachment model missing' }, { status: 500 })
  }
<<<<<<< HEAD
  const filters: Record<string, unknown> = {
    id: { $in: attachmentIds },
    entityId,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }
  if (fromRecordId) {
    filters.recordId = fromRecordId
  }
  const records = await em.find(AttachmentEntity, filters)
  if (!records.length) {
    return NextResponse.json({ error: 'Attachments not found' }, { status: 404 })
  }
  for (const record of records) {
    const previousRecordId = record.recordId
    record.recordId = toRecordId
    const metadata = readAttachmentMetadata(record.storageMetadata)
    const nextAssignments =
      metadata.assignments?.map((assignment) => {
        const matchesType = assignment.type === entityId
        const matchesRecord = fromRecordId
          ? assignment.id === fromRecordId
          : assignment.id === previousRecordId
        if (matchesType && matchesRecord) {
          return { ...assignment, id: toRecordId }
        }
        return assignment
      }) ?? []
    record.storageMetadata = mergeAttachmentMetadata(record.storageMetadata, { assignments: nextAssignments })
  }
  await em.persist(records).flush()
  return NextResponse.json({ ok: true, updated: records.length })
=======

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
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
}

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
      ],
    },
  },
}
