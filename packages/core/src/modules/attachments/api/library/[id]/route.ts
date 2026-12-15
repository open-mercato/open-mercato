import { attachmentCustomerReferences, collectAttachmentCustomerReferences, customerReferenceKey, lockCustomerReferences } from '../../../lib/customerReferenceGuard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveAttachmentPartition } from '../../../lib/partitionScope'
import { withAttachmentStorageErrors } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import { getAttachmentStoragePolicy } from '../../../lib/drivers/storageValidation'
import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { prepareAttachmentMutation } from '../../../lib/access-mutation'
import { throwAttachmentAccessError } from '../../../lib/access-errors'
import { createAttachmentAccessContext } from '../../../lib/access-runner'
import { assertAttachmentOwnerAccess } from '../../../lib/access-query'
import { withAttachmentAccessErrors } from '../../../lib/access-errors'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Attachment } from '../../../data/entities'
import {
  mergeAttachmentMetadata,
  normalizeAttachmentAssignments,
  normalizeAttachmentTags,
  readAttachmentMetadata,
} from '../../../lib/metadata'
import type { StorageDriverFactory } from '../../../lib/drivers'
import { lockAttachmentStorageReferences, resolveAttachmentStorageRelease } from '../../../lib/storageReferences'
import { enqueuePurgedSectionSearchDelete, purgeDocumentStructure } from '../../../lib/documentStructure/purge'
import { splitCustomFieldPayload, loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { emitCrudSideEffects, setCustomFieldsIfAny } from '@open-mercato/shared/lib/commands/helpers'
import { normalizeCustomFieldResponse } from '@open-mercato/shared/lib/custom-fields/normalize'
import { E } from '#generated/entities.ids.generated'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { attachmentCrudEvents, attachmentCrudIndexer } from '../../../lib/crud'
import { applyAssignmentEnrichments, resolveAssignmentEnrichments } from '../../../lib/assignmentDetails'
import { collectAttachmentDealIds, lockAttachmentDealReferences, lockLiveAttachmentDealReferences } from '../../../lib/dealReferenceGuard'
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
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({
    container,
    auth,
    request: req,
    allowAllOrganizations: true,
  })
  if (!organizationId && !auth.isSuperAdmin) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const scopedAuth = { ...auth, orgId: organizationId }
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
  if (organizationId) {
    findFilter.organizationId = organizationId
  }
  const record = await em.findOne(Attachment, findFilter)
  if (!record) {
    return NextResponse.json({ error: 'Attachment not found' }, { status: 404 })
  }
  await assertAttachmentOwnerAccess({ em, context: createAttachmentAccessContext(container), auth: scopedAuth, attachment: record, action: 'metadata' })
  const metadata = readAttachmentMetadata(record.storageMetadata)
  const partition = record.partitionCode
    ? await resolveAttachmentPartition(em, record.partitionCode, record)
    : null
  const customFieldValues = await loadCustomFieldValues({
    em,
    entityId: E.attachments.attachment,
    recordIds: [record.id],
    tenantIdByRecord: { [record.id]: record.tenantId ?? auth.tenantId ?? null },
    organizationIdByRecord: { [record.id]: record.organizationId ?? organizationId },
    tenantFallbacks: [auth.tenantId ?? null].filter((value): value is string => !!value),
  })
  const customFields = normalizeCustomFieldResponse(customFieldValues[record.id])
  const assignments = metadata.assignments ?? []
  const enrichments = await resolveAssignmentEnrichments(assignments, {
    queryEngine,
    authorization: { auth: scopedAuth, container },
    tenantId: auth.tenantId,
    organizationId,
  })
  const enrichedAssignments = applyAssignmentEnrichments(assignments, enrichments)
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
  }, { headers: { 'Cache-Control': 'private, no-store' } })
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
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const scopedAuth = { ...auth, orgId: organizationId }
  const { resolve } = container
  const em = resolve('em') as EntityManager
  let queryEngine: QueryEngine | null = null
  try {
    queryEngine = resolve('queryEngine') as QueryEngine
  } catch {
    queryEngine = null
  }
  const dataEngine = resolve('dataEngine') as DataEngine
  const patchFilter: Record<string, unknown> = {
    id: attachmentId,
    tenantId: auth.tenantId,
    organizationId,
  }
  const accessContext = createAttachmentAccessContext(container)
  const dealScope = { tenantId: auth.tenantId, organizationId }
  const outcome = await em.transactional(async (tx) => {
    const candidate = await findOneWithDecryption(tx, Attachment, patchFilter, { refresh: true }, dealScope)
    if (!candidate) return throwAttachmentAccessError(404)
    const customerReferences = attachmentCustomerReferences(candidate)
    const expectedCustomerKey = customerReferenceKey(customerReferences)
    const requestedCustomerReferences = collectAttachmentCustomerReferences({ assignments: normalizeAttachmentAssignments(parsed.data.assignments ?? []) })
    await lockCustomerReferences(tx, [...customerReferences, ...requestedCustomerReferences], dealScope)
    await lockAttachmentDealReferences(
      tx,
      collectAttachmentDealIds({ assignments: normalizeAttachmentAssignments(parsed.data.assignments ?? []) }),
      dealScope,
    )
    const record = await findOneWithDecryption(tx, Attachment, patchFilter, {
      lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
    }, { tenantId: auth.tenantId, organizationId })
    if (!record) return throwAttachmentAccessError(404)
    if (customerReferenceKey(attachmentCustomerReferences(record)) !== expectedCustomerKey) return throwAttachmentAccessError(409)
    const guard = await prepareAttachmentMutation({
      container, req, auth, organizationId, recordId: record.id, operation: 'update',
      payload: { ...parsed.data, customFields: custom },
    })
    const effective = splitCustomFieldPayload(guard.modifiedPayload ?? { ...parsed.data, customFields: custom })
    const effectiveParsed = updateSchema.safeParse(effective.base)
    if (!effectiveParsed.success) return throwAttachmentAccessError(403)
    const patch: Record<string, unknown> = {}
    if (effectiveParsed.data.tags) patch.tags = normalizeAttachmentTags(effectiveParsed.data.tags)
    if (effectiveParsed.data.assignments) patch.assignments = normalizeAttachmentAssignments(effectiveParsed.data.assignments)
    const nextMetadata = mergeAttachmentMetadata(record.storageMetadata, patch)
    const lockedCustomerKeys = new Set([...customerReferences, ...requestedCustomerReferences].map((reference) => `${reference.entityId}:${reference.recordId}`))
    if (collectAttachmentCustomerReferences({ assignments: readAttachmentMetadata(nextMetadata).assignments }).some((reference) => !lockedCustomerKeys.has(`${reference.entityId}:${reference.recordId}`))) return throwAttachmentAccessError(409)
    const currentDealIds = new Set(collectAttachmentDealIds({
      entityId: record.entityId,
      recordId: record.recordId,
      assignments: readAttachmentMetadata(record.storageMetadata).assignments,
    }))
    await lockLiveAttachmentDealReferences(
      tx,
      collectAttachmentDealIds({ assignments: readAttachmentMetadata(nextMetadata).assignments })
        .filter((dealId) => !currentDealIds.has(dealId)),
      dealScope,
    )
    await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth: scopedAuth, attachment: record, action: 'reassign', persistProtection: true })
    await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth: scopedAuth, attachment: { ...record, storageMetadata: nextMetadata }, action: 'reassign' })
    await assertAttachmentOwnerAccess({ em: tx, context: accessContext, auth: scopedAuth, attachment: { ...record, storageMetadata: nextMetadata }, action: 'metadata' })
    record.storageMetadata = nextMetadata
    await tx.flush()
    if (dataEngine && Object.keys(effective.custom).length) {
      await setCustomFieldsIfAny({ dataEngine, entityId: E.attachments.attachment, recordId: record.id,
        tenantId: record.tenantId ?? auth.tenantId, organizationId: record.organizationId ?? organizationId,
        values: effective.custom,
      })
    }
    return { record, custom: effective.custom, guard }
  })
  const { record } = outcome
  await outcome.guard.runAfterSuccess()

  if (dataEngine) {
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: record,
      identifiers: {
        id: record.id,
        organizationId: record.organizationId ?? organizationId,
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
    queryEngine,
    authorization: { auth: scopedAuth, container },
    tenantId: auth.tenantId,
    organizationId,
  })
  const enrichedAssignments = applyAssignmentEnrichments(assignments, enrichments)
  return NextResponse.json({
    ok: true,
    item: {
      id: record.id,
      tags: metadata.tags ?? [],
      assignments: enrichedAssignments,
      customFields: normalizeCustomFieldResponse(outcome.custom ?? null),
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
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({ container, auth, request: req })
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const scopedAuth = { ...auth, orgId: organizationId }
  const { resolve } = container
  const em = resolve('em') as EntityManager
  const dataEngine = resolve('dataEngine') as DataEngine
  const storageDriverFactory = resolve('storageDriverFactory') as StorageDriverFactory
  const deleteFilter: Record<string, unknown> = {
    id: attachmentId,
    tenantId: auth.tenantId,
    organizationId,
  }
  if (getAttachmentStoragePolicy() === 'strict') {
    const preflightRecord = await findOneWithDecryption(em, Attachment, deleteFilter, undefined, {
      tenantId: auth.tenantId, organizationId,
    })
    if (!preflightRecord) return throwAttachmentAccessError(404)
    await assertAttachmentOwnerAccess({ em, context: createAttachmentAccessContext(container), auth: scopedAuth, attachment: preflightRecord, action: 'delete' })
    const preflightScope = {
      tenantId: preflightRecord.tenantId ?? auth.tenantId,
      organizationId: preflightRecord.organizationId ?? organizationId,
    }
    if (typeof storageDriverFactory.resolveForAttachmentRecord === 'function') {
      await storageDriverFactory.resolveForAttachmentRecord(
        { partitionCode: preflightRecord.partitionCode, storageDriver: preflightRecord.storageDriver },
        preflightScope,
      )
    } else {
      await storageDriverFactory.resolveForPartition(preflightRecord.partitionCode, preflightScope)
    }
  }
  const outcome = await em.transactional(async (tx) => {
    const candidate = await findOneWithDecryption(tx, Attachment, deleteFilter, undefined, {
      tenantId: auth.tenantId, organizationId,
    })
    if (!candidate) return throwAttachmentAccessError(404)
    const expectedCustomerKey = customerReferenceKey(attachmentCustomerReferences(candidate))
    await lockCustomerReferences(tx, attachmentCustomerReferences(candidate), { tenantId: candidate.tenantId!, organizationId: candidate.organizationId })
    const referenceIds = await lockAttachmentStorageReferences(tx, candidate)
    const removal = resolveAttachmentStorageRelease(referenceIds, candidate.id)
    if (!removal.removed) return throwAttachmentAccessError(404)
    const record = await findOneWithDecryption(tx, Attachment, deleteFilter, {
      lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
    }, { tenantId: auth.tenantId, organizationId })
    if (!record) return throwAttachmentAccessError(404)
    if (customerReferenceKey(attachmentCustomerReferences(record)) !== expectedCustomerKey) return throwAttachmentAccessError(409)
    const guard = await prepareAttachmentMutation({ container, req, auth, organizationId, recordId: record.id, operation: 'delete' })
    await assertAttachmentOwnerAccess({ em: tx, context: createAttachmentAccessContext(container), auth: scopedAuth, attachment: record, action: 'delete' })
    const recordScope = {
      tenantId: record.tenantId ?? auth.tenantId!,
      organizationId: record.organizationId ?? organizationId,
    }
    const driver = typeof storageDriverFactory.resolveForAttachmentRecord === 'function'
      ? await storageDriverFactory.resolveForAttachmentRecord(
          { partitionCode: record.partitionCode, storageDriver: record.storageDriver },
          recordScope,
        )
      : await storageDriverFactory.resolveForPartition(record.partitionCode, recordScope)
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
        organizationId: record.organizationId ?? organizationId,
        tenantId: record.tenantId ?? auth.tenantId ?? null,
      },
      events: attachmentCrudEvents,
      indexer: attachmentCrudIndexer,
    })
    await dataEngine.flushOrmEntityChanges()
  }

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
