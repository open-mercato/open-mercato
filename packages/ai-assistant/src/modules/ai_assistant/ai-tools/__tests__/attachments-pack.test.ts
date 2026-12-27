/**
 * Step 3.8 — `attachments.*` tool pack unit tests.
 *
 * Covers list happy/empty, read with/without extracted text, tenant
 * isolation on reads, transfer happy path, and the mutation flag on
 * `attachments.transfer_record_attachments`.
 */
const findWithDecryptionMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: unknown, entity: { name?: string }, ...args: unknown[]) =>
    entity.name === 'AttachmentPartition' ? Promise.resolve([]) : findWithDecryptionMock(em, entity, ...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class AttachmentStub {},
  AttachmentPartition: class AttachmentPartition {},
}))

jest.mock('@open-mercato/core/modules/attachments/lib/metadata', () => ({
  readAttachmentMetadata: (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return { tags: [], assignments: [] }
    const value = raw as Record<string, unknown>
    return {
      tags: Array.isArray(value.tags) ? (value.tags as string[]) : [],
      assignments: Array.isArray(value.assignments)
        ? (value.assignments as Array<Record<string, unknown>>)
        : [],
    }
  },
  mergeAttachmentMetadata: (raw: unknown, patch: Record<string, unknown>) => {
    const base =
      raw && typeof raw === 'object' ? ({ ...(raw as Record<string, unknown>) }) : ({} as Record<string, unknown>)
    return { ...base, ...patch }
  },
}))

import attachmentsAiTools from '../attachments-pack'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const ORG_A = '10000000-0000-4000-8000-000000000001'
const ORG_B = '10000000-0000-4000-8000-000000000002'
const ATTACHMENT_ID = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'

function findTool(name: string) {
  const tool = attachmentsAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

type Ctx = {
  tenantId: string | null
  organizationId: string | null
  userId: string | null
  container: { resolve: (name: string) => unknown }
  userFeatures: string[]
  isSuperAdmin: boolean
}

function makeCtx(
  overrides: Partial<Ctx> = {},
  organizations: string[] | null = null,
  aclFeatures: string[] = [
    'attachments.view',
    'attachments.manage',
    'customers.people.view',
    'customers.people.manage',
  ],
) {
  const em = {
    find: jest.fn(async (_entity: unknown, where: { id: { $in: string[] } }) =>
      [ORG_A, ORG_B].filter((id) => where.id.$in.includes(id)).map((id) => ({ id, descendantIds: [] })),
    ),
    flush: jest.fn().mockResolvedValue(undefined),
    transactional: jest.fn(),
  }
  em.transactional.mockImplementation(async (operation) => operation(em))
  const describeScoped = jest.fn().mockResolvedValue({})
  const reassignScopedAttachments = jest.fn().mockResolvedValue(true)
  const loadAcl = jest.fn().mockResolvedValue({
    organizations,
    features: aclFeatures,
    isSuperAdmin: overrides.isSuperAdmin === true,
  })
  const getEffectiveFeatures = jest.fn().mockResolvedValue(aclFeatures)
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') return { loadAcl, getEffectiveFeatures }
      if (name === 'attachmentService') return { describeScoped, reassignScopedAttachments }
      throw new Error(`unexpected resolve ${name}`)
    }),
  }
  const ctx: Ctx = {
    tenantId: 'tenant-1',
    organizationId: ORG_A,
    userId: 'user-1',
    container,
    userFeatures: aclFeatures,
    isSuperAdmin: false,
    ...overrides,
  }
  return { ctx, em, describeScoped, reassignScopedAttachments }
}

function makeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'att-1',
    entityId: 'customers:customer_person_profile',
    recordId: 'person-1',
    fileName: 'passport.pdf',
    mimeType: 'application/pdf',
    fileSize: 2048,
    partitionCode: 'default',
    tenantId: 'tenant-1',
    organizationId: ORG_A,
    storageMetadata: null,
    content: null,
    createdAt: new Date('2026-04-18T10:00:00Z'),
    ...overrides,
  }
}

