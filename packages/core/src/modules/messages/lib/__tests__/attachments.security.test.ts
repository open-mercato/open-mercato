import {
  copyAttachmentsForForward,
  linkAttachmentsToMessage,
  linkLibraryAttachmentsToMessage,
  moveComposerAttachmentsToMessage,
} from '../attachments'
import { Message, MessageRecipient } from '../../data/entities'
import { Attachment, AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'

const mockPolicy = jest.fn(async () => ({ ok: true, protected: false }))
const mockCanRead = jest.fn(async () => ({ canRead: true }))

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))
jest.mock('@open-mercato/core/modules/attachments/lib/access-runner', () => ({
  createAttachmentAccessContext: jest.fn(() => ({})),
  evaluateAttachmentAccess: (...args: unknown[]) => mockPolicy(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.find(...args.slice(0, 3)),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) => em.findOne(...args.slice(0, 3)),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
jest.mock('../routeHelpers', () => ({
  resolveMessageReadAccess: (...args: unknown[]) => mockCanRead(...args),
}))

const auth = { sub: 'actor', tenantId: 'tenant', orgId: 'org' }
const provenance = { __openMercatoUpload: { principalId: 'actor', tenantId: 'tenant', organizationId: 'org' } }

function fixture(entityId = 'attachments:library', principalId = 'actor') {
  const attachment = {
    id: 'file',
    entityId,
    recordId: 'source',
    tenantId: 'tenant',
    organizationId: 'org',
    fileName: 'secret.txt',
    fileSize: 12,
    mimeType: 'text/plain',
    url: '/api/attachments/file/file',
    partitionCode: 'private',
    storageDriver: 'local',
    storagePath: 'private/secret.txt',
    storageMetadata: {
      __openMercatoUpload: { ...provenance.__openMercatoUpload, principalId },
    } as Record<string, unknown>,
  }
  const lockQuery = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    forUpdate: jest.fn().mockReturnThis(),
    execute: jest.fn(async () => [{ id: attachment.id }]),
  }
  const em = {
    find: jest.fn(async (entity: unknown) => {
      if (entity === AttachmentPartition) return [{ code: 'private', isPublic: false }]
      if (entity === Message) return [{ id: 'source', senderUserId: 'sender', tenantId: 'tenant', organizationId: 'org' }]
      if (entity === MessageRecipient) return []
      return [attachment]
    }),
    findOne: jest.fn(async (entity: unknown) => (
      entity === AttachmentPartition
        ? { code: 'private', isPublic: false }
        : { id: 'source', senderUserId: 'sender', tenantId: 'tenant', organizationId: 'org' }
    )),
    create: jest.fn((_entity: unknown, values: unknown) => values),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    isInTransaction: jest.fn(() => true),
    transactional: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(em)),
    getKysely: () => ({ selectFrom: () => lockQuery }),
  }
  const access = {
    auth,
    container: { resolve: () => ({ userHasAllFeatures: async () => false }) },
  }
  return { em, access, attachment }
}

const link = linkAttachmentsToMessage as (...args: unknown[]) => Promise<void>
const linkLibrary = linkLibraryAttachmentsToMessage as (...args: unknown[]) => Promise<void>

beforeEach(() => {
  jest.clearAllMocks()
  mockPolicy.mockResolvedValue({ ok: true, protected: false })
  mockCanRead.mockResolvedValue({ canRead: true })
})

describe('messages attachment source authorization (#9017)', () => {
  it.each(['sales:sales_order', 'customers:customer_entity', 'sync_excel:upload'])(
    'rejects resolver-less foreign owner %s without modifying it',
    async (entityId) => {
      const { em, access, attachment } = fixture(entityId)
      await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
      expect(attachment.entityId).toBe(entityId)
      expect(attachment.recordId).toBe('source')
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it('rejects another principal staging through explicit ids', async () => {
    const { em, access, attachment } = fixture('attachments:library', 'victim')
    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
    expect(attachment.entityId).toBe('attachments:library')
  })

  it('rejects another principal staging through a caller-supplied record id', async () => {
    const { em, access, attachment } = fixture('attachments:library', 'victim')
    await expect(linkLibrary(em, 'draft', 'source', 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
    expect(attachment.recordId).toBe('source')
  })

  it('rejects another principal staging through moveComposerAttachmentsToMessage even with attachments.manage', async () => {
    const { em, attachment } = fixture('attachments:library', 'victim')
    const reassignScopedAttachments = jest.fn(async () => true)
    const container = {
      resolve: (name: string) => {
        if (name === 'attachmentService') return { reassignScopedAttachments }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        return null
      },
    }

    await expect(
      moveComposerAttachmentsToMessage(em as never, container as never, {
        messageId: 'draft',
        recordId: 'source',
        attachmentIds: ['file'],
        auth,
      }),
    ).rejects.toMatchObject({ status: 403 })
    expect(reassignScopedAttachments).not.toHaveBeenCalled()
    expect(attachment.entityId).toBe('attachments:library')
    expect(attachment.recordId).toBe('source')
  })

  it('allows moveComposerAttachmentsToMessage for the acting principal own staging upload', async () => {
    const { em } = fixture('attachments:library', 'actor')
    const reassignScopedAttachments = jest.fn(async () => true)
    const container = {
      resolve: (name: string) => {
        if (name === 'attachmentService') return { reassignScopedAttachments }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        return null
      },
    }

    await expect(
      moveComposerAttachmentsToMessage(em as never, container as never, {
        messageId: 'draft',
        recordId: 'source',
        attachmentIds: ['file'],
        auth,
      }),
    ).resolves.toBe(true)
    expect(reassignScopedAttachments).toHaveBeenCalledWith(
      expect.objectContaining({
        auth,
        attachmentIds: ['file'],
        expectedOwner: { entityId: 'attachments:library', recordId: 'source' },
        destination: { entityId: 'messages:message', recordId: 'draft' },
      }),
      em,
    )
  })

  it('requires re-upload of legacy unowned staging', async () => {
    const { em, access, attachment } = fixture()
    attachment.storageMetadata = {}
    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
  })

  it('preserves new own staging and reparents in place', async () => {
    const { em, access, attachment } = fixture()
    await link(em, 'draft', ['file'], 'org', 'tenant', access)
    expect(attachment.entityId).toBe('messages:message')
    expect(attachment.recordId).toBe('draft')
    expect(em.create).not.toHaveBeenCalled()
  })

  it('copies a readable message source with a fresh id and download url without reparenting the original', async () => {
    const { em, access, attachment } = fixture('messages:message')
    attachment.storageMetadata = {
      ...attachment.storageMetadata,
      assignments: [{ type: 'messages:message', id: 'source' }],
    }
    await link(em, 'draft', ['file'], 'org', 'tenant', access)

    expect(attachment.recordId).toBe('source')
    expect(attachment.url).toBe('/api/attachments/file/file')
    expect(em.create).toHaveBeenCalledTimes(1)
    const created = em.create.mock.calls[0][1] as { id: string; url: string; entityId: string; recordId: string; storageMetadata: Record<string, unknown> }
    expect(created.id).not.toBe('file')
    expect(created.url).toBe(`/api/attachments/file/${created.id}`)
    expect(created.entityId).toBe('messages:message')
    expect(created.recordId).toBe('draft')
    expect(created.storageMetadata).toMatchObject({
      __openMercatoUpload: provenance.__openMercatoUpload,
      assignments: [{ type: 'messages:message', id: 'draft' }],
    })
  })

  it('checks the final draft owner policy before moving staged attachments', async () => {
    const { em, access, attachment } = fixture()
    mockPolicy
      .mockResolvedValueOnce({ ok: true, protected: false })
      .mockResolvedValueOnce({ ok: false, protected: true, status: 404 })

    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
    expect(mockPolicy).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'reassign',
      attachment: expect.objectContaining({ entityId: 'messages:message', recordId: 'draft' }),
    }))
    expect(attachment.recordId).toBe('source')
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('reuses the existing copy when the same message attachment is linked again', async () => {
    const { em, access, attachment } = fixture('messages:message')
    const find = em.find.getMockImplementation()!
    em.find.mockImplementation(async (entity: unknown, where?: { recordId?: string }) => {
      if (entity === Attachment && where?.recordId === 'draft') {
        return em.persist.mock.calls.map(([copy]) => copy)
      }
      return find(entity)
    })

    await link(em, 'draft', ['file'], 'org', 'tenant', access)
    await link(em, 'draft', ['file'], 'org', 'tenant', access)

    expect(em.persist).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(attachment.recordId).toBe('source')
  })

  it('denies an unreadable message source', async () => {
    const { em, access } = fixture('messages:message')
    mockCanRead.mockResolvedValue({ canRead: false })
    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
  })

  it('denies a named recipient from linking attachments out of another user unsent draft (#13912)', async () => {
    const { em, access } = fixture('messages:message')
    const find = em.find.getMockImplementation()!
    em.find.mockImplementation(async (entity: unknown) => {
      if (entity === Message) {
        return [{ id: 'source', senderUserId: 'sender', tenantId: 'tenant', organizationId: 'org', isDraft: true }]
      }
      if (entity === MessageRecipient) {
        return [{ messageId: 'source', recipientUserId: 'actor', deletedAt: null }]
      }
      return find(entity)
    })

    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
    expect(mockCanRead).not.toHaveBeenCalled()
  })

  it('allows the author of an unsent draft to copy their own draft attachment (#13912)', async () => {
    const { em, access } = fixture('messages:message')
    const find = em.find.getMockImplementation()!
    em.find.mockImplementation(async (entity: unknown) => {
      if (entity === Message) {
        return [{ id: 'source', senderUserId: 'actor', tenantId: 'tenant', organizationId: 'org', isDraft: true }]
      }
      if (entity === MessageRecipient) return []
      return find(entity)
    })

    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).resolves.toBeUndefined()
  })

  it('fails closed without an authenticated access context', async () => {
    const { em } = fixture()
    await expect(link(em, 'draft', ['file'], 'org', 'tenant')).rejects.toMatchObject({ status: 403 })
  })

  it('fails closed on forward copy without an authenticated access context', async () => {
    const { em } = fixture('messages:message')
    await expect(copyAttachmentsForForward(em as never, 'source', 'target', 'tenant')).rejects.toMatchObject({ status: 403 })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('does not treat attachments.manage alone as an owner policy for resolver-less sources', async () => {
    const { em, access } = fixture('sales:sales_order')
    access.container.resolve = () => ({ userHasAllFeatures: async () => true })
    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
  })

  it('prevents assignment laundering on resolver-less foreign owners even with attachments.manage', async () => {
    const { em, access, attachment } = fixture('sales:sales_order')
    attachment.storageMetadata = {
      ...attachment.storageMetadata,
      assignments: [{ type: 'documents:document', id: 'doc-1' }],
    }
    access.container.resolve = () => ({ userHasAllFeatures: async () => true })
    mockPolicy.mockImplementation(async (input: { attachment: { storageMetadata?: { assignments?: unknown[] } } }) => ({
      ok: true,
      protected: Boolean(input.attachment.storageMetadata?.assignments?.length),
    }))
    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
  })

  it('requires the owner reassign decision even for the caller own staged file', async () => {
    const { em, access, attachment } = fixture()
    mockPolicy.mockResolvedValue({ ok: false, protected: true, status: 403 })
    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
    expect(attachment.entityId).toBe('attachments:library')
  })

  it('copies a policy-authorized foreign owner only with attachments.manage and preserves its primary assignment', async () => {
    const { em, access, attachment } = fixture('documents:document')
    mockPolicy.mockResolvedValue({ ok: true, protected: true })
    access.container.resolve = () => ({ userHasAllFeatures: async () => true })
    await link(em, 'draft', ['file'], 'org', 'tenant', access)
    expect(attachment.recordId).toBe('source')
    const created = em.create.mock.calls[0][1] as { id: string; url: string; storageMetadata: Record<string, unknown> }
    expect(created.id).not.toBe('file')
    expect(created.url).toBe(`/api/attachments/file/${created.id}`)
    expect(created.storageMetadata).toMatchObject({
      __openMercatoUpload: provenance.__openMercatoUpload,
      assignments: [{ type: 'documents:document', id: 'source' }],
    })
  })

  it('rejects a policy-authorized foreign owner when caller lacks attachments.manage', async () => {
    const { em, access, attachment } = fixture('documents:document')
    mockPolicy.mockResolvedValue({ ok: true, protected: true })
    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
    expect(attachment.recordId).toBe('source')
    expect(em.create).not.toHaveBeenCalled()
  })

  it.each([
    { tenantId: 'foreign', organizationId: 'org' },
    { tenantId: 'tenant', organizationId: 'foreign' },
    { tenantId: 'tenant', organizationId: null },
  ])('denies out-of-scope rows even when returned by an unsafe repository: %o', async (scope) => {
    const { em, access, attachment } = fixture()
    Object.assign(attachment, scope)
    await expect(link(em, 'draft', ['file'], 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })
    expect(attachment.recordId).toBe('source')
  })

  it('batches multi-file source reads and retains a policy decision for every attachment', async () => {
    const { em, access, attachment } = fixture('messages:message')
    const attachments = Array.from({ length: 20 }, (_value, index) => ({ ...attachment, id: `file-${index}` }))
    em.find.mockImplementation(async (entity: unknown) => {
      if (entity === AttachmentPartition) return [{ code: 'private', isPublic: false }]
      if (entity === Message) return [{ id: 'source', senderUserId: 'sender', tenantId: 'tenant', organizationId: 'org' }]
      if (entity === MessageRecipient) return []
      return attachments
    })

    await link(em, 'draft', attachments.map((row) => row.id), 'org', 'tenant', access)

    expect(em.find).toHaveBeenCalledTimes(5)
    expect(em.findOne).not.toHaveBeenCalled()
    expect(mockPolicy).toHaveBeenCalledTimes(40)
    const contexts = new Set(mockPolicy.mock.calls.map((args) => (args[0] as { context: unknown }).context))
    expect(contexts.size).toBe(1)
    expect(mockCanRead).toHaveBeenCalledTimes(1)
    expect(em.persist).toHaveBeenCalledTimes(20)
  })

  it('does not let a shared policy context authorize a second denied file', async () => {
    const { em, access, attachment } = fixture('messages:message')
    const attachments = [attachment, { ...attachment, id: 'denied-file' }]
    const find = em.find.getMockImplementation()!
    em.find.mockImplementation(async (entity: unknown) => (entity === Attachment ? attachments : find(entity)))
    mockPolicy
      .mockResolvedValueOnce({ ok: true, protected: true })
      .mockResolvedValueOnce({ ok: false, protected: true, status: 403 })

    await expect(link(em, 'draft', attachments.map((row) => row.id), 'org', 'tenant', access)).rejects.toMatchObject({ status: 403 })

    expect(mockPolicy).toHaveBeenCalledTimes(2)
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })
})
