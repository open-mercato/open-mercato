import {
  copyAttachmentsForForwardMessages,
  copyAttachmentsForForward,
  getMessageAttachments,
  linkLibraryAttachmentsToMessage,
  linkAttachmentsToMessage,
} from '../attachments'

class Attachment {}

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment,
}))

type AttachmentLike = {
  id: string
  tenantId: string
  organizationId: string | null
  fileName: string
  fileSize: number
  mimeType: string
  url: string
  entityId?: string
  recordId?: string
  storageDriver?: string
  storagePath?: string
  storageMetadata?: Record<string, unknown> | null
  partitionCode?: string | null
}

function createEm(overrides: Partial<Record<'find' | 'findOne' | 'create' | 'persist' | 'flush', jest.Mock>> = {}) {
  const lockQuery = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    forUpdate: jest.fn().mockReturnThis(),
    execute: jest.fn(async () => ['att-1', 'att-2', 'att-global', 'att-bad'].map((id) => ({ id }))),
  }
  return {
    find: overrides.find ?? jest.fn(),
    findOne: overrides.findOne ?? jest.fn(),
    create: overrides.create ?? jest.fn((_entity, payload) => payload),
    persist: overrides.persist ?? jest.fn(),
    flush: overrides.flush ?? jest.fn(async () => {}),
    isInTransaction: jest.fn(() => true),
    transactional: jest.fn(),
    getKysely: () => ({ selectFrom: () => lockQuery }),
    lockQuery,
  }
}

