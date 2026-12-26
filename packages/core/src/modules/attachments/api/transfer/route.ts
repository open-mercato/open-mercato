import { attachmentCustomerReferences, collectAttachmentCustomerReferences, customerReferenceKey, lockCustomerReferences } from '../../lib/customerReferenceGuard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Attachment } from '../../data/entities'
import { createAttachmentAccessContext } from '../../lib/access-runner'
import { assertAttachmentOwnerAccess } from '../../lib/access-query'
import { withAttachmentAccessErrors, throwAttachmentAccessError } from '../../lib/access-errors'
import { prepareAttachmentMutation } from '../../lib/access-mutation'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { mergeAttachmentMetadata, readAttachmentMetadata } from '../../lib/metadata'
import { collectAttachmentDealIds, lockLiveAttachmentDealReferences } from '../../lib/dealReferenceGuard'
import { ATTACHMENT_TRANSFER_MAX_IDS } from '../../lib/transferLimits'
import {
  attachmentsTag,
  transferAttachmentsRequestSchema,
  transferAttachmentsResponseSchema,
  attachmentErrorSchema,
} from '../openapi'

const transferSchema = z.object({
  entityId: z.string().min(1),
  attachmentIds: z.array(z.string().uuid()).min(1).max(ATTACHMENT_TRANSFER_MAX_IDS),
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
  const scopedAuth = { ...auth, orgId: organizationId }
  const em = container.resolve<EntityManager>('em')
  const guard = await prepareAttachmentMutation({ container, req, auth, organizationId, operation: 'update', payload: parsed.data })
  const effective = transferSchema.safeParse(guard.modifiedPayload ?? parsed.data)
  if (!effective.success) return throwAttachmentAccessError(403)
  const { attachmentIds, entityId, fromRecordId } = effective.data
  const filters: Record<string, unknown> = {
    id: { $in: [...new Set(attachmentIds)].sort((left, right) => left < right ? -1 : left > right ? 1 : 0) }, entityId,
    tenantId: auth.tenantId, organizationId,
    ...(fromRecordId ? { recordId: fromRecordId } : {}),
  }
  const accessContext = createAttachmentAccessContext(container)
  const dealScope = { tenantId: auth.tenantId, organizationId }
  const outcome = await em.transactional(async (tx) => {
    const candidates = await findWithDecryption(tx, Attachment, filters, { refresh: true }, dealScope)
    const customerKeys = new Map(candidates.map((record) => [record.id, customerReferenceKey(attachmentCustomerReferences(record))]))
    await lockCustomerReferences(tx, [...candidates.flatMap(attachmentCustomerReferences), ...collectAttachmentCustomerReferences({ entityId, recordId: effective.data.toRecordId })], dealScope)
    await lockLiveAttachmentDealReferences(
      tx,
      collectAttachmentDealIds({ entityId, recordId: effective.data.toRecordId }),
      dealScope,
    )
    const records = await findWithDecryption(tx, Attachment, filters, {
      orderBy: { id: 'asc' }, lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
    }, { tenantId: auth.tenantId, organizationId })
    if (records.length !== new Set(attachmentIds).size) return throwAttachmentAccessError(404)
    const changes = []
    for (const record of records) {
      if (customerKeys.get(record.id) !== customerReferenceKey(attachmentCustomerReferences(record))) return throwAttachmentAccessError(409)
      const recordPayload = { ...effective.data, attachmentIds: [record.id] }
      const recordGuard = await prepareAttachmentMutation({
        container, req, auth, organizationId, recordId: record.id, operation: 'update', payload: recordPayload,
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
      if (destinationId !== effective.data.toRecordId && collectAttachmentCustomerReferences({ entityId, recordId: destinationId }).length) return throwAttachmentAccessError(409)
      await lockLiveAttachmentDealReferences(
        tx,
        collectAttachmentDealIds({ entityId: record.entityId, recordId: destinationId }),
        dealScope,
      )
      const metadata = readAttachmentMetadata(record.storageMetadata)
      const assignments = metadata.assignments?.map((assignment) => (
        assignment.type === entityId && assignment.id === (fromRecordId ?? record.recordId)
          ? { ...assignment, id: destinationId } : assignment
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
    return { updated: records.length, guards: changes.map((change) => change.guard) }
  })
  await guard.runAfterSuccess()
  for (const recordGuard of outcome.guards) await recordGuard.runAfterSuccess()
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
