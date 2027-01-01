/**
 * General-purpose `attachments.*` tool pack (Phase 1 WS-C, Step 3.8).
 *
 * Read-only tools return metadata + optional extracted text; the
 * attachment-to-model bridge (Step 3.7) owns raw bytes / signed URLs.
 * The transfer tool is the only mutation — agents with `readOnly: true`
 * are already filtered by the Step 3.2 policy gate.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { filterAiToolAttachments, resolveAiToolAttachmentActor } from '@open-mercato/core/modules/attachments/lib/aiToolAttachmentAccess'
import { authorizeAttachmentParentEntityRequest } from '@open-mercato/core/modules/attachments/lib/parent-entity-access'
import { isInAiToolScope, resolveAiToolScope } from '@open-mercato/core/modules/directory/utils/aiToolScope'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { defineAiTool } from '../lib/ai-tool-definition'
import type { AiToolDefinition } from '../lib/types'
import { filterAttachmentRowsByOwnerAccess } from '../lib/attachment-owner-access'
import { resolveAttachmentTransferDeniedMessage } from '../lib/pending-action-messages'

type AttachmentMetadataModule = {
  readAttachmentMetadata: (raw: unknown) => {
    tags?: string[]
    assignments?: Array<{ type: string; id: string; href?: string | null; label?: string | null }>
  }
}

type AttachmentEntityModule = {
  Attachment: new () => unknown
}

async function loadAttachmentEntity(): Promise<AttachmentEntityModule['Attachment']> {
  const mod = (await import(
    '@open-mercato/core/modules/attachments/data/entities'
  )) as AttachmentEntityModule
  return mod.Attachment
}

async function loadAttachmentMetadata(): Promise<AttachmentMetadataModule> {
  const mod = (await import(
    '@open-mercato/core/modules/attachments/lib/metadata'
  )) as AttachmentMetadataModule
  return mod
}

type AttachmentRow = {
  id: string
  entityId: string
  recordId: string
  fileName: string
  mimeType: string
  fileSize: number
  storageMetadata?: Record<string, unknown> | null
  url?: string
  content?: string | null
  tenantId?: string | null
  organizationId?: string | null
  partitionCode: string
  createdAt?: Date
}

function resolveEm(ctx: {
  container: { resolve: <T = unknown>(name: string) => T }
}): EntityManager {
  return ctx.container.resolve<EntityManager>('em')
}

const listInput = z.object({
  entityType: z.string().min(1).describe('Entity identifier (e.g. "customers:customer_person_profile").'),
  recordId: z.string().min(1).describe('Record identifier within that entity.'),
})

const listRecordAttachmentsTool = defineAiTool({
  name: 'attachments.list_record_attachments',
  displayName: 'List record attachments',
  description:
    'List attachments bound to a record, scoped to the caller tenant and organization. Returns metadata only (no bytes, no signed URL).',
  inputSchema: listInput,
  requiredFeatures: ['attachments.view'],
  tags: ['read', 'attachments'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = listInput.parse(rawInput)
    if (scope.denyAll) return { entityType: input.entityType, recordId: input.recordId, total: 0, items: [] }
    const em = resolveEm(ctx)
    const Attachment = await loadAttachmentEntity()
    const where = {
      entityId: input.entityType,
      recordId: input.recordId,
      ...scope.where,
    }
    const rows = await findWithDecryption<AttachmentRow>(
      em,
      Attachment as unknown as new () => AttachmentRow,
      where,
      { orderBy: { createdAt: 'desc' } },
      scope,
    )
    const visibleRows = await filterAiToolAttachments(ctx, scope, rows, 'metadata')
    return {
      entityType: input.entityType,
      recordId: input.recordId,
      total: visibleRows.length,
      items: visibleRows.map((row) => ({
        id: row.id,
        entityType: row.entityId,
        recordId: row.recordId,
        fileName: row.fileName,
        mediaType: row.mimeType,
        size: row.fileSize,
        partitionCode: row.partitionCode,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      })),
    }
  },
})

const readInput = z.object({
  attachmentId: z.string().uuid().describe('Attachment identifier.'),
  includeExtractedText: z
    .boolean()
    .optional()
    .describe('When true, include the stored extracted / OCR text if present (default false).'),
})

const readAttachmentTool = defineAiTool({
  name: 'attachments.read_attachment',
  displayName: 'Read attachment metadata',
  description:
    'Return attachment metadata, tags, assignments, and optionally the stored extracted text. Never returns raw bytes or signed URLs.',
  inputSchema: readInput,
  requiredFeatures: ['attachments.view'],
  tags: ['read', 'attachments'],
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = readInput.parse(rawInput)
    const notFound = { found: false as const, attachmentId: input.attachmentId }
    if (scope.denyAll) return notFound
    const em = resolveEm(ctx)
    const Attachment = await loadAttachmentEntity()
    const { readAttachmentMetadata } = await loadAttachmentMetadata()
    const row = await findOneWithDecryption<AttachmentRow>(
      em,
      Attachment as unknown as new () => AttachmentRow,
      { id: input.attachmentId, ...scope.where },
      undefined,
      scope,
    )
    const access = input.includeExtractedText === true ? 'metadata-and-read' : 'metadata'
    if (!row || (await filterAiToolAttachments(ctx, scope, [row], access)).length === 0) return notFound
    const metadata = readAttachmentMetadata(row.storageMetadata)
    return {
      found: true as const,
      id: row.id,
      entityType: row.entityId,
      recordId: row.recordId,
      fileName: row.fileName,
      mediaType: row.mimeType,
      size: row.fileSize,
      partitionCode: row.partitionCode,
      createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
      tags: metadata.tags ?? [],
      assignments: metadata.assignments ?? [],
      extractedText:
        input.includeExtractedText === true && typeof row.content === 'string' ? row.content : null,
      hasExtractedText: typeof row.content === 'string' && row.content.length > 0,
    }
  },
})

const transferInput = z.object({
  fromEntityType: z.string().min(1).describe('Current entity type of the source attachments.'),
  fromRecordId: z.string().min(1).describe('Current record id the attachments are bound to.'),
  toEntityType: z.string().min(1).describe('Target entity type (must match the source).'),
  toRecordId: z.string().min(1).describe('Target record id to re-bind the attachments to.'),
  attachmentIds: z
    .array(z.string().uuid())
    .min(1)
    .max(100)
    .optional()
    .describe('Optional subset; defaults to every attachment on the source record.'),
})

const transferRecordAttachmentsTool = defineAiTool({
  name: 'attachments.transfer_record_attachments',
  displayName: 'Transfer record attachments',
  description:
    'Move uploaded files from a temporary/draft record to a saved record. Mutation tool — agents with readOnly=true are blocked by the policy gate.',
  inputSchema: transferInput,
  isMutation: true,
  requiredFeatures: ['attachments.manage'],
  tags: ['write', 'attachments'],
  loadBeforeRecord: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = transferInput.parse(rawInput)
    if (input.fromEntityType !== input.toEntityType) {
      throw new CrudHttpError(
        400,
        'attachments.transfer_record_attachments requires fromEntityType and toEntityType to match',
      )
    }
    if (scope.denyAll || input.fromRecordId === input.toRecordId) return null
    const em = resolveEm(ctx)
    const Attachment = await loadAttachmentEntity()
    const where: Record<string, unknown> = {
      entityId: input.fromEntityType,
      recordId: input.fromRecordId,
      ...scope.where,
    }
    if (input.attachmentIds && input.attachmentIds.length > 0) {
      where.id = { $in: input.attachmentIds }
    }
    const candidates = await findWithDecryption<AttachmentRow>(
      em,
      Attachment as unknown as new () => AttachmentRow,
      where,
      { orderBy: { createdAt: 'desc' } },
      scope,
    )
    const byOrganization = new Map<string, AttachmentRow[]>()
    for (const row of candidates) {
      if (!row.organizationId || !isInAiToolScope(row, scope)) continue
      const group = byOrganization.get(row.organizationId) ?? []
      group.push(row)
      byOrganization.set(row.organizationId, group)
    }
    const allowedRows: AttachmentRow[] = []
    for (const [organizationId, group] of byOrganization) {
      const auth = resolveAiToolAttachmentActor(ctx, scope.tenantId, organizationId)
      if (!auth) continue
      const sourceDecision = await authorizeAttachmentParentEntityRequest({
        container: ctx.container,
        em,
        auth,
        entityId: input.fromEntityType,
        recordId: input.fromRecordId,
        action: 'manage',
        tenantId: scope.tenantId,
        organizationId,
      })
      if (!sourceDecision.ok) {
        throw new CrudHttpError(sourceDecision.status, await resolveAttachmentTransferDeniedMessage())
      }
      const targetDecision = await authorizeAttachmentParentEntityRequest({
        container: ctx.container,
        em,
        auth,
        entityId: input.toEntityType,
        recordId: input.toRecordId,
        action: 'manage',
        tenantId: scope.tenantId,
        organizationId,
      })
      if (!targetDecision.ok) {
        throw new CrudHttpError(targetDecision.status, await resolveAttachmentTransferDeniedMessage())
      }
      const { allowed } = await filterAttachmentRowsByOwnerAccess(
        { ...ctx, organizationId, em },
        group,
        'metadata',
      )
      allowedRows.push(...allowed)
    }
    if (allowedRows.length === 0) return null
    const sorted = [...allowedRows].sort((left, right) => left.id.localeCompare(right.id))
    return {
      recordId: input.toRecordId,
      entityType: input.toEntityType,
      recordVersion: null,
      operation: 'transfer',
      before: {
        recordId: input.fromRecordId,
        attachmentIds: null,
      },
      after: {
        recordId: input.toRecordId,
        attachmentIds: sorted.map((row) => row.id),
      },
      display: {
        fieldLabels: {
          recordId: 'Record',
          attachmentIds: 'Attachments',
        },
        after: {
          attachmentIds: sorted.map((row) => row.fileName).join(', '),
        },
      },
    }
  },
  handler: async (rawInput, ctx) => {
    const scope = await resolveAiToolScope(ctx)
    const input = transferInput.parse(rawInput)
    if (input.fromEntityType !== input.toEntityType) {
      throw new Error(
        'attachments.transfer_record_attachments requires fromEntityType and toEntityType to match',
      )
    }
    const transfer = {
      fromEntityType: input.fromEntityType,
      fromRecordId: input.fromRecordId,
      toEntityType: input.toEntityType,
      toRecordId: input.toRecordId,
    }
    if (scope.denyAll) return { transferred: 0, ...transfer }
    const service = ctx.container.resolve<AttachmentService>('attachmentService', { allowUnregistered: true })
    if (!service?.reassignScopedAttachments) return { transferred: 0, ...transfer }
    const reassignScopedAttachments = service.reassignScopedAttachments.bind(service)
    const em = resolveEm(ctx)
    const Attachment = await loadAttachmentEntity()
    const { ATTACHMENT_ROW_WRITE_LOCK } = await import('@open-mercato/core/modules/attachments/lib/access-rows')
    const where: Record<string, unknown> = {
      entityId: input.fromEntityType,
      recordId: input.fromRecordId,
      ...scope.where,
    }
    if (input.attachmentIds && input.attachmentIds.length > 0) {
      where.id = { $in: input.attachmentIds }
    }
    const rows = await em.transactional(async (transaction) => {
      const candidates = await findWithDecryption<AttachmentRow>(
        transaction,
        Attachment as unknown as new () => AttachmentRow,
        where,
        ATTACHMENT_ROW_WRITE_LOCK,
        scope,
      )
      const byOrganization = new Map<string, AttachmentRow[]>()
      for (const row of candidates) {
        if (!row.organizationId || !isInAiToolScope(row, scope)) continue
        const group = byOrganization.get(row.organizationId) ?? []
        group.push(row)
        byOrganization.set(row.organizationId, group)
      }
      const movedRows: AttachmentRow[] = []
      for (const [organizationId, group] of byOrganization) {
        const auth = resolveAiToolAttachmentActor(ctx, scope.tenantId, organizationId)
        if (!auth) continue
        const parentDecision = await authorizeAttachmentParentEntityRequest({
          container: ctx.container,
          em: transaction,
          auth,
          entityId: input.fromEntityType,
          recordId: input.fromRecordId,
          action: 'manage',
          tenantId: scope.tenantId,
          organizationId,
        })
        if (!parentDecision.ok) {
          throw new CrudHttpError(parentDecision.status, await resolveAttachmentTransferDeniedMessage())
        }
        const { allowed } = await filterAttachmentRowsByOwnerAccess({
          ...ctx, organizationId, em: transaction,
        }, group, 'metadata')
        if (!allowed.length) continue
        try {
          const moved = await reassignScopedAttachments({
            auth,
            attachmentIds: allowed.map((row) => row.id),
            expectedOwner: { entityId: input.fromEntityType, recordId: input.fromRecordId },
            destination: { entityId: input.toEntityType, recordId: input.toRecordId },
            moveAssignments: true,
          }, transaction)
          if (!moved) throw new Error('[internal] Attachment ownership changed during transfer')
        } catch (error) {
          if (!isCrudHttpError(error) || ![401, 403, 404, 504].includes(error.status)) throw error
          throw new CrudHttpError(error.status, await resolveAttachmentTransferDeniedMessage(), { cause: error })
        }
        movedRows.push(...allowed)
      }
      return movedRows
    })
    if (!rows.length) return { transferred: 0, ...transfer }
    return {
      transferred: rows.length,
      ...transfer,
      attachmentIds: rows.map((row) => row.id),
    }
  },
})

export const attachmentsAiTools: AiToolDefinition<any, any>[] = [
  listRecordAttachmentsTool,
  readAttachmentTool,
  transferRecordAttachmentsTool,
]

export default attachmentsAiTools