beforeEach(() => {
  findWithDecryptionMock.mockReset()
  findOneWithDecryptionMock.mockReset()
})

describe('attachments.list_record_attachments', () => {
  const tool = findTool('attachments.list_record_attachments')

  it('returns metadata-only items scoped by tenant + organization', async () => {
    findWithDecryptionMock.mockResolvedValue([
      makeRow(),
      makeRow({ id: 'att-2', fileName: 'photo.jpg', mimeType: 'image/jpeg', fileSize: 512 }),
    ])
    const { ctx } = makeCtx()
    const result = (await tool.handler(
      { entityType: 'customers:customer_person_profile', recordId: 'person-1' },
      ctx as any,
    )) as Record<string, unknown>
    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
    const callArgs = findWithDecryptionMock.mock.calls[0]
    expect(callArgs[2]).toMatchObject({
      entityId: 'customers:customer_person_profile',
      recordId: 'person-1',
      tenantId: 'tenant-1',
      organizationId: { $in: [ORG_A] },
    })
    expect(result.total).toBe(2)
    const items = result.items as Array<Record<string, unknown>>
    expect(items[0]).toMatchObject({
      id: 'att-1',
      fileName: 'passport.pdf',
      mediaType: 'application/pdf',
      size: 2048,
    })
    expect(items[0]).not.toHaveProperty('url')
    expect(items[0]).not.toHaveProperty('signedUrl')
  })

  it('handles empty record gracefully', async () => {
    findWithDecryptionMock.mockResolvedValue([])
    const { ctx } = makeCtx()
    const result = (await tool.handler(
      { entityType: 'customers:customer_person_profile', recordId: 'nobody' },
      ctx as any,
    )) as Record<string, unknown>
    expect(result.total).toBe(0)
    expect(result.items).toEqual([])
  })

  it('filters an all-organizations listing to allowed, readable attachments', async () => {
    findWithDecryptionMock.mockResolvedValue([
      makeRow(),
      makeRow({ id: 'outside-grant', organizationId: ORG_B }),
      makeRow({ id: 'outside-owner-policy' }),
    ])
    const { ctx, describeScoped } = makeCtx({ organizationId: null }, [ORG_A])
    describeScoped.mockResolvedValueOnce({}).mockRejectedValueOnce(new CrudHttpError(403, {}))
    const result = await tool.handler(
      { entityType: 'customers:customer_person_profile', recordId: 'person-1' },
      ctx as Parameters<typeof tool.handler>[1],
    )
    expect(findWithDecryptionMock.mock.calls[0][2]).toMatchObject({ organizationId: { $in: [ORG_A] } })
    expect(result).toMatchObject({ total: 1, items: [{ id: 'att-1' }] })
  })

  it('denies listing attachments for a parent module the caller cannot access (sync_excel:upload)', async () => {
    findWithDecryptionMock.mockResolvedValue([
      makeRow({ id: 'att-excel', entityId: 'sync_excel:upload', recordId: 'upload-1', fileName: 'secret.csv' }),
    ])
    const { ctx, describeScoped } = makeCtx({}, [ORG_A], ['attachments.view'])
    const result = (await tool.handler(
      { entityType: 'sync_excel:upload', recordId: 'upload-1' },
      ctx as any,
    )) as Record<string, unknown>
    expect(result).toEqual({
      entityType: 'sync_excel:upload',
      recordId: 'upload-1',
      total: 0,
      items: [],
    })
    expect(describeScoped).not.toHaveBeenCalled()
  })

  it('fails closed when listing attachments for an unregistered entity type', async () => {
    findWithDecryptionMock.mockResolvedValue([
      makeRow({ id: 'att-unknown', entityId: 'unregistered:secret', recordId: 'rec-1' }),
    ])
    const { ctx, describeScoped } = makeCtx({}, [ORG_A], ['attachments.view'])
    const result = (await tool.handler(
      { entityType: 'unregistered:secret', recordId: 'rec-1' },
      ctx as any,
    )) as Record<string, unknown>
    expect(result.total).toBe(0)
    expect(result.items).toEqual([])
    expect(describeScoped).not.toHaveBeenCalled()
  })

  it('throws when tenant context is missing', async () => {
    const { ctx } = makeCtx({ tenantId: null })
    await expect(
      tool.handler(
        { entityType: 'customers:customer_person_profile', recordId: 'person-1' },
        ctx as any,
      ),
    ).rejects.toThrow(/Tenant context/)
  })
})

