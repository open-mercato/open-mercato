import type { AttachmentService } from '../attachment-service'
import { createAttachmentsPrivacyHandler } from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '44444444-4444-4444-8444-444444444444'

describe('attachments postErase driver', () => {
  it('delegates to deleteByIds, reports shared files as other_party, and returns failed IDs in pending', async () => {
    const deleteByIds = jest.fn(async () => ({
      deleted: 2,
      skippedShared: ['att-shared'],
      failedIds: ['att-retry'],
    }))
    const handler = createAttachmentsPrivacyHandler({
      validateUpload: jest.fn(),
      createScoped: jest.fn(),
      readScoped: jest.fn(),
      deleteByIds,
    } as unknown as AttachmentService)

    const result = await handler.postErase(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'hard_delete',
        subjects: [{ kind: 'customers:person', id: PERSON_ID }],
        touchedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        deletedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        anonymizedRefs: [],
        filesToDelete: ['att-1', 'att-2', 'att-shared', 'att-retry'],
      },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(deleteByIds).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      ['att-1', 'att-2', 'att-shared', 'att-retry'],
      expect.objectContaining({
        dryRun: false,
        touchedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        requirePrimaryOwnerInTouchedRefs: true,
      }),
    )
    expect(result.deleted).toBe(2)
    expect(result.retained).toEqual([
      { table: 'attachments', count: 1, reason: 'other_party', retainedUntil: null },
    ])
    expect(result.pending).toEqual({ fileIds: ['att-retry'] })
  })

  it('uses previousPending.fileIds on retry', async () => {
    const deleteByIds = jest.fn(async () => ({
      deleted: 1,
      skippedShared: [],
      failedIds: [],
    }))
    const handler = createAttachmentsPrivacyHandler({
      validateUpload: jest.fn(),
      createScoped: jest.fn(),
      readScoped: jest.fn(),
      deleteByIds,
    } as unknown as AttachmentService)

    const result = await handler.postErase(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        mode: 'hard_delete',
        subjects: [{ kind: 'customers:person', id: PERSON_ID }],
        touchedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        deletedRefs: [{ entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID }],
        anonymizedRefs: [],
        attachmentOwnerRefs: [{ entityType: 'ai-chat-draft', recordId: 'batch-1', organizationId: ORG_ID }],
        filesToDelete: ['att-1', 'att-retry'],
      },
      { dryRun: false, mode: 'hard_delete', previousPending: { fileIds: ['att-retry'] } },
    )

    expect(deleteByIds).toHaveBeenCalledWith(
      { tenantId: TENANT_ID, organizationId: ORG_ID },
      ['att-retry'],
      expect.objectContaining({
        dryRun: false,
        touchedRefs: [
          { entityType: 'customers:customer_entity', recordId: PERSON_ID, organizationId: ORG_ID },
          { entityType: 'ai-chat-draft', recordId: 'batch-1', organizationId: ORG_ID },
        ],
        requirePrimaryOwnerInTouchedRefs: true,
      }),
    )
    expect(result.deleted).toBe(1)
    expect(result.pending).toBeNull()
  })
})
