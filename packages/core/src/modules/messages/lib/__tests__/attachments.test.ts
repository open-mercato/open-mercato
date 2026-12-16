import {
  copyAttachmentsForForwardMessages,
  copyAttachmentsForForward,
  getMessageAttachments,
  getMessageEmailAttachments,
  linkLibraryAttachmentsToMessage,
  linkAttachmentsToMessage,
} from '../attachments'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { assertMessageAttachmentSources } from '../attachmentAccess'

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
}))
jest.mock('../attachmentAccess', () => ({
  ...jest.requireActual('../attachmentAccess'),
  assertMessageAttachmentSources: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.find(...args.slice(0, 3)),
}))

type AttachmentLike = {
  id: string
  tenantId: string | null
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

const access = {
  auth: { sub: 'actor-1', tenantId: 'tenant-1', orgId: 'org-1' },
  container: {},
} as never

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
  beforeEach(() => jest.clearAllMocks())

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

  it('links own library staging with exact organization scope and flushes', async () => {
    const attachments: AttachmentLike[] = [
      {
        id: 'att-1',
        entityId: 'attachments:library',
        recordId: 'messages-composer:temp-1',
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
      access,
    )

    expect(em.find).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        id: { $in: ['att-1'] },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
      expect.objectContaining({ refresh: true, lockMode: expect.anything() }),
    )
    expect(assertMessageAttachmentSources).toHaveBeenCalled()
    expect(attachments[0].entityId).toBe('messages:message')
    expect(attachments[0].recordId).toBe('message-1')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('returns mapped attachments for message with exact organization scope', async () => {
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

  it('includes attachmentId in email attachment descriptors', async () => {
    const em = createEm({
      find: jest.fn(async () => [
        {
          id: 'att-1',
          fileName: 'invoice.pdf',
          fileSize: 1024,
          mimeType: 'application/pdf',
          partitionCode: 'privateAttachments',
          storagePath: 'private/invoice.pdf',
          storageDriver: 'local',
        },
      ]),
    })

    const result = await getMessageEmailAttachments(em as never, 'message-1', 'org-1', 'tenant-1')

    expect(em.find).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        entityId: 'messages:message',
        recordId: 'message-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
    )
    expect(result).toEqual([
      {
        attachmentId: 'att-1',
        fileName: 'invoice.pdf',
        fileSize: 1024,
        mimeType: 'application/pdf',
        partitionCode: 'privateAttachments',
        storagePath: 'private/invoice.pdf',
        storageDriver: 'local',
      },
    ])
  })

  it('links library attachments by temporary record id under exact org scope', async () => {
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
      access,
    )

    expect(em.find).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        entityId: 'attachments:library',
        recordId: 'messages-composer:temp-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
      expect.objectContaining({ refresh: true, lockMode: expect.anything() }),
    )
    expect(assertMessageAttachmentSources).toHaveBeenCalled()
    expect(attachments[0].entityId).toBe('messages:message')
    expect(attachments[0].recordId).toBe('message-1')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('copies attachments for forward with fresh id and download url while locking sources', async () => {
    const sourceAttachment = {
      id: 'att-1',
      entityId: 'messages:message',
      recordId: 'source-msg',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      fileName: 'contract.pdf',
      mimeType: 'application/pdf',
      fileSize: 12,
      storageDriver: 'local',
      storagePath: '/tmp/contract.pdf',
      storageMetadata: { key: 'v' },
      url: '/api/attachments/file/att-1',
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
      access,
    )

    expect(copiedCount).toBe(1)
    expect(assertMessageAttachmentSources).toHaveBeenCalledWith(
      em,
      [sourceAttachment],
      'org-1',
      'tenant-1',
      access,
      'read',
      [expect.objectContaining({ entityId: 'messages:message', recordId: 'target-msg' })],
    )
    const created = em.create.mock.calls[0][1] as { id: string; url: string; storageMetadata: Record<string, unknown> }
    expect(created.id).not.toBe('att-1')
    expect(created.url).toBe(`/api/attachments/file/${created.id}`)
    expect(created).toMatchObject({
      entityId: 'messages:message',
      recordId: 'target-msg',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      fileName: 'contract.pdf',
      storageMetadata: {
        key: 'v',
        __openMercatoUpload: {
          principalId: 'actor-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        },
      },
    })
    expect(em.persist).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
    const sourceFilter = {
      entityId: 'messages:message',
      recordId: { $in: ['source-msg'] },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    }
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

    await expect(copyAttachmentsForForward(em as never, 'source-msg', 'target-msg', 'tenant-1', access)).resolves.toBe(0)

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
      entityId: 'messages:message',
      recordId: 'source-msg',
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
      access,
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
      entityId: 'messages:message',
      recordId: 'source-msg',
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
      access,
    )

    expect(copiedCount).toBe(0)
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('copies and deduplicates attachments for forward across thread slice message ids', async () => {
    const firstAttachment = {
      id: 'att-1',
      entityId: 'messages:message',
      recordId: 'source-1',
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
      access,
    )

    expect(copiedCount).toBe(2)
    expect(em.find).toHaveBeenNthCalledWith(
      1,
      Attachment,
      expect.objectContaining({
        entityId: 'messages:message',
        recordId: { $in: ['source-1', 'source-2'] },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
      { fields: ['id', 'partitionCode', 'storagePath'] },
    )
    expect(em.lockQuery.forUpdate).toHaveBeenCalledTimes(1)
    expect(em.lockQuery.execute).toHaveBeenCalledTimes(1)
    expect(em.lockQuery.orderBy.mock.calls).toEqual([['id']])
    expect(em.persist.mock.calls.map(([copy]) => copy.storagePath)).toEqual([firstAttachment.storagePath, secondAttachment.storagePath])
    expect(em.persist).toHaveBeenCalledTimes(2)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('rewrites source messages:message assignments to the forwarded target message while preserving other metadata', async () => {
    const sourceAttachment = {
      id: 'att-1',
      entityId: 'messages:message',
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
      access,
    )

    expect(copiedCount).toBe(1)
    expect(em.create).toHaveBeenCalledWith(
      Attachment,
      expect.objectContaining({
        entityId: 'messages:message',
        recordId: 'target-msg',
        storageMetadata: expect.objectContaining({
          tags: ['confidential'],
          assignments: [
            { type: 'messages:message', id: 'target-msg', label: 'Original' },
            { type: 'customers:customer_company', id: 'company-1' },
          ],
          __openMercatoUpload: {
            principalId: 'actor-1',
            tenantId: 'tenant-1',
            organizationId: 'org-1',
          },
        }),
      }),
    )
    // Source attachment metadata must not be mutated in place
    expect(sourceAttachment.storageMetadata.assignments[0].id).toBe('source-msg')
  })

  it('copies a readable message attachment with fresh id, url, and rewritten assignment without mutating the source', async () => {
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
        partitionCode: 'privateAttachments',
        storageDriver: 'local',
        storagePath: 'private/a.txt',
        storageMetadata: {
          assignments: [{ type: 'messages:message', id: 'old-message' }],
        },
      },
    ]
    const em = createEm({ find: jest.fn(async () => attachments) })

    await linkAttachmentsToMessage(em as never, 'new-message', ['att-1'], 'org-1', 'tenant-1', access)

    expect(attachments[0].entityId).toBe('messages:message')
    expect(attachments[0].recordId).toBe('old-message')
    expect(attachments[0].url).toBe('/api/attachments/file/att-1')
    const created = em.create.mock.calls[0][1] as {
      id: string
      url: string
      entityId: string
      recordId: string
      storageMetadata: Record<string, unknown>
    }
    expect(created.id).not.toBe('att-1')
    expect(created.url).toBe(`/api/attachments/file/${created.id}`)
    expect(created.entityId).toBe('messages:message')
    expect(created.recordId).toBe('new-message')
    expect(created.storageMetadata).toEqual({
      __openMercatoMessageSource: 'att-1',
      assignments: [{ type: 'messages:message', id: 'new-message' }],
      __openMercatoUpload: {
        principalId: 'actor-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
    })
  })
})
