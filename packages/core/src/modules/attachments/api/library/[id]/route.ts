import { resolveAttachmentPartition } from '../../../lib/partitionScope'
import { withAttachmentStorageErrors } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createAttachmentAccessContext } from '../../../lib/access-runner'
import { assertAttachmentOwnerAccess } from '../../../lib/access-query'
import { withAttachmentAccessErrors } from '../../../lib/access-errors'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Attachment } from '../../../data/entities'
<<<<<<< HEAD
import {
  mergeAttachmentMetadata,
  normalizeAttachmentAssignments,
  normalizeAttachmentTags,
  readAttachmentMetadata,
} from '../../../lib/metadata'
import type { StorageDriverFactory } from '../../../lib/drivers'
import { lockAttachmentStorageReferences, resolveAttachmentStorageRelease } from '../../../lib/storageReferences'
import { enqueuePurgedSectionSearchDelete, purgeDocumentStructure } from '../../../lib/documentStructure/purge'
=======
import { readAttachmentMetadata } from '../../../lib/metadata'
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
import { splitCustomFieldPayload, loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { logCrudAccess } from '@open-mercato/shared/lib/crud/factory'
import { normalizeCustomFieldResponse } from '@open-mercato/shared/lib/custom-fields/normalize'
import { E } from '#generated/entities.ids.generated'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { applyAssignmentEnrichments, resolveAssignmentEnrichments } from '../../../lib/assignmentDetails'
import {
  ATTACHMENT_AUDIT_RESOURCE_KIND,
  buildAttachmentCommandContext,
  executeAttachmentCommand,
} from '../../../lib/audit'
import {
  DELETE_ATTACHMENT_COMMAND_ID,
  UPDATE_ATTACHMENT_COMMAND_ID,
  deleteAttachmentCommand,
  updateAttachmentCommand,
} from '../../../commands/attachments'
import {
  attachmentsTag,
  attachmentDetailResponseSchema,
  attachmentErrorSchema,
} from '../../openapi'

const updateSchema = z.object({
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

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['attachments.view'] },
  PATCH: { requireAuth: true, requireFeatures: ['attachments.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['attachments.manage'] },
}

type RouteParams = { id: string }
type RouteContext = { params: Promise<RouteParams> }

async function resolveAttachmentId(ctx: RouteContext): Promise<string | null> {
  const params = ctx?.params
  try {
    const { id } = await params
    if (typeof id === 'string' && id.trim().length) {
      return id
    }
    return null
  } catch {
    return null
  }
}

async function getAttachment(req: NextRequest, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || (!auth.orgId && !auth.isSuperAdmin)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const attachmentId = await resolveAttachmentId(ctx)
  if (!attachmentId) {
    return NextResponse.json({ error: 'Attachment id is required' }, { status: 400 })
  }
  const container = await createRequestContainer()
  const { resolve } = container
  const em = resolve('em') as EntityManager
  let queryEngine: QueryEngine | null = null
  try {
    queryEngine = resolve('queryEngine') as QueryEngine
  } catch {
    queryEngine = null
  }
  const findFilter: Record<string, unknown> = {
    id: attachmentId,
    tenantId: auth.tenantId,
  }
  if (auth.orgId) {
    findFilter.organizationId = auth.orgId
  }
  const record = await em.findOne(Attachment, findFilter)
  if (!record) {
    return NextResponse.json({ error: 'Attachment not found' }, { status: 404 })
  }
  await assertAttachmentOwnerAccess({ em, context: createAttachmentAccessContext(container), auth, attachment: record, action: 'metadata' })
  const metadata = readAttachmentMetadata(record.storageMetadata)
  const partition = record.partitionCode
    ? await resolveAttachmentPartition(em, record.partitionCode, record)
    : null
  const customFieldValues = await loadCustomFieldValues({
    em,
    entityId: E.attachments.attachment,
    recordIds: [record.id],
    tenantIdByRecord: { [record.id]: record.tenantId ?? auth.tenantId ?? null },
    organizationIdByRecord: { [record.id]: record.organizationId ?? auth.orgId ?? null },
    tenantFallbacks: [auth.tenantId ?? null].filter((value): value is string => !!value),
  })
  const customFields = normalizeCustomFieldResponse(customFieldValues[record.id])
  const assignments = metadata.assignments ?? []
  const enrichments = await resolveAssignmentEnrichments(assignments, {
    queryEngine,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  })
  const enrichedAssignments = applyAssignmentEnrichments(assignments, enrichments)
  const item = {
    id: record.id,
    fileName: record.fileName,
    fileSize: record.fileSize,
    mimeType: record.mimeType,
    partitionCode: record.partitionCode,
    partitionTitle: partition?.title ?? null,
    tags: metadata.tags ?? [],
    assignments: enrichedAssignments,
    content: record.content && record.content.trim() ? record.content : null,
    customFields,
  }

  await logCrudAccess({
    container,
    auth: scopedAuth,
    request: req,
    items: [item],
    idField: 'id',
    resourceKind: ATTACHMENT_AUDIT_RESOURCE_KIND,
    organizationId: record.organizationId ?? organizationId ?? null,
    tenantId: record.tenantId ?? auth.tenantId ?? null,
    query: { id: record.id },
    accessType: 'read:item',
    fields: ['id', 'fileName', 'fileSize', 'mimeType', 'partitionCode', 'tags', 'assignments', 'content', 'customFields'],
  })

  return NextResponse.json({ item }, { headers: { 'Cache-Control': 'private, no-store' } })
}

export const GET = withAttachmentAccessErrors(getAttachment)

async function updateAttachment(req: NextRequest, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const attachmentId = await resolveAttachmentId(ctx)
  if (!attachmentId) {
    return NextResponse.json({ error: 'Attachment id is required' }, { status: 400 })
  }
  const rawBody = await readJsonSafe(req, null)
  const { base, custom } = splitCustomFieldPayload(rawBody)
  const parsed = updateSchema.safeParse(base)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
  }
  const container = await createRequestContainer()
  const { resolve } = container
  let queryEngine: QueryEngine | null = null
  try {
    queryEngine = resolve('queryEngine') as QueryEngine
  } catch {
    queryEngine = null
  }
<<<<<<< HEAD
  const dataEngine = resolve('dataEngine') as DataEngine
  const patchFilter: Record<string, unknown> = {
    id: attachmentId,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }
  const accessContext = createAttachmentAccessContext(container)
  const outcome = await em.transactional(async (tx) => {
    const record = await findOneWithDecryption(tx, Attachment, patchFilter, {
      lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
    }, { tenantId: auth.tenantId, organizationId: auth.orgId })
    if (!record) return throwAttachmentAccessError(404)
    const guard = await prepareAttachmentMutation({
      container, req, auth, recordId: record.id, operation: 'update',
      payload: { ...parsed.data, customFields: custom },
    })
    const effective = splitCustomFieldPayload(guard.modifiedPayload ?? { ...parsed.data, customFields: custom })
    const effectiveParsed = updateSchema.safeParse(effective.base)
    if (!effectiveParsed.success) return throwAttachmentAccessError(403)
    const patch: Record<string, unknown> = {}
    if (effectiveParsed.data.tags) patch.tags = normalizeAttachmentTags(effectiveParsed.data.tags)
    if (effectiveParsed.data.assignments) patch.assignments = normalizeAttachmentAssignments(effectiveParsed.data.assignments)
    const nextMetadata = mergeAttachmentMetadata(record.storageMetadata, patch)
    await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth, attachment: record, action: 'reassign', persistProtection: true })
    await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth, attachment: { ...record, storageMetadata: nextMetadata }, action: 'reassign' })
    await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth, attachment: { ...record, storageMetadata: nextMetadata }, action: 'metadata' })
    record.storageMetadata = nextMetadata
    await tx.flush()
    if (dataEngine && Object.keys(effective.custom).length) {
      await setCustomFieldsIfAny({ dataEngine, entityId: E.attachments.attachment, recordId: record.id,
        tenantId: record.tenantId ?? auth.tenantId, organizationId: record.organizationId ?? auth.orgId,
        values: effective.custom,
      })
    }
    return { record, custom: effective.custom, guard }
