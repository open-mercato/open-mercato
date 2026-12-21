import { Readable } from 'node:stream'
import { DefaultAttachmentService } from '../attachment-service'
import { createAttachmentsPrivacyHandler } from '../privacy'
import * as findMod from '@open-mercato/shared/lib/encryption/find'

jest.mock('@open-mercato/shared/lib/modules/registry', () => ({
  tryGetModules: () => [{
    id: 'customers',
    privacy: {
      dataClasses: [{
        id: 'customers.people',
        subjectKinds: ['customers:person'],
        tables: ['customer_entities'],
        handler: 'customersPrivacyHandler',
        eraseMode: 'anonymize',
      }],
    },
  }],
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

async function readStreamToString(stream: Readable): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

describe('DefaultAttachmentService privacy seams', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('lists attachments by record refs scoped to tenant and organization', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'att-1',
        fileName: 'contract.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
        entityId: 'customers:customer_entity',
        recordId: 'person-1',
        partitionCode: 'privateAttachments',
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
      },
    ])

    const service = new DefaultAttachmentService({} as any, {} as any)
    const items = await service.listByRecordRefs(
      { tenantId, organizationId: orgId },
      [{ entityType: 'customers:customer_entity', recordId: 'person-1' }],
    )

    expect(items).toEqual([
      {
        attachmentId: 'att-1',
        fileName: 'contract.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
        entityId: 'customers:customer_entity',
        recordId: 'person-1',
        partitionCode: 'privateAttachments',
        createdAt: '2026-12-01T10:00:00.000Z',
      },
    ])
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        tenantId,
        $and: [{ $or: [{ organizationId: orgId }, { organizationId: null }] }],
      }),
      expect.anything(),
      { tenantId, organizationId: orgId },
    )
  })

  it('reads attachments by ids using readStream when available and falling back to read()', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: 'att-stream',
        fileName: 'a.txt',
        mimeType: 'text/plain',
        fileSize: 5,
        entityId: 'customers:customer_entity',
        recordId: 'person-1',
        partitionCode: 'partA',
        storagePath: 'a.txt',
        organizationId: orgId,
        tenantId,
      },
      {
        id: 'att-buf',
        fileName: 'b.txt',
        mimeType: 'text/plain',
        fileSize: 6,
        entityId: 'customers:customer_entity',
        recordId: 'person-1',
        partitionCode: 'partB',
        storagePath: 'b.txt',
        organizationId: orgId,
        tenantId,
      },
    ])

    const storageDriverFactory = {
      resolveForPartition: jest.fn(async (partitionCode: string) => {
        if (partitionCode === 'partA') {
          return { readStream: async () => Readable.from(Buffer.from('hello')) }
        }
        return { read: async () => ({ buffer: Buffer.from('buffer') }) }
      }),
    }

    const service = new DefaultAttachmentService({} as any, storageDriverFactory as any)
    const entries = await service.readByIds({ tenantId, organizationId: orgId }, ['att-stream', 'att-buf'])
    expect(entries).toHaveLength(2)
    expect(await readStreamToString(await entries[0].openStream())).toBe('hello')
    expect(await readStreamToString(await entries[1].openStream())).toBe('buffer')
  })

  it('counts and exports direct-owner attachments via attachmentsPrivacyHandler', async () => {
    const service = {
      listByRecordRefs: jest.fn(async () => [
        {
          attachmentId: 'att-1',
          fileName: 'id.png',
          mimeType: 'image/png',
          fileSize: 512,
          entityId: 'customers:person',
          recordId: 'p1',
          partitionCode: 'privateAttachments',
          createdAt: '2026-12-01T10:00:00.000Z',
        },
      ]),
    } as any

    const handler = createAttachmentsPrivacyHandler(service)
    const count = await handler.countSubject!({
      scope: { tenantId },
      subject: { kind: 'customers:person', id: 'p1' },
      lookup: {},
    })
    expect(count).toEqual({
      sections: [{ key: 'attachments', records: 1 }],
      files: 1,
      bytes: 512,
    })

    const exported = await handler.exportSubject({
      scope: { tenantId },
      subject: { kind: 'customers:person', id: 'p1' },
      lookup: {},
    })
    expect(exported.files).toEqual([{ attachmentId: 'att-1', fileName: 'id.png' }])
    expect(exported.sections[0].records).toHaveLength(1)
  })

  it('rejects undeclared subject kinds in attachmentsPrivacyHandler without querying attachments', async () => {
    const service = {
      listByRecordRefs: jest.fn(async () => [
        {
          attachmentId: 'att-secret',
          fileName: 'invoice.pdf',
          mimeType: 'application/pdf',
          fileSize: 1024,
          entityId: 'sales:sales_order',
          recordId: 'order-1',
          partitionCode: 'privateAttachments',
          createdAt: '2026-12-01T10:00:00.000Z',
        },
      ]),
    } as any

    const handler = createAttachmentsPrivacyHandler(service)
    await expect(
      handler.countSubject!({
        scope: { tenantId },
        subject: { kind: 'sales:sales_order', id: 'order-1' },
        lookup: {},
      }),
    ).resolves.toEqual({ sections: [], files: 0, bytes: 0 })

    await expect(
      handler.exportSubject({
        scope: { tenantId },
        subject: { kind: 'sales:sales_order', id: 'order-1' },
        lookup: {},
      }),
    ).resolves.toEqual({ sections: [], files: [] })

    expect(service.listByRecordRefs).not.toHaveBeenCalled()
  })
})