describe('messages attachments helpers', () => {
  it('skips linking when attachment list is empty', async () => {
    const em = createEm()

    await linkAttachmentsToMessage(
      em as never,
      'message-1',
      [],
      'org-1',
      'tenant-1',
    )

    expect(em.find).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('links attachments with org scope fallback and flushes', async () => {
    const attachments: AttachmentLike[] = [
      {
        id: 'att-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        fileName: 'a.pdf',
        fileSize: 1,
        mimeType: 'application/pdf',
        url: 'https://example/a.pdf',
      },
    ]

    const em = createEm({
      find: jest.fn(async () => attachments),
    })

    await linkAttachmentsToMessage(
      em as never,
      'message-1',
      ['att-1'],
      'org-1',
      'tenant-1',
    )

    expect(em.find).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        id: { $in: ['att-1'] },
        tenantId: 'tenant-1',
        $or: [{ organizationId: 'org-1' }, { organizationId: null }],
      }),
      expect.objectContaining({ refresh: true, lockMode: expect.anything() }),
    )
    expect(attachments[0].entityId).toBe('messages:message')
    expect(attachments[0].recordId).toBe('message-1')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('returns mapped attachments for message', async () => {
    const em = createEm({
      find: jest.fn(async () => [
        {
          id: 'att-1',
          fileName: 'invoice.pdf',
          fileSize: 1024,
          mimeType: 'application/pdf',
          url: '/files/invoice.pdf',
        },
      ]),
    })

    const result = await getMessageAttachments(
      em as never,
      'message-1',
      null,
      'tenant-1',
    )

    expect(em.find).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        entityId: 'messages:message',
        recordId: 'message-1',
        tenantId: 'tenant-1',
        organizationId: null,
      }),
    )
    expect(result).toEqual([
      {
        id: 'att-1',
        fileName: 'invoice.pdf',
        fileSize: 1024,
        mimeType: 'application/pdf',
        url: '/files/invoice.pdf',
      },
    ])
  })

  it('links library attachments by temporary record id', async () => {
    const attachments: AttachmentLike[] = [
      {
        id: 'att-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        fileName: 'draft.pdf',
        fileSize: 16,
        mimeType: 'application/pdf',
        url: '/files/draft.pdf',
        entityId: 'attachments:library',
        recordId: 'messages-composer:temp-1',
      },
    ]

    const em = createEm({
      find: jest.fn(async () => attachments),
    })

    await linkLibraryAttachmentsToMessage(
      em as never,
      'message-1',
      'messages-composer:temp-1',
      'org-1',
      'tenant-1',
    )

    expect(em.find).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        entityId: 'attachments:library',
        recordId: 'messages-composer:temp-1',
        tenantId: 'tenant-1',
        $or: [{ organizationId: 'org-1' }, { organizationId: null }],
      }),
      expect.objectContaining({ refresh: true, lockMode: expect.anything() }),
    )
    expect(attachments[0].entityId).toBe('messages:message')
    expect(attachments[0].recordId).toBe('message-1')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('copies attachments for forward and persists clones', async () => {
    const sourceAttachment = {
      id: 'att-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      fileName: 'contract.pdf',
      mimeType: 'application/pdf',
      fileSize: 12,
      storageDriver: 'local',
      storagePath: '/tmp/contract.pdf',
      storageMetadata: { key: 'v' },
      url: '/f/contract.pdf',
      partitionCode: 'messages',
    }

    const em = createEm({
      find: jest.fn(async (_entity, where) => {
        const ids = (where.$and?.[0] ?? where).recordId?.$in as string[] | undefined
        if (ids?.includes('source-msg')) {
          return [sourceAttachment]
        }
        return []
      }),
    })

    const copiedCount = await copyAttachmentsForForward(
      em as never,
      'source-msg',
      'target-msg',
      'tenant-1',
    )

    expect(copiedCount).toBe(1)
    expect(em.create).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        entityId: 'messages:message',
        recordId: 'target-msg',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        fileName: 'contract.pdf',
      }),
    )
    expect(em.persist).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
    const sourceFilter = { entityId: 'messages:message', recordId: { $in: ['source-msg'] }, tenantId: 'tenant-1' }
    expect(em.find).toHaveBeenNthCalledWith(2, Attachment, {
      $and: [sourceFilter, { id: { $in: ['att-1'] } }],
    }, { refresh: true })
    expect(em.lockQuery.where).toHaveBeenCalledWith('storage_path', '=', sourceAttachment.storagePath)
    expect(em.lockQuery.execute.mock.invocationCallOrder[0]).toBeLessThan(em.find.mock.invocationCallOrder[1])
    expect(em.find.mock.invocationCallOrder[1]).toBeLessThan(em.persist.mock.invocationCallOrder[0])
    expect(em.transactional).not.toHaveBeenCalled()
  })

  it('skips a deleted source within the transaction it starts for a standalone forward', async () => {
    const source = { id: 'att-1', partitionCode: 'messages', storagePath: 'fixture/notes.txt' }
    const tx = createEm({ find: jest.fn().mockResolvedValue([source]) })
    tx.lockQuery.execute.mockResolvedValue([])
    const em = createEm()
    em.isInTransaction.mockReturnValue(false)
    em.transactional.mockImplementation(async (run) => run(tx))

    await expect(copyAttachmentsForForward(em as never, 'source-msg', 'target-msg', 'tenant-1')).resolves.toBe(0)

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.find).not.toHaveBeenCalled()
    expect(tx.lockQuery.forUpdate).toHaveBeenCalledTimes(1)
    expect(tx.find).toHaveBeenCalledTimes(1)
    expect(tx.persist).not.toHaveBeenCalled()
    expect(tx.flush).not.toHaveBeenCalled()
  })

  it('inherits the source attachment scope pair rather than a caller-supplied org', async () => {
    const globalAttachment = {
      id: 'att-global',
      tenantId: null,
      organizationId: null,
      fileName: 'global.pdf',
      mimeType: 'application/pdf',
      fileSize: 12,
      storageDriver: 'local',
      storagePath: '/tmp/global.pdf',
      storageMetadata: null,
      url: '/f/global.pdf',
      partitionCode: 'messages',
    }

    const em = createEm({
      find: jest.fn(async () => [globalAttachment]),
    })

    const copiedCount = await copyAttachmentsForForward(
      em as never,
      'source-msg',
      'target-msg',
      'tenant-1',
    )

    expect(copiedCount).toBe(1)
    expect(em.create).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        recordId: 'target-msg',
        organizationId: null,
        tenantId: null,
        fileName: 'global.pdf',
      }),
    )
  })

  it('skips partial-null source rows instead of propagating an invalid scope', async () => {
    const partialNullAttachment = {
      id: 'att-bad',
      tenantId: 'tenant-1',
      organizationId: null,
      fileName: 'orphan.pdf',
      mimeType: 'application/pdf',
      fileSize: 12,
      storageDriver: 'local',
      storagePath: '/tmp/orphan.pdf',
      storageMetadata: null,
      url: '/f/orphan.pdf',
      partitionCode: 'messages',
    }

    const em = createEm({
      find: jest.fn(async () => [partialNullAttachment]),
    })

    const copiedCount = await copyAttachmentsForForward(
      em as never,
      'source-msg',
      'target-msg',
      'tenant-1',
    )

    expect(copiedCount).toBe(0)
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('copies and deduplicates attachments for forward across thread slice message ids', async () => {
    const firstAttachment = {
      id: 'att-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      fileName: 'one.txt',
      mimeType: 'text/plain',
      fileSize: 12,
      storageDriver: 'local',
      storagePath: '/tmp/one.txt',
      storageMetadata: null,
      url: '/f/one.txt',
      partitionCode: 'messages',
    }
    const duplicateOfFirst = { ...firstAttachment }
    const secondAttachment = {
      ...firstAttachment,
      id: 'att-2',
      fileName: 'two.txt',
      storagePath: '/tmp/two.txt',
      url: '/f/two.txt',
    }

    const em = createEm({
      find: jest.fn(async (_entity, where) => {
        const ids = (where.$and?.[0] ?? where).recordId?.$in as string[] | undefined
        if (!ids?.includes('source-1') || !ids?.includes('source-2')) return []
        return [firstAttachment, duplicateOfFirst, secondAttachment]
      }),
    })

    const copiedCount = await copyAttachmentsForForwardMessages(
      em as never,
      ['source-1', 'source-2'],
      'target-msg',
      'tenant-1',
    )

    expect(copiedCount).toBe(2)
    expect(em.find).toHaveBeenNthCalledWith(
      1,
      Attachment,
      expect.objectContaining({
        entityId: 'messages:message',
        recordId: { $in: ['source-1', 'source-2'] },
        tenantId: 'tenant-1',
      }),
      { fields: ['id', 'partitionCode', 'storagePath'] },
    )
    expect(em.lockQuery.forUpdate).toHaveBeenCalledTimes(1)
    expect(em.lockQuery.execute).toHaveBeenCalledTimes(1)
    expect(em.lockQuery.orderBy.mock.calls).toEqual([['partition_code'], ['storage_path'], ['id']])
    expect(em.persist.mock.calls.map(([copy]) => copy.storagePath)).toEqual([firstAttachment.storagePath, secondAttachment.storagePath])
    expect(em.persist).toHaveBeenCalledTimes(2)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('rewrites source messages:message assignments to the forwarded target message while preserving other metadata', async () => {
    const sourceAttachment = {
      id: 'att-1',
      recordId: 'source-msg',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      fileName: 'contract.pdf',
      mimeType: 'application/pdf',
      fileSize: 12,
      storageDriver: 'local',
      storagePath: '/tmp/contract.pdf',
      storageMetadata: {
        tags: ['confidential'],
        assignments: [
          { type: 'messages:message', id: 'source-msg', label: 'Original' },
          { type: 'customers:customer_company', id: 'company-1' },
        ],
      },
      url: '/f/contract.pdf',
      partitionCode: 'privateAttachments',
    }

    const em = createEm({
      find: jest.fn(async () => [sourceAttachment]),
    })

    const copiedCount = await copyAttachmentsForForward(
      em as never,
      'source-msg',
      'target-msg',
      'tenant-1',
    )

    expect(copiedCount).toBe(1)
    expect(em.create).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        entityId: 'messages:message',
        recordId: 'target-msg',
        storageMetadata: {
          tags: ['confidential'],
          assignments: [
            { type: 'messages:message', id: 'target-msg', label: 'Original' },
            { type: 'customers:customer_company', id: 'company-1' },
          ],
        },
      }),
    )
    // Source attachment metadata must not be mutated in place
    expect(sourceAttachment.storageMetadata.assignments[0].id).toBe('source-msg')
  })

  it('rewrites a stale messages:message assignment when moving an attachment between messages', async () => {
    const attachments: AttachmentLike[] = [
      {
        id: 'att-1',
        entityId: 'messages:message',
        recordId: 'old-message',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        fileName: 'a.txt',
        fileSize: 4,
        mimeType: 'text/plain',
        url: '/api/attachments/file/att-1',
        storageMetadata: {
          assignments: [{ type: 'messages:message', id: 'old-message' }],
        },
      },
    ]
    const em = createEm({ find: jest.fn(async () => attachments) })

    await linkAttachmentsToMessage(em as never, 'new-message', ['att-1'], 'org-1', 'tenant-1')

    expect(attachments[0].entityId).toBe('messages:message')
    expect(attachments[0].recordId).toBe('new-message')
    expect(attachments[0].storageMetadata).toEqual({
      assignments: [{ type: 'messages:message', id: 'new-message' }],
    })
  })
})