=======

  const result = await executeAttachmentCommand({
    commandId: UPDATE_ATTACHMENT_COMMAND_ID,
    handler: updateAttachmentCommand,
    input: {
      attachmentId,
      tenantId: auth.tenantId,
      organizationId,
      ...(parsed.data.tags !== undefined ? { tags: parsed.data.tags } : {}),
      ...(parsed.data.assignments !== undefined ? { assignments: parsed.data.assignments } : {}),
      customFields: custom,
    },
    ctx: buildAttachmentCommandContext({
      container,
      auth,
      organizationId,
      request: req,
    }),
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
  })

<<<<<<< HEAD
  if (dataEngine) {
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId ?? auth.orgId ?? null,
        tenantId: record.tenantId ?? auth.tenantId ?? null,
      },
      events: attachmentCrudEvents,
      indexer: attachmentCrudIndexer,
    })
    await dataEngine.flushOrmEntityChanges()
  }

  const metadata = readAttachmentMetadata(record.storageMetadata)
  const assignments = metadata.assignments ?? []
  const enrichments = await resolveAssignmentEnrichments(assignments, {
=======
  const enrichments = await resolveAssignmentEnrichments(result.assignments, {
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
    queryEngine,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  })
  const enrichedAssignments = applyAssignmentEnrichments(result.assignments, enrichments)
  return NextResponse.json({
    ok: true,
    item: {
      id: result.attachmentId,
      tags: result.tags,
      assignments: enrichedAssignments,
      customFields: normalizeCustomFieldResponse(result.customFields ?? null),
    },
  })
}

async function deleteAttachment(req: NextRequest, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const attachmentId = await resolveAttachmentId(ctx)
  if (!attachmentId) {
    return NextResponse.json({ error: 'Attachment id is required' }, { status: 400 })
  }
  const container = await createRequestContainer()
<<<<<<< HEAD
  const { resolve } = container
  const em = resolve('em') as EntityManager
  const dataEngine = resolve('dataEngine') as DataEngine
  const storageDriverFactory = resolve('storageDriverFactory') as StorageDriverFactory
  const deleteFilter: Record<string, unknown> = {
    id: attachmentId,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }
  if (getAttachmentStoragePolicy() === 'strict') {
    const preflightRecord = await findOneWithDecryption(em, Attachment, deleteFilter, undefined, {
      tenantId: auth.tenantId, organizationId: auth.orgId,
    })
    if (!preflightRecord) return throwAttachmentAccessError(404)
    await assertAttachmentOwnerAccess({ em, context: createAttachmentAccessContext(container), auth, attachment: preflightRecord, action: 'delete' })
    await storageDriverFactory.resolveForPartition(preflightRecord.partitionCode, {
      tenantId: preflightRecord.tenantId ?? auth.tenantId, organizationId: preflightRecord.organizationId ?? auth.orgId,
    })
  }
  const outcome = await em.transactional(async (tx) => {
    const candidate = await findOneWithDecryption(tx, Attachment, deleteFilter, undefined, {
      tenantId: auth.tenantId, organizationId: auth.orgId,
    })
    if (!candidate) return throwAttachmentAccessError(404)
    const referenceIds = await lockAttachmentStorageReferences(tx, candidate)
    const removal = resolveAttachmentStorageRelease(referenceIds, candidate.id)
    if (!removal.removed) return throwAttachmentAccessError(404)
    const record = await findOneWithDecryption(tx, Attachment, deleteFilter, {
      lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
    }, { tenantId: auth.tenantId, organizationId: auth.orgId })
    if (!record) return throwAttachmentAccessError(404)
    const guard = await prepareAttachmentMutation({ container, req, auth, recordId: record.id, operation: 'delete' })
    await assertAttachmentOwnerAccess({ em: tx, context: createAttachmentAccessContext(container), auth, attachment: record, action: 'delete' })
    const driver = await storageDriverFactory.resolveForPartition(record.partitionCode, {
      tenantId: record.tenantId ?? auth.tenantId!, organizationId: record.organizationId ?? auth.orgId!,
    })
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
  if (outcome.releaseStorage) await outcome.driver.delete(record.partitionCode, record.storagePath)
  await outcome.guard.runAfterSuccess()

  if (dataEngine) {
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId ?? auth.orgId ?? null,
        tenantId: record.tenantId ?? auth.tenantId ?? null,
      },
      events: attachmentCrudEvents,
      indexer: attachmentCrudIndexer,
    })
    await dataEngine.flushOrmEntityChanges()
  }
=======
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  await executeAttachmentCommand({
    commandId: DELETE_ATTACHMENT_COMMAND_ID,
    handler: deleteAttachmentCommand,
    input: {
      attachmentId,
      tenantId: auth.tenantId,
      organizationId,
      strictStoragePreflight: true,
      guardOrganizationId: organizationId,
    },
    ctx: buildAttachmentCommandContext({
      container,
      auth,
      organizationId,
      request: req,
    }),
  })
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))

  return NextResponse.json({ ok: true })
}

