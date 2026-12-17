import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import type { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as SqlEntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { assertAttachmentScopeInvariant } from '@open-mercato/core/modules/attachments/lib/access'
import { buildAttachmentFileUrl } from '@open-mercato/core/modules/attachments/lib/imageUrls'
import { mergeAttachmentMetadata, readAttachmentMetadata, upsertAssignment } from '@open-mercato/core/modules/attachments/lib/metadata'
import { resolveAttachmentScopePair } from '@open-mercato/core/modules/attachments/lib/scope'
import { withUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { assertMessageAttachmentSources, denyMessageAttachmentAccess, type MessageAttachmentAccess } from './attachmentAccess'
import { MESSAGE_ATTACHMENT_ENTITY_ID } from './constants'
import type { MessageAttachmentLinkAccess } from './attachmentLinkAccess'
import { isAttachmentsModuleAvailable } from './optionalModules'
const LIBRARY_ATTACHMENT_ENTITY_ID = 'attachments:library'
const MESSAGE_COPY_SOURCE_KEY = '__openMercatoMessageSource'

function rewriteMessageAttachmentAssignments(
  storageMetadata: unknown,
  sourceMessageIds: ReadonlySet<string>,
  targetMessageId: string,
): Record<string, unknown> | null | undefined {
  if (!storageMetadata || typeof storageMetadata !== 'object' || Array.isArray(storageMetadata)) {
    return storageMetadata as Record<string, unknown> | null | undefined
  }
  const record = storageMetadata as Record<string, unknown>
  const rawAssignments = record.assignments
  const entries = Array.isArray(rawAssignments)
    ? rawAssignments
    : rawAssignments && typeof rawAssignments === 'object'
      ? [rawAssignments]
      : null
  if (!entries) return record
  let changed = false
  const rewritten: unknown[] = []
  const seenTarget = new Set<string>()
  for (const entry of entries) {
    if (
      entry
      && typeof entry === 'object'
      && !Array.isArray(entry)
      && typeof (entry as { type?: unknown }).type === 'string'
      && (entry as { type: string }).type.trim() === MESSAGE_ATTACHMENT_ENTITY_ID
      && typeof (entry as { id?: unknown }).id === 'string'
    ) {
      const entryId = (entry as { id: string }).id.trim()
      if (sourceMessageIds.has(entryId)) {
        changed = true
        if (!seenTarget.has(targetMessageId)) {
          seenTarget.add(targetMessageId)
          rewritten.push({ ...(entry as Record<string, unknown>), type: MESSAGE_ATTACHMENT_ENTITY_ID, id: targetMessageId })
        }
        continue
      }
      if (entryId === targetMessageId) {
        if (seenTarget.has(targetMessageId)) {
          changed = true
          continue
        }
        seenTarget.add(targetMessageId)
      }
    }
    rewritten.push(entry)
  }
  if (!changed) return record
  return { ...record, assignments: rewritten }
}

function buildOrganizationScopeFilter(organizationId: string | null) {
  return { organizationId }
}

async function runInTransaction<T>(em: EntityManager, work: (tx: EntityManager) => Promise<T>): Promise<T> {
  const isInTransaction = (em as { isInTransaction?: () => boolean }).isInTransaction
  if (typeof isInTransaction === 'function' && isInTransaction.call(em)) return work(em)
  return em.transactional((tx) => work(tx))
}

export async function linkAttachmentsToMessage(
  em: EntityManager,
  messageId: string,
  attachmentIds: string[],
  organizationId: string | null,
  tenantId: string,
  access?: MessageAttachmentLinkAccess | MessageAttachmentAccess,
): Promise<void> {
  if (attachmentIds.length === 0) return
  if (!(await isAttachmentsModuleAvailable(em))) return

  const uniqueIds = [...new Set(attachmentIds)]
  const [{ Attachment }, { ATTACHMENT_ROW_WRITE_LOCK }] = await Promise.all([
    import('@open-mercato/core/modules/attachments/data/entities'),
    import('@open-mercato/core/modules/attachments/lib/access-rows'),
  ])

  await runInTransaction(em, async (tx) => {
    const attachments = await findWithDecryption(
      tx as unknown as SqlEntityManager,
      Attachment,
      {
        id: { $in: uniqueIds },
        tenantId,
        ...buildOrganizationScopeFilter(organizationId),
      },
      ATTACHMENT_ROW_WRITE_LOCK,
      { tenantId, organizationId },
    )
    if (attachments.length !== uniqueIds.length) return denyMessageAttachmentAccess()

    const incoming = attachments.filter((attachment) => (
      attachment.entityId !== MESSAGE_ATTACHMENT_ENTITY_ID || attachment.recordId !== messageId
    ))
    if (incoming.length === 0) return

    const sourcesToCopy = incoming.filter((attachment) => attachment.entityId !== LIBRARY_ATTACHMENT_ENTITY_ID)
    const existingCopies = sourcesToCopy.length > 0
      ? await findWithDecryption(
          tx as SqlEntityManager,
          Attachment,
          { entityId: MESSAGE_ATTACHMENT_ENTITY_ID, recordId: messageId, tenantId, organizationId },
          { fields: ['storageMetadata'] },
          { tenantId, organizationId },
        )
      : []
    const copiedSourceIds = new Set(existingCopies.map((row) => row.storageMetadata?.[MESSAGE_COPY_SOURCE_KEY]))
    const moves = incoming.filter((attachment) => attachment.entityId === LIBRARY_ATTACHMENT_ENTITY_ID)
    const copies = sourcesToCopy
      .filter((attachment) => !copiedSourceIds.has(attachment.id))
      .map((attachment) => {
        assertAttachmentScopeInvariant({
          tenantId: attachment.tenantId,
          organizationId: attachment.organizationId,
        })
        const id = randomUUID()
        const baseMetadata = attachment.entityId === MESSAGE_ATTACHMENT_ENTITY_ID
          ? rewriteMessageAttachmentAssignments(attachment.storageMetadata, new Set([attachment.recordId]), messageId)
          : mergeAttachmentMetadata(attachment.storageMetadata, {
              assignments: upsertAssignment(
                readAttachmentMetadata(attachment.storageMetadata).assignments ?? [],
                { type: attachment.entityId, id: attachment.recordId },
              ),
            })
        const storageMetadata = { ...baseMetadata, [MESSAGE_COPY_SOURCE_KEY]: attachment.id }
        return {
          ...attachment,
          id,
          createdAt: new Date(),
          url: buildAttachmentFileUrl(id),
          entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
          recordId: messageId,
          storageMetadata: access?.auth ? withUploadProvenance(storageMetadata, access.auth) : storageMetadata,
        }
      })

    await assertMessageAttachmentSources(tx, incoming, organizationId, tenantId, access, 'reassign', [
      ...moves.map((attachment) => ({ ...attachment, entityId: MESSAGE_ATTACHMENT_ENTITY_ID, recordId: messageId })),
      ...copies,
    ])

    for (const attachment of moves) {
      attachment.entityId = MESSAGE_ATTACHMENT_ENTITY_ID
      attachment.recordId = messageId
    }
    for (const copy of copies) tx.persist(tx.create(Attachment, copy))
    if (moves.length || copies.length) await tx.flush()
  })
}

export async function moveComposerAttachmentsToMessage(
  em: SqlEntityManager,
  container: AwilixContainer,
  input: {
    messageId: string
    recordId: string
    attachmentIds: string[]
    auth: NonNullable<AuthContext>
  },
): Promise<boolean> {
  if (input.attachmentIds.length === 0) return false
  const service = container.resolve<AttachmentService>('attachmentService', { allowUnregistered: true })
  const reassignScopedAttachments = service?.reassignScopedAttachments
  if (!reassignScopedAttachments) return false
  const tenantId = input.auth.tenantId
  const organizationId = input.auth.orgId ?? null
  if (!tenantId) return denyMessageAttachmentAccess()
  const uniqueIds = [...new Set(input.attachmentIds)]
  const [{ Attachment }, { ATTACHMENT_ROW_WRITE_LOCK }] = await Promise.all([
    import('@open-mercato/core/modules/attachments/data/entities'),
    import('@open-mercato/core/modules/attachments/lib/access-rows'),
  ])

  return runInTransaction(em as unknown as EntityManager, async (tx) => {
    const attachments = await findWithDecryption(
      tx as unknown as SqlEntityManager,
      Attachment,
      {
        id: { $in: uniqueIds },
        entityId: LIBRARY_ATTACHMENT_ENTITY_ID,
        recordId: input.recordId,
        tenantId,
        ...buildOrganizationScopeFilter(organizationId),
      },
      ATTACHMENT_ROW_WRITE_LOCK,
      { tenantId, organizationId },
    )
    if (attachments.length !== uniqueIds.length) return denyMessageAttachmentAccess()
    await assertMessageAttachmentSources(tx, attachments, organizationId, tenantId, {
      auth: input.auth,
      container,
    })
    return reassignScopedAttachments.call(service, {
      auth: input.auth,
      attachmentIds: uniqueIds,
      expectedOwner: { entityId: LIBRARY_ATTACHMENT_ENTITY_ID, recordId: input.recordId },
      destination: { entityId: MESSAGE_ATTACHMENT_ENTITY_ID, recordId: input.messageId },
    }, tx as unknown as SqlEntityManager)
  })
}

type MessageAttachmentRowsDatabase = {
  attachments: {
    id: string
    entity_id: string
    record_id: string
    tenant_id: string | null
    organization_id: string | null
  }
}

export type MessageAttachmentRowsFilter = {
  messageId: string
  tenantId: string
  organizationId: string | null
  includeIds?: readonly string[]
  excludeIds?: readonly string[]
  keepCopiesOfExcludedIds?: boolean
}

type AttachmentRowScope = { tenantId: string | null; organizationId: string | null }

export type DeletedMessageAttachmentRows = {
  deletedCount: number
  purgedSections: Array<{ scope: AttachmentRowScope; sectionIds: string[] }>
}

async function selectMessageAttachmentRows(
  em: SqlEntityManager,
  filter: MessageAttachmentRowsFilter,
): Promise<Array<{ id: string } & AttachmentRowScope>> {
  if (filter.includeIds && filter.includeIds.length === 0) return []
  let query = em
    .getKysely<MessageAttachmentRowsDatabase>()
    .selectFrom('attachments')
    .select(['id', 'tenant_id', 'organization_id'])
    .where('entity_id', '=', MESSAGE_ATTACHMENT_ENTITY_ID)
    .where('record_id', '=', filter.messageId)
    .where('tenant_id', '=', filter.tenantId)
  query = filter.organizationId === null
    ? query.where('organization_id', 'is', null)
    : query.where('organization_id', '=', filter.organizationId)
  if (filter.includeIds) query = query.where('id', 'in', [...filter.includeIds])
  const excludedIds = filter.excludeIds
  if (excludedIds?.length) {
    query = query.where('id', 'not in', [...excludedIds])
    if (filter.keepCopiesOfExcludedIds) {
      const copySource = sql<string>`storage_metadata->>${MESSAGE_COPY_SOURCE_KEY}`
      query = query.where((expression) => expression.or([
        expression(copySource, 'is', null),
        expression(copySource, 'not in', [...excludedIds]),
      ]))
    }
  }
  const rows = await query.execute()
  return rows.map((row) => ({
    id: String(row.id),
    tenantId: row.tenant_id ?? null,
    organizationId: row.organization_id ?? null,
  }))
}

/**
 * Deletes message attachment rows together with their document structure (extractions and
 * sections). Joins the caller's transaction when one is open, otherwise opens its own. The search
 * records of purged sections are NOT cleaned here: pass the result to
 * `enqueueMessageAttachmentSectionCleanup` once the surrounding transaction has committed.
 */
export async function deleteMessageAttachmentRows(
  em: EntityManager,
  filter: MessageAttachmentRowsFilter,
): Promise<DeletedMessageAttachmentRows> {
  const sqlEm = em as unknown as SqlEntityManager
  if (!(await isAttachmentsModuleAvailable(em))) return { deletedCount: 0, purgedSections: [] }
  const run = async (target: SqlEntityManager): Promise<DeletedMessageAttachmentRows> => {
    const rows = await selectMessageAttachmentRows(target, filter)
    if (rows.length === 0) return { deletedCount: 0, purgedSections: [] }
    const [{ Attachment }, { purgeDocumentStructure }] = await Promise.all([
      import('@open-mercato/core/modules/attachments/data/entities'),
      import('@open-mercato/core/modules/attachments/lib/documentStructure/purge'),
    ])
    const purgedSections: DeletedMessageAttachmentRows['purgedSections'] = []
    for (const row of rows) {
      const scope = { tenantId: row.tenantId, organizationId: row.organizationId }
      if ((scope.tenantId === null) !== (scope.organizationId === null)) continue
      const purge = await purgeDocumentStructure(target, { attachmentId: row.id, ...scope }, { flush: false })
      if (purge.indexedSectionIds.length > 0) purgedSections.push({ scope, sectionIds: purge.indexedSectionIds })
    }
    const deletedCount = await target.nativeDelete(Attachment, {
      id: { $in: rows.map((row) => row.id) },
      entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
      recordId: filter.messageId,
      tenantId: filter.tenantId,
      organizationId: filter.organizationId,
    })
    return { deletedCount, purgedSections }
  }
  const isInTransaction = (sqlEm as { isInTransaction?: () => boolean }).isInTransaction
  if (typeof isInTransaction === 'function' && isInTransaction.call(sqlEm)) return run(sqlEm)
  return sqlEm.transactional((tx) => run(tx))
}

export async function enqueueMessageAttachmentSectionCleanup(deleted: DeletedMessageAttachmentRows): Promise<void> {
  if (deleted.purgedSections.length === 0) return
  const { enqueuePurgedSectionSearchDelete } = await import('@open-mercato/core/modules/attachments/lib/documentStructure/purge')
  for (const entry of deleted.purgedSections) await enqueuePurgedSectionSearchDelete(entry.scope, entry.sectionIds)
}

export async function getMessageAttachments(
  em: EntityManager,
  messageId: string,
  organizationId: string | null,
  tenantId: string,
): Promise<Array<{
  id: string
  fileName: string
  fileSize: number
  mimeType: string
  url: string
}>> {
  if (!(await isAttachmentsModuleAvailable(em))) return []
  const { Attachment } = await import('@open-mercato/core/modules/attachments/data/entities')

  const attachments = await em.find(Attachment, {
    entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
    recordId: messageId,
    tenantId,
    ...buildOrganizationScopeFilter(organizationId),
  })

  return attachments.map((attachment) => ({
    id: attachment.id,
    fileName: attachment.fileName,
    fileSize: attachment.fileSize,
    mimeType: attachment.mimeType,
    url: attachment.url,
  }))
}

export type MessageEmailAttachment = {
  attachmentId?: string
  fileName: string
  fileSize: number
  mimeType: string
  partitionCode: string
  storagePath: string
  storageDriver: string
}

export async function getMessageEmailAttachments(
  em: EntityManager,
  messageId: string,
  organizationId: string | null,
  tenantId: string,
): Promise<MessageEmailAttachment[]> {
  if (!(await isAttachmentsModuleAvailable(em))) return []
  const { Attachment } = await import('@open-mercato/core/modules/attachments/data/entities')

  const attachments = await em.find(Attachment, {
    entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
    recordId: messageId,
    tenantId,
    ...buildOrganizationScopeFilter(organizationId),
  })

  return attachments.map((attachment) => ({
    attachmentId: attachment.id,
    fileName: attachment.fileName,
    fileSize: attachment.fileSize,
    mimeType: attachment.mimeType,
    partitionCode: attachment.partitionCode,
    storagePath: attachment.storagePath,
    storageDriver: attachment.storageDriver,
  }))
}

export async function linkLibraryAttachmentsToMessage(
  em: EntityManager,
  messageId: string,
  sourceRecordId: string,
  organizationId: string | null,
  tenantId: string,
  access?: MessageAttachmentLinkAccess | MessageAttachmentAccess,
): Promise<void> {
  if (!sourceRecordId.trim()) return
  if (!(await isAttachmentsModuleAvailable(em))) return

  const [{ Attachment }, { ATTACHMENT_ROW_WRITE_LOCK }] = await Promise.all([
    import('@open-mercato/core/modules/attachments/data/entities'),
    import('@open-mercato/core/modules/attachments/lib/access-rows'),
  ])

  await runInTransaction(em, async (tx) => {
    const attachments = await findWithDecryption(
      tx as unknown as SqlEntityManager,
      Attachment,
      {
        entityId: LIBRARY_ATTACHMENT_ENTITY_ID,
        recordId: sourceRecordId,
        tenantId,
        ...buildOrganizationScopeFilter(organizationId),
      },
      ATTACHMENT_ROW_WRITE_LOCK,
      { tenantId, organizationId },
    )
    if (!attachments.length) return

    const destinations = attachments.map((attachment) => ({
      ...attachment,
      entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
      recordId: messageId,
    }))
    await assertMessageAttachmentSources(tx, attachments, organizationId, tenantId, access, 'reassign', destinations)

    for (const attachment of attachments) {
      attachment.entityId = MESSAGE_ATTACHMENT_ENTITY_ID
      attachment.recordId = messageId
    }

    await tx.flush()
  })
}

export async function copyAttachmentsForForward(
  em: EntityManager,
  sourceMessageId: string,
  targetMessageId: string,
  tenantId: string,
  access?: MessageAttachmentLinkAccess | MessageAttachmentAccess,
): Promise<number> {
  return copyAttachmentsForForwardMessages(
    em,
    [sourceMessageId],
    targetMessageId,
    tenantId,
    access,
  )
}

export async function copyAttachmentsForForwardMessages(
  em: EntityManager,
  sourceMessageIds: string[],
  targetMessageId: string,
  tenantId: string,
  access?: MessageAttachmentLinkAccess | MessageAttachmentAccess,
): Promise<number> {
  if (sourceMessageIds.length === 0) return 0
  if (!(await isAttachmentsModuleAvailable(em))) return 0

  const [{ Attachment }, { refreshAttachmentCopySources }] = await Promise.all([
    import('@open-mercato/core/modules/attachments/data/entities'),
    import('@open-mercato/core/modules/attachments/lib/storageReferences'),
  ])
  const scopeOrgId = access?.auth?.orgId ?? null
  const sourceFilter = {
    entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
    recordId: { $in: sourceMessageIds },
    tenantId,
    ...(access?.auth ? { organizationId: scopeOrgId } : {}),
  }
  const copy = async (tx: EntityManager): Promise<number> => {
    const candidates = await tx.find(Attachment, sourceFilter, {
      fields: ['id', 'partitionCode', 'storagePath'],
    })
    const sources = await refreshAttachmentCopySources(
      tx as SqlEntityManager,
      candidates,
      sourceFilter,
      { tenantId, organizationId: scopeOrgId },
    )
    if (sources.length === 0) return 0

    const copies: Attachment[] = []
    for (const sourceAttachment of sources) {
      // Carry the source attachment's scope across as a unit so a forwarded copy
      // can never become a partial-null row. Source rows that are themselves
      // partial-null are unreadable dead data; skip rather than propagate them.
      const scope = resolveAttachmentScopePair(sourceAttachment)
      if (!scope) continue

      const forwardSourceIds = new Set<string>([...sourceMessageIds, sourceAttachment.recordId].filter(Boolean))
      const attachmentId = randomUUID()
      const rewrittenMetadata = rewriteMessageAttachmentAssignments(
        sourceAttachment.storageMetadata,
        forwardSourceIds,
        targetMessageId,
      )
      const storageMetadata = access?.auth
        ? withUploadProvenance(rewrittenMetadata, access.auth)
        : rewrittenMetadata
      copies.push({
        id: attachmentId,
        entityId: MESSAGE_ATTACHMENT_ENTITY_ID,
        recordId: targetMessageId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        fileName: sourceAttachment.fileName,
        mimeType: sourceAttachment.mimeType,
        fileSize: sourceAttachment.fileSize,
        storageDriver: sourceAttachment.storageDriver,
        storagePath: sourceAttachment.storagePath,
        storageMetadata: { ...storageMetadata, [MESSAGE_COPY_SOURCE_KEY]: sourceAttachment.id },
        url: buildAttachmentFileUrl(attachmentId),
        partitionCode: sourceAttachment.partitionCode,
        content: null,
        createdAt: new Date(),
      })
    }

    await assertMessageAttachmentSources(tx, sources, scopeOrgId, tenantId, access, 'read', copies)
    for (const copy of copies) tx.persist(tx.create(Attachment, copy))
    if (copies.length) await tx.flush()
    return copies.length
  }
  return runInTransaction(em, copy)
}
