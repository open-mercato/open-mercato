<<<<<<< HEAD
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Attachment } from '../../data/entities'
import { createAttachmentAccessContext } from '../../lib/access-runner'
import { assertAttachmentOwnerAccess } from '../../lib/access-query'
import { withAttachmentAccessErrors, throwAttachmentAccessError } from '../../lib/access-errors'
import { prepareAttachmentMutation } from '../../lib/access-mutation'
=======
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { withAttachmentAccessErrors } from '../../lib/access-errors'
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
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
<<<<<<< HEAD
  const em = container.resolve<EntityManager>('em')
  const guard = await prepareAttachmentMutation({ container, req, auth, operation: 'update', payload: parsed.data })
  const effective = transferSchema.safeParse(guard.modifiedPayload ?? parsed.data)
  if (!effective.success) return throwAttachmentAccessError(403)
  const { attachmentIds, entityId, fromRecordId } = effective.data
  const filters: Record<string, unknown> = {
    id: { $in: [...new Set(attachmentIds)].sort((left, right) => left < right ? -1 : left > right ? 1 : 0) }, entityId,
    tenantId: auth.tenantId, organizationId: auth.orgId,
    ...(fromRecordId ? { recordId: fromRecordId } : {}),
  }
  const accessContext = createAttachmentAccessContext(container)
  const outcome = await em.transactional(async (tx) => {
    const records = await findWithDecryption(tx, Attachment, filters, {
      orderBy: { id: 'asc' }, lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
    }, { tenantId: auth.tenantId, organizationId: auth.orgId })
    if (records.length !== new Set(attachmentIds).size) return throwAttachmentAccessError(404)
    const changes = []
    for (const record of records) {
      const recordPayload = { ...effective.data, attachmentIds: [record.id] }
      const recordGuard = await prepareAttachmentMutation({
        container, req, auth, recordId: record.id, operation: 'update', payload: recordPayload,
      })
      const recordEffective = transferSchema.safeParse(recordGuard.modifiedPayload ?? recordPayload)
      if (!recordEffective.success
        || recordEffective.data.attachmentIds.length !== 1
        || recordEffective.data.attachmentIds[0] !== record.id
        || recordEffective.data.entityId !== record.entityId
        || (recordEffective.data.fromRecordId && recordEffective.data.fromRecordId !== record.recordId)) {
        return throwAttachmentAccessError(403)
      }
      const destinationId = recordEffective.data.toRecordId
      const metadata = readAttachmentMetadata(record.storageMetadata)
      const assignments = metadata.assignments?.map((assignment) => (
        assignment.type === entityId && assignment.id === (fromRecordId ?? record.recordId)
          ? { ...assignment, id: destinationId } : assignment
      )) ?? []
      const storageMetadata = mergeAttachmentMetadata(record.storageMetadata, { assignments })
      await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth, attachment: record, action: 'reassign', persistProtection: true })
      await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth, attachment: { ...record, recordId: destinationId, storageMetadata }, action: 'reassign' })
      changes.push({ record, storageMetadata, destinationId, guard: recordGuard })
    }
    for (const { record, storageMetadata, destinationId } of changes) {
      record.recordId = destinationId
      record.storageMetadata = storageMetadata
    }
    await tx.flush()
    return { updated: records.length, guards: changes.map((change) => change.guard) }
=======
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
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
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