export const PATCH = withAttachmentAccessErrors(updateAttachment)
export const DELETE = withAttachmentAccessErrors(withAttachmentStorageErrors(deleteAttachment))

export const openApi: OpenApiRouteDoc = {
  tag: attachmentsTag,
  summary: 'Attachment detail management',
  methods: {
    GET: {
      summary: 'Get attachment details',
      description: 'Returns complete details of an attachment including metadata, tags, assignments, and custom fields.',
      responses: [
        { status: 200, description: 'Attachment details', schema: attachmentDetailResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid attachment ID', schema: attachmentErrorSchema },
        { status: 401, description: 'Unauthorized', schema: attachmentErrorSchema },
        { status: 404, description: 'Attachment not found', schema: attachmentErrorSchema },
        { status: 403, description: 'Owner policy denies access', schema: attachmentErrorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: attachmentErrorSchema },
      ],
    },
    PATCH: {
      summary: 'Update attachment metadata',
      description: 'Updates attachment tags, assignments, and custom fields. Emits CRUD side effects for indexing and events.',
      requestBody: {
        contentType: 'application/json',
        schema: updateSchema,
      },
      responses: [
        { status: 200, description: 'Attachment updated successfully', schema: z.object({ ok: z.literal(true), item: z.any() }) },
      ],
      errors: [
        { status: 400, description: 'Invalid payload or attachment ID', schema: attachmentErrorSchema },
        { status: 401, description: 'Unauthorized', schema: attachmentErrorSchema },
        { status: 404, description: 'Attachment not found', schema: attachmentErrorSchema },
        { status: 500, description: 'Failed to save attributes', schema: attachmentErrorSchema },
        { status: 403, description: 'Owner policy denies access', schema: attachmentErrorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: attachmentErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete attachment',
      description: 'Permanently deletes an attachment file from storage and database. Emits CRUD side effects.',
      responses: [
        { status: 200, description: 'Attachment deleted successfully', schema: z.object({ ok: z.literal(true) }) },
      ],
      errors: [
        { status: 503, description: 'Attachment storage configuration rejected by policy', schema: attachmentErrorSchema },
        { status: 400, description: 'Invalid attachment ID', schema: attachmentErrorSchema },
        { status: 401, description: 'Unauthorized', schema: attachmentErrorSchema },
        { status: 404, description: 'Attachment not found', schema: attachmentErrorSchema },
        { status: 403, description: 'Owner policy denies access', schema: attachmentErrorSchema },
        { status: 504, description: 'Owner authorization timed out', schema: attachmentErrorSchema },
      ],
    },
  },
}
