import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { CustomerEntity, CustomerPersonProfile } from '../../data/entities'
import { createCustomersPrivacyHandler } from '../privacy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock
const findOneWithDecryptionMock = findMod.findOneWithDecryption as jest.Mock

describe('customersPrivacyHandler', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000002'
  const personId = '00000000-0000-4000-8000-000000000020'

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
  })

  it('finds CRM person by email and phone within tenant and org scope', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: personId,
        kind: 'person',
        primaryEmail: 'Jane.Doe@Example.com',
        primaryPhone: '+48 600-123-456',
      },
    ])

    const handler = createCustomersPrivacyHandler({} as any, null)
    const byEmail = await handler.findSubjects!(
      { tenantId, organizationId: orgId },
      { identifiers: [{ kind: 'email', value: 'jane.doe@example.com' }] },
    )
    expect(byEmail).toEqual([{ kind: 'customers:person', id: personId }])

    const byPhone = await handler.findSubjects!(
      { tenantId, organizationId: orgId },
      { identifiers: [{ kind: 'phone', value: '+48 (600) 123 456' }] },
    )
    expect(byPhone).toEqual([{ kind: 'customers:person', id: personId }])
  })

  it('counts and exports person sections plus attachments without lookup hashes', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: personId,
      tenantId,
      organizationId: orgId,
      kind: 'person',
      displayName: 'Jane Doe',
      primaryEmail: 'jane@example.com',
      primaryEmailHash: 'v2:secret-email-hash',
      primaryPhone: '+48600123456',
      primaryPhoneDigitsHash: 'v2:secret-phone-hash',
      isActive: true,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
      updatedAt: new Date('2026-12-01T10:00:00.000Z'),
      deletedAt: null,
    })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === CustomerPersonProfile) {
        return [{ id: 'prof-1', firstName: 'Jane', lastName: 'Doe', createdAt: new Date('2026-12-01T10:00:00.000Z'), updatedAt: new Date('2026-12-01T10:00:00.000Z') }]
      }
      return []
    })

    const em = {
      count: jest.fn(async (entity: unknown) => (entity === CustomerPersonProfile ? 1 : 0)),
    } as any

    const attachmentService = {
      listByRecordRefs: jest.fn(async () => [
        {
          attachmentId: 'att-1',
          fileName: 'signed-contract.pdf',
          mimeType: 'application/pdf',
          fileSize: 4096,
          entityId: 'customers:customer_entity',
          recordId: personId,
          partitionCode: 'privateAttachments',
          createdAt: '2026-12-01T10:00:00.000Z',
        },
      ]),
    } as any

    const handler = createCustomersPrivacyHandler(em, attachmentService)
    const count = await handler.countSubject!({
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'customers:person', id: personId },
      lookup: {},
    })
    expect(count).toEqual({
      sections: [
        { key: 'person', records: 1 },
        { key: 'profile', records: 1 },
      ],
      files: 1,
      bytes: 4096,
    })

    const exported = await handler.exportSubject({
      scope: { tenantId, organizationId: orgId },
      subject: { kind: 'customers:person', id: personId },
      lookup: {},
    })
    expect(exported.files).toEqual([{ attachmentId: 'att-1', fileName: 'signed-contract.pdf' }])
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('v2:secret-email-hash')
    expect(serialized).not.toContain('v2:secret-phone-hash')
    expect(exported.sections.find((s) => s.key === 'person')?.records[0]).toMatchObject({
      displayName: 'Jane Doe',
      primaryEmail: 'jane@example.com',
    })
  })
})
