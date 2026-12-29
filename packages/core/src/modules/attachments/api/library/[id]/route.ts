<<<<<<< HEAD
=======
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveAttachmentPartition } from '../../../lib/partitionScope'
import { withAttachmentStorageErrors } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createAttachmentAccessContext } from '../../../lib/access-runner'
import { assertAttachmentOwnerAccess } from '../../../lib/access-query'
import { withAttachmentAccessErrors } from '../../../lib/access-errors'
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Attachment } from '../../../data/entities'
<<<<<<< HEAD
import { canUseAttachmentPartition, resolveAttachmentPartition } from '../../../lib/partitionScope'
import {
  mergeAttachmentMetadata,
  normalizeAttachmentAssignments,
  normalizeAttachmentTags,
  readAttachmentMetadata,
} from '../../../lib/metadata'
import type { StorageDriverFactory } from '../../../lib/drivers'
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
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('attachments').child({ component: 'library' })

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

export async function GET(req: NextRequest, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || (!auth.orgId && !auth.isSuperAdmin)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const attachmentId = await resolveAttachmentId(ctx)
  if (!attachmentId) {
    return NextResponse.json({ error: 'Attachment id is required' }, { status: 400 })
  }
  const { resolve } = await createRequestContainer()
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
  const metadata = readAttachmentMetadata(record.storageMetadata)
  const rawPartition = record.partitionCode
    ? await resolveAttachmentPartition(em, record.partitionCode, record)
    : null
  const partition = rawPartition && canUseAttachmentPartition(rawPartition, record) ? rawPartition : null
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
<<<<<<< HEAD
  return NextResponse.json({
    item: {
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
    },
  })
=======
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
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
}

export async function PATCH(req: NextRequest, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const attachmentId = await resolveAttachmentId(ctx)
  if (!attachmentId) {
    return NextResponse.json({ error: 'Attachment id is required' }, { status: 400 })
  }
  const rawBody = await req.json().catch(() => null)
  const { base, custom } = splitCustomFieldPayload(rawBody)
  const parsed = updateSchema.safeParse(base)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
  }
<<<<<<< HEAD
  const { resolve } = await createRequestContainer()
  const em = resolve('em') as EntityManager
=======
  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const scopedAuth = { ...auth, orgId: organizationId }
  const { resolve } = container
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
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
  const record = await em.findOne(Attachment, patchFilter)
  if (!record) {
    return NextResponse.json({ error: 'Attachment not found' }, { status: 404 })
  }
  const patch: Record<string, unknown> = {}
  if (parsed.data.tags) patch.tags = normalizeAttachmentTags(parsed.data.tags)
  if (parsed.data.assignments) patch.assignments = normalizeAttachmentAssignments(parsed.data.assignments)
  record.storageMetadata = mergeAttachmentMetadata(record.storageMetadata, patch)
  // Commit the metadata mutation and the custom-field write atomically so a
  // custom-field failure cannot leave the attachment metadata partially updated.
  try {
    await em.transactional(async (tx) => {
      await tx.flush()
      if (dataEngine && custom && Object.keys(custom).length) {
        await setCustomFieldsIfAny({
          dataEngine,
          entityId: E.attachments.attachment,
          recordId: record.id,
          tenantId: record.tenantId ?? auth.tenantId ?? null,
          organizationId: record.organizationId ?? auth.orgId ?? null,
          values: custom,
        })
      }
    })
  } catch (error) {
    logger.error('Failed to persist custom attributes', { err: error })
    return NextResponse.json({ error: 'Failed to save attachment attributes.' }, { status: 500 })
  }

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
  })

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
<<<<<<< HEAD
      customFields: normalizeCustomFieldResponse(custom ?? null),
=======
      customFields: normalizeCustomFieldResponse(result.customFields ?? null),
>>>>>>> 859c51e152 (fix(attachments): record audit and access logs for attachment lifecycle (#14746))
    },
  })
}

export async function DELETE(req: NextRequest, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId || !auth.orgId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const attachmentId = await resolveAttachmentId(ctx)
  if (!attachmentId) {
    return NextResponse.json({ error: 'Attachment id is required' }, { status: 400 })
  }
<<<<<<< HEAD
  const { resolve } = await createRequestContainer()
  const em = resolve('em') as EntityManager
  const dataEngine = resolve('dataEngine') as DataEngine
  const storageDriverFactory = resolve('storageDriverFactory') as StorageDriverFactory
  const deleteFilter: Record<string, unknown> = {
    id: attachmentId,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }
  const record = await em.findOne(Attachment, deleteFilter)
  if (!record) {
    return NextResponse.json({ error: 'Attachment not found' }, { status: 404 })
  }
  const deleteDriver = await storageDriverFactory.resolveForPartition(record.partitionCode, {
    tenantId: record.tenantId ?? auth.tenantId,
    organizationId: record.organizationId ?? auth.orgId,
  })
  // Commit the DB row removal before deleting the irreversible storage file so a
  // failed commit cannot leave a dangling record whose backing file is already gone.
  const recordPartitionCode = record.partitionCode
  const recordStoragePath = record.storagePath
  await em.remove(record).flush()
  await deleteDriver.delete(recordPartitionCode, recordStoragePath)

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
  const container = await createRequestContainer()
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
      ],
    },
    DELETE: {
      summary: 'Delete attachment',
      description: 'Permanently deletes an attachment file from storage and database. Emits CRUD side effects.',
      responses: [
        { status: 200, description: 'Attachment deleted successfully', schema: z.object({ ok: z.literal(true) }) },
      ],
      errors: [
        { status: 400, description: 'Invalid attachment ID', schema: attachmentErrorSchema },
        { status: 401, description: 'Unauthorized', schema: attachmentErrorSchema },
        { status: 404, description: 'Attachment not found', schema: attachmentErrorSchema },
      ],
    },
  },
}