describe('attachments.read_attachment', () => {
  const tool = findTool('attachments.read_attachment')

  it('returns extracted text only when includeExtractedText is true', async () => {
    const row = makeRow({ content: 'OCR TEXT HERE', id: 'att-77' })
    findOneWithDecryptionMock.mockResolvedValueOnce(row).mockResolvedValueOnce(row)
    const { ctx } = makeCtx()
    const withoutText = (await tool.handler(
      { attachmentId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8' },
      ctx as any,
    )) as Record<string, unknown>
    expect(withoutText.found).toBe(true)
    expect(withoutText.hasExtractedText).toBe(true)
    expect(withoutText.extractedText).toBeNull()

    const withText = (await tool.handler(
      { attachmentId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8', includeExtractedText: true },
      ctx as any,
    )) as Record<string, unknown>
    expect(withText.extractedText).toBe('OCR TEXT HERE')
  })

  it('returns { found: false } when the attachment is not visible to the tenant', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(null)
    const { ctx } = makeCtx()
    const result = (await tool.handler(
      { attachmentId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8' },
      ctx as any,
    )) as Record<string, unknown>
    expect(result.found).toBe(false)
  })

  it('always scopes the query by tenantId (and organization when set)', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)
    const { ctx } = makeCtx({ tenantId: 'tenant-X', organizationId: ORG_B })
    await tool.handler(
      { attachmentId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8' },
      ctx as any,
    )
    const args = findOneWithDecryptionMock.mock.calls[0]
    expect(args[2]).toMatchObject({
      id: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
      tenantId: 'tenant-X',
      organizationId: { $in: [ORG_B] },
    })
  })

  it('keeps a restricted attachment outside an all-organizations detail scope', async () => {
    findOneWithDecryptionMock.mockResolvedValue(makeRow({ organizationId: ORG_B }))
    const { ctx } = makeCtx({ organizationId: null }, [ORG_A])
    const result = await tool.handler({ attachmentId: ATTACHMENT_ID }, ctx as Parameters<typeof tool.handler>[1])
    expect(result).toEqual({ found: false, attachmentId: ATTACHMENT_ID })
    expect(findOneWithDecryptionMock.mock.calls[0][2]).toMatchObject({ organizationId: { $in: [ORG_A] } })
  })

  it('denies reading metadata and extracted text when caller lacks the parent module feature', async () => {
    findOneWithDecryptionMock.mockResolvedValue(
      makeRow({
        id: ATTACHMENT_ID,
        entityId: 'sync_excel:upload',
        recordId: 'upload-1',
        content: 'TOP-SECRET-CSV-MARKER',
      }),
    )
    const { ctx, describeScoped } = makeCtx({}, [ORG_A], ['attachments.view'])
    const result = await tool.handler(
      { attachmentId: ATTACHMENT_ID, includeExtractedText: true },
      ctx as Parameters<typeof tool.handler>[1],
    )
    expect(result).toEqual({ found: false, attachmentId: ATTACHMENT_ID })
    expect(describeScoped).not.toHaveBeenCalled()
  })

  it('fails closed when reading an attachment owned by an unregistered entity type', async () => {
    findOneWithDecryptionMock.mockResolvedValue(
      makeRow({
        id: ATTACHMENT_ID,
        entityId: 'unregistered:secret',
        recordId: 'rec-1',
        content: 'SECRET-UNREGISTERED-TEXT',
      }),
    )
    const { ctx, describeScoped } = makeCtx({}, [ORG_A], ['attachments.view', 'attachments.manage'])
    const result = await tool.handler(
      { attachmentId: ATTACHMENT_ID, includeExtractedText: true },
      ctx as Parameters<typeof tool.handler>[1],
    )
    expect(result).toEqual({ found: false, attachmentId: ATTACHMENT_ID })
    expect(describeScoped).not.toHaveBeenCalled()
  })
})

describe('attachments.transfer_record_attachments', () => {
  const tool = findTool('attachments.transfer_record_attachments')

  it('declares isMutation=true', () => {
    expect(tool.isMutation).toBe(true)
  })

  it('requires attachments.manage feature', () => {
    expect(tool.requiredFeatures).toEqual(['attachments.manage'])
  })

  it('moves matching attachments to the target record and persists', async () => {
    const row = makeRow({
      id: 'att-1',
      recordId: 'draft-1',
      storageMetadata: {
        assignments: [
          { type: 'customers:customer_person_profile', id: 'draft-1' },
        ],
      },
    })
    findWithDecryptionMock.mockResolvedValue([row])
    const { ctx, em, reassignScopedAttachments } = makeCtx()
    const result = (await tool.handler(
      {
        fromEntityType: 'customers:customer_person_profile',
        fromRecordId: 'draft-1',
        toEntityType: 'customers:customer_person_profile',
        toRecordId: 'person-9',
      },
      ctx as any,
    )) as Record<string, unknown>
    expect(result.transferred).toBe(1)
    expect(reassignScopedAttachments).toHaveBeenCalledWith(expect.objectContaining({
      attachmentIds: ['att-1'],
      expectedOwner: { entityId: 'customers:customer_person_profile', recordId: 'draft-1' },
      destination: { entityId: 'customers:customer_person_profile', recordId: 'person-9' },
      moveAssignments: true,
    }), em)
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ refresh: true, lockMode: expect.anything() }),
      expect.anything(),
    )
  })

  it('returns transferred: 0 when no matching attachments exist', async () => {
    findWithDecryptionMock.mockResolvedValue([])
    const { ctx, em, reassignScopedAttachments } = makeCtx()
    const result = (await tool.handler(
      {
        fromEntityType: 'customers:customer_person_profile',
        fromRecordId: 'draft-x',
        toEntityType: 'customers:customer_person_profile',
        toRecordId: 'person-9',
      },
      ctx as any,
    )) as Record<string, unknown>
    expect(result.transferred).toBe(0)
    expect(reassignScopedAttachments).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('limits transfer candidates to the allowed organizations', async () => {
    const visible = makeRow({ recordId: 'draft-1' })
    const outOfScope = makeRow({ id: 'att-other', recordId: 'draft-1', organizationId: ORG_B })
    findWithDecryptionMock.mockResolvedValue([visible, outOfScope])
    const { ctx, em, reassignScopedAttachments } = makeCtx({ organizationId: null }, [ORG_A])
    const result = await tool.handler({
      fromEntityType: 'customers:customer_person_profile',
      fromRecordId: 'draft-1',
      toEntityType: 'customers:customer_person_profile',
      toRecordId: 'person-1',
    }, ctx as Parameters<typeof tool.handler>[1])
    expect(result).toMatchObject({ transferred: 1, attachmentIds: ['att-1'] })
    expect(reassignScopedAttachments).toHaveBeenCalledWith(expect.objectContaining({
      attachmentIds: ['att-1'],
      auth: expect.objectContaining({ orgId: ORG_A }),
    }), em)
    expect(outOfScope.recordId).toBe('draft-1')
  })

  it('leaves attachment assignments intact when reassignment is denied', async () => {
    const row = makeRow({ recordId: 'draft-1' })
    findWithDecryptionMock.mockResolvedValue([row])
    const { ctx, em, reassignScopedAttachments } = makeCtx()
    reassignScopedAttachments.mockRejectedValue(new CrudHttpError(403, {}))
    await expect(tool.handler({
      fromEntityType: 'customers:customer_person_profile',
      fromRecordId: 'draft-1',
      toEntityType: 'customers:customer_person_profile',
      toRecordId: 'person-1',
    }, ctx as Parameters<typeof tool.handler>[1])).rejects.toMatchObject({ status: 403 })
    expect(row.storageMetadata).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects cross-entity transfers', async () => {
    const { ctx } = makeCtx()
    await expect(
      tool.handler(
        {
          fromEntityType: 'a:b',
          fromRecordId: 'r1',
          toEntityType: 'c:d',
          toRecordId: 'r2',
        },
        ctx as any,
      ),
    ).rejects.toThrow(/fromEntityType and toEntityType to match/)
  })

  it('respects caller tenant + organization when querying', async () => {
    findWithDecryptionMock.mockResolvedValue([])
    const { ctx } = makeCtx({ tenantId: 'tenant-Z', organizationId: ORG_B })
    await tool.handler(
      {
        fromEntityType: 'x:y',
        fromRecordId: 'r1',
        toEntityType: 'x:y',
        toRecordId: 'r2',
      },
      ctx as any,
    )
    const args = findWithDecryptionMock.mock.calls[0]
    expect(args[2]).toMatchObject({
      entityId: 'x:y',
      recordId: 'r1',
      tenantId: 'tenant-Z',
      organizationId: { $in: [ORG_B] },
    })
  })

  it('loadBeforeRecord builds a concrete transfer preview and refuses no-op / empty transfers', async () => {
    findWithDecryptionMock.mockResolvedValueOnce([
      makeRow({ id: 'att-2', recordId: 'draft-1', fileName: 'contract.pdf' }),
      makeRow({ id: 'att-1', recordId: 'draft-1', fileName: 'passport.pdf' }),
    ])
    const { ctx } = makeCtx()
    const preview = await tool.loadBeforeRecord!(
      {
        fromEntityType: 'customers:customer_person_profile',
        fromRecordId: 'draft-1',
        toEntityType: 'customers:customer_person_profile',
        toRecordId: 'person-9',
      },
      ctx as any,
    )
    expect(preview).toEqual({
      recordId: 'person-9',
      entityType: 'customers:customer_person_profile',
      recordVersion: null,
      operation: 'transfer',
      before: {
        recordId: 'draft-1',
        attachmentIds: null,
      },
      after: {
        recordId: 'person-9',
        attachmentIds: ['att-1', 'att-2'],
      },
      display: {
        fieldLabels: {
          recordId: 'Record',
          attachmentIds: 'Attachments',
        },
        after: {
          attachmentIds: 'passport.pdf, contract.pdf',
        },
      },
    })

    // No movable attachments -> null (empty preview rejected by prepareMutation)
    findWithDecryptionMock.mockResolvedValueOnce([])
    await expect(
      tool.loadBeforeRecord!(
        {
          fromEntityType: 'customers:customer_person_profile',
          fromRecordId: 'draft-empty',
          toEntityType: 'customers:customer_person_profile',
          toRecordId: 'person-9',
        },
        ctx as any,
      ),
    ).resolves.toBeNull()

    // Same source and target -> null
    await expect(
      tool.loadBeforeRecord!(
        {
          fromEntityType: 'customers:customer_person_profile',
          fromRecordId: 'person-9',
          toEntityType: 'customers:customer_person_profile',
          toRecordId: 'person-9',
        },
        ctx as any,
      ),
    ).resolves.toBeNull()

    // Cross-entity mismatch -> rejects with explicit error
    await expect(
      tool.loadBeforeRecord!(
        {
          fromEntityType: 'customers:customer_person_profile',
          fromRecordId: 'draft-1',
          toEntityType: 'customers:customer_company_profile',
          toRecordId: 'company-1',
        },
        ctx as any,
      ),
    ).rejects.toThrow(/fromEntityType and toEntityType to match/)
  })
})

describe('attachments-pack tool surface', () => {
  it('exports the three expected tools with correct flags', () => {
    const names = attachmentsAiTools.map((tool) => tool.name)
    expect(names).toEqual([
      'attachments.list_record_attachments',
      'attachments.read_attachment',
      'attachments.transfer_record_attachments',
    ])
    const readOnly = attachmentsAiTools.filter((tool) => tool.isMutation !== true)
    expect(readOnly.map((tool) => tool.name)).toEqual([
      'attachments.list_record_attachments',
      'attachments.read_attachment',
    ])
  })
})
