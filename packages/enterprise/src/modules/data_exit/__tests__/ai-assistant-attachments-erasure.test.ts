import {
  AiAgentRun,
  AiAgentRunStep,
  AiAgentRunToolCall,
  AiChatConversation,
  AiChatConversationParticipant,
  AiChatMessage,
  AiModerationFlag,
  AiPendingAction,
  AiTokenUsageEvent,
} from '@open-mercato/ai-assistant/modules/ai_assistant/data/entities'
import { createAiAssistantPrivacyHandler } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/privacy'
import { Attachment, AttachmentPrivacyCleanup } from '@open-mercato/core/modules/attachments/data/entities'
import { withUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { DefaultAttachmentService } from '@open-mercato/core/modules/attachments/lib/attachment-service'
import { createAttachmentsPrivacyHandler } from '@open-mercato/core/modules/attachments/lib/privacy'
import type { EntityManager } from '@mikro-orm/postgresql'

jest.mock('@open-mercato/core/modules/attachments/lib/ocrQueue', () => ({
  requestOcrProcessing: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/thumbnailCache', () => ({
  clearAttachmentThumbnailCache: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/attachments/lib/documentStructure/purge', () => ({
  purgeDocumentStructure: jest.fn(async () => ({ extractionCount: 0, sectionCount: 0, indexedSectionIds: [] })),
  enqueuePurgedSectionSearchDelete: jest.fn(async () => undefined),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const TARGET_USER_ID = '33333333-3333-4333-8333-333333333331'
const OTHER_USER_ID = '33333333-3333-4333-8333-333333333332'

describe('ai_assistant eraseSubject -> attachments.files postErase (real DefaultAttachmentService.deleteByIds)', () => {
  it('deletes user ai-chat-draft attachments while preserving shared and other-user draft attachments', async () => {
    const targetDraftAttId = '55555555-5555-4555-8555-555555555501'
    const pendingDraftAttId = '55555555-5555-4555-8555-555555555502'
    const sharedDraftAttId = '55555555-5555-4555-8555-555555555503'
    const otherUserDraftAttId = '55555555-5555-4555-8555-555555555504'

    const targetConv = Object.assign(new AiChatConversation(), {
      id: '66666666-6666-4666-8666-666666666601',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      conversationId: 'conv-target',
      agentId: 'crm',
      ownerUserId: TARGET_USER_ID,
    })
    const targetMsg = Object.assign(new AiChatMessage(), {
      id: '66666666-6666-4666-8666-666666666602',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      conversationId: 'conv-target',
      role: 'user',
      content: 'Uploaded two chat files',
      attachmentIds: [targetDraftAttId, sharedDraftAttId],
      createdByUserId: TARGET_USER_ID,
    })
    const targetPending = Object.assign(new AiPendingAction(), {
      id: '66666666-6666-4666-8666-666666666603',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'crm',
      toolName: 'attach_doc',
      conversationId: 'conv-target',
      attachmentIds: [pendingDraftAttId],
      createdByUserId: TARGET_USER_ID,
      status: 'confirmed',
    })
    const otherUserConv = Object.assign(new AiChatConversation(), {
      id: '66666666-6666-4666-8666-666666666611',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      conversationId: 'conv-other',
      agentId: 'crm',
      ownerUserId: OTHER_USER_ID,
    })
    const otherUserMsg = Object.assign(new AiChatMessage(), {
      id: '66666666-6666-4666-8666-666666666612',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      conversationId: 'conv-other',
      role: 'user',
      content: 'Other user chat file',
      attachmentIds: [otherUserDraftAttId],
      createdByUserId: OTHER_USER_ID,
    })

    const uploader = { sub: TARGET_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID }
    // Actual Attachment rows as persisted by packages/ui/src/ai/upload-adapter.ts (entityId = 'ai-chat-draft', per-batch recordId)
    const attachments: Attachment[] = [
      Object.assign(new Attachment(), {
        id: targetDraftAttId,
        entityId: 'ai-chat-draft',
        recordId: 'batch-target-msg',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        partitionCode: 'privateAttachments',
        fileName: 'target-chat.png',
        mimeType: 'image/png',
        fileSize: 128,
        storagePath: 'ai/target-chat.png',
        url: `/api/attachments/file/${targetDraftAttId}`,
        storageMetadata: withUploadProvenance({ assignments: [{ type: 'ai-chat-draft', id: 'batch-target-msg' }] }, uploader),
        createdAt: new Date('2026-01-01T00:00:00Z'),
      }),
      Object.assign(new Attachment(), {
        id: pendingDraftAttId,
        entityId: 'ai-chat-draft',
        recordId: 'batch-target-pending',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        partitionCode: 'privateAttachments',
        fileName: 'pending-chat.pdf',
        mimeType: 'application/pdf',
        fileSize: 256,
        storagePath: 'ai/pending-chat.pdf',
        url: `/api/attachments/file/${pendingDraftAttId}`,
        storageMetadata: withUploadProvenance({}, uploader),
        createdAt: new Date('2026-01-01T00:01:00Z'),
      }),
      Object.assign(new Attachment(), {
        id: sharedDraftAttId,
        entityId: 'ai-chat-draft',
        recordId: 'batch-shared',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        partitionCode: 'privateAttachments',
        fileName: 'shared-chat.pdf',
        mimeType: 'application/pdf',
        fileSize: 512,
        storagePath: 'ai/shared-chat.pdf',
        url: `/api/attachments/file/${sharedDraftAttId}`,
        storageMetadata: withUploadProvenance({
          assignments: [
            { type: 'ai-chat-draft', id: 'batch-shared' },
            { type: 'sales:sales_order', id: 'order-untouched-1' },
          ],
        }, uploader),
        createdAt: new Date('2026-01-01T00:02:00Z'),
      }),
      Object.assign(new Attachment(), {
        id: otherUserDraftAttId,
        entityId: 'ai-chat-draft',
        recordId: 'batch-other-user',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        partitionCode: 'privateAttachments',
        fileName: 'other-user-chat.png',
        mimeType: 'image/png',
        fileSize: 64,
        storagePath: 'ai/other-user-chat.png',
        url: `/api/attachments/file/${otherUserDraftAttId}`,
        storageMetadata: { assignments: [{ type: 'ai-chat-draft', id: 'batch-other-user' }] },
        createdAt: new Date('2026-01-01T00:03:00Z'),
      }),
    ]

    const pendingCleanups = new Map<string, AttachmentPrivacyCleanup>()
    const deletedPaths: string[] = []
    const driver = {
      key: 'local',
      store: jest.fn(),
      read: jest.fn(),
      delete: jest.fn(async (_partition: string, storagePath: string) => {
        deletedPaths.push(storagePath)
      }),
      deleteStrict: jest.fn(async (_partition: string, storagePath: string) => {
        deletedPaths.push(storagePath)
      }),
    }

    const matchesOrClauses = (
      row: { createdByUserId?: string | null; conversationId?: string | null; organizationId?: string | null },
      where: Record<string, unknown>,
    ): boolean => {
      const orClauses = (where.$or as Array<Record<string, unknown>> | undefined) ?? [where]
      return orClauses.some((clause) => {
        if (typeof clause.createdByUserId === 'string' && row.createdByUserId === clause.createdByUserId) return true
        return typeof clause.conversationId === 'string'
          && row.conversationId === clause.conversationId
          && row.organizationId === clause.organizationId
      })
    }

    const aiEm = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Attachment) {
          const ids = (where.id as { $in: string[] }).$in
          return attachments.filter(row => row.tenantId === where.tenantId
            && row.organizationId === where.organizationId && ids.includes(row.id))
        }
        if (entity === AiChatConversation) {
          return [targetConv, otherUserConv].filter((c) => c.ownerUserId === where.ownerUserId)
        }
        if (entity === AiChatMessage) {
          return [targetMsg, otherUserMsg].filter((m) => matchesOrClauses(m, where))
        }
        if (entity === AiPendingAction) {
          return [targetPending].filter((a) => matchesOrClauses(a, where))
        }
        if (
          entity === AiChatConversationParticipant ||
          entity === AiTokenUsageEvent ||
          entity === AiModerationFlag ||
          entity === AiAgentRun ||
          entity === AiAgentRunStep ||
          entity === AiAgentRunToolCall
        ) {
          return []
        }
        return []
      }),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(aiEm)),
      nativeDelete: jest.fn(async () => 1),
    }

    const attachmentEm: Record<string, unknown> = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Attachment) {
          const ids = (where.id as { $in?: string[] } | undefined)?.$in
          if (ids) return attachments.filter((row) => ids.includes(row.id))
          if (typeof where.partitionCode === 'string' && typeof where.storagePath === 'string') {
            return attachments.filter(
              (row) => row.partitionCode === where.partitionCode && row.storagePath === where.storagePath,
            )
          }
        }
        return []
      }),
      findOne: jest.fn(async (entity: unknown, where: { id?: string }) => {
        if (entity === AttachmentPrivacyCleanup) return pendingCleanups.get(where.id ?? '') ?? null
        if (entity === Attachment) return attachments.find((row) => row.id === where.id) ?? null
        return null
      }),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => Object.assign(new AttachmentPrivacyCleanup(), data)),
      persist: jest.fn((receipt: AttachmentPrivacyCleanup) => {
        pendingCleanups.set(receipt.id, receipt)
      }),
      remove: jest.fn((entry: Attachment | AttachmentPrivacyCleanup) => {
        const idx = attachments.indexOf(entry as Attachment)
        if (idx >= 0) attachments.splice(idx, 1)
        else pendingCleanups.delete(entry.id)
      }),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(attachmentEm)),
      getKysely: jest.fn(() => ({
        selectFrom: () => {
          const filters: Array<{ col: string; val: unknown }> = []
          const builder: Record<string, unknown> = {
            select: () => builder,
            where: (col: string, _op: string, val: unknown) => {
              filters.push({ col, val })
              return builder
            },
            orderBy: () => builder,
            forUpdate: () => builder,
            execute: async () =>
              attachments
                .filter((row) =>
                  filters.every((f) => {
                    if (f.col === 'partition_code') return row.partitionCode === f.val
                    if (f.col === 'storage_path') return row.storagePath === f.val
                    return true
                  }),
                )
                .map((row) => ({ id: row.id })),
          }
          return builder
        },
      })),
    }
    attachmentEm.fork = jest.fn(() => attachmentEm)

    const aiHandler = createAiAssistantPrivacyHandler(aiEm as unknown as EntityManager)
    const attachmentService = new DefaultAttachmentService(attachmentEm as unknown as EntityManager, {
      resolveForPartition: async () => driver,
      resolveForAttachment: () => driver,
    } as never)
    const attachmentsHandler = createAttachmentsPrivacyHandler(attachmentService)

    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const aiEraseResult = await aiHandler.eraseSubject!(
      { scope, subject: { kind: 'auth:user', id: TARGET_USER_ID }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )

    // Verify ai_assistant emitted verified owned upload primary-owner refs in attachmentOwnerRefs (NEVER in touched, so audit/search/query_index never see caller-chosen draft recordIds)
    expect(aiEm.transactional).toHaveBeenCalledTimes(1)
    expect(aiEm.nativeDelete).toHaveBeenCalledWith(AiChatMessage, {
      ...scope, id: { $in: [targetMsg.id] },
    })
    expect(aiEraseResult.filesToDelete.sort()).toEqual(
      [targetDraftAttId, pendingDraftAttId, sharedDraftAttId].sort(),
    )
    expect(aiEraseResult.touched.some((ref) => ref.entityType === 'ai-chat-draft')).toBe(false)
    expect(aiEraseResult.attachmentOwnerRefs).toEqual(expect.arrayContaining([
      { entityType: 'ai-chat-draft', recordId: 'batch-target-msg', organizationId: ORG_ID },
      { entityType: 'ai-chat-draft', recordId: 'batch-target-pending', organizationId: ORG_ID },
      { entityType: 'ai-chat-draft', recordId: 'batch-shared', organizationId: ORG_ID },
    ]))
    expect(aiEraseResult.attachmentOwnerRefs?.some((ref) => ref.recordId === 'batch-other-user')).toBe(false)

    // Defense-in-depth: even if another user's attachment ID is injected into postContext.filesToDelete,
    // attachments.postErase enforces requirePrimaryOwnerInTouchedRefs and refuses to delete it.
    const postContext = {
      scope,
      mode: 'hard_delete' as const,
      subjects: [{ kind: 'auth:user', id: TARGET_USER_ID }],
      touchedRefs: aiEraseResult.touched.map((ref) => ({ ...ref, organizationId: ref.organizationId ?? null })),
      deletedRefs: (aiEraseResult.deletedRefs ?? []).map((ref) => ({ ...ref, organizationId: ref.organizationId ?? null })),
      anonymizedRefs: [],
      attachmentOwnerRefs: (aiEraseResult.attachmentOwnerRefs ?? []).map((ref) => ({ ...ref, organizationId: ref.organizationId ?? null })),
      filesToDelete: [...aiEraseResult.filesToDelete, otherUserDraftAttId],
    }

    // Dry run plans deleting the 2 non-shared ai-chat-draft attachments and retaining shared + foreign controls
    const dryRunPost = await attachmentsHandler.postErase(postContext, { dryRun: true, mode: 'hard_delete' })
    expect(dryRunPost.deleted).toBe(2)
    expect(dryRunPost.retained).toEqual([
      { table: 'attachments', count: 2, reason: 'other_party', retainedUntil: null },
    ])

    // Real postErase deletes targetDraftAttId + pendingDraftAttId and preserves sharedDraftAttId + otherUserDraftAttId
    const appliedPost = await attachmentsHandler.postErase(postContext, { dryRun: false, mode: 'hard_delete' })
    expect(appliedPost.deleted).toBe(2)
    expect(appliedPost.retained).toEqual([
      { table: 'attachments', count: 2, reason: 'other_party', retainedUntil: null },
    ])
    expect(appliedPost.pending).toBeNull()

    expect(attachments.map((row) => row.id).sort()).toEqual([sharedDraftAttId, otherUserDraftAttId].sort())
    expect(deletedPaths.sort()).toEqual(['ai/pending-chat.pdf', 'ai/target-chat.png'])
  })
})
