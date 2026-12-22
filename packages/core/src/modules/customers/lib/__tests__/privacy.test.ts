import type { EntityManager } from '@mikro-orm/postgresql'
import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { CustomerContactPoint, CustomerEntity, CustomerPersonProfile } from '../../data/entities'
import { createCustomersPrivacyHandler, customerPersonProfilePrivacyLink } from '../privacy'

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
      relationshipHealth: 'monitor',
      relationshipHealthHash: 'v2:secret-health-hash',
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
    expect(serialized).not.toContain('v2:secret-health-hash')
    expect(exported.sections.find((section) => section.key === 'person')?.records[0]).toMatchObject({
      displayName: 'Jane Doe',
      primaryEmail: 'jane@example.com',
      relationshipHealth: 'monitor',
    })
  })

  it('counts and exports every contact point of the person, tombstones included, without normalized values', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: personId,
      tenantId,
      organizationId: orgId,
      kind: 'person',
      displayName: 'Jane Doe',
      primaryEmail: 'jane@example.com',
      isActive: true,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
      updatedAt: new Date('2026-12-01T10:00:00.000Z'),
      deletedAt: null,
    })
    const stamp = new Date('2026-12-02T10:00:00.000Z')
    const points = [
      {
        id: 'cp-1', kind: 'email', type: 'work', value: 'jane@example.com', normalizedValue: 'jane@example.com', isPrimary: true,
        deliveryStatus: 'bounced', deliveryStatusAt: stamp, deliverySource: 'mailer', createdAt: stamp, updatedAt: stamp, deletedAt: null,
      },
      {
        id: 'cp-2', kind: 'phone', type: null, value: '+48 600 123 456', normalizedValue: '+48600123456', isPrimary: false,
        deliveryStatus: 'unknown', deliveryStatusAt: null, deliverySource: null, createdAt: stamp, updatedAt: stamp, deletedAt: stamp,
      },
    ]
    findWithDecryptionMock.mockImplementation(async (_em, entity, where) => {
      if (entity !== CustomerContactPoint) return []
      expect(where).toEqual({ entity: personId, tenantId, organizationId: orgId })
      return points
    })
    const em: Pick<EntityManager, 'count'> = {
      count: jest.fn(async (entity: unknown) => (entity === CustomerContactPoint ? points.length : 0)),
    }
    const handler = createCustomersPrivacyHandler(em as EntityManager, null)
    const request = { scope: { tenantId, organizationId: orgId }, subject: { kind: 'customers:person', id: personId }, lookup: {} }

    const count = await handler.countSubject!(request)
    expect(count.sections).toEqual([
      { key: 'person', records: 1 },
      { key: 'contact_points', records: 2 },
    ])
    expect(em.count).toHaveBeenCalledWith(CustomerContactPoint, { entity: personId, tenantId, organizationId: orgId })

    const exported = await handler.exportSubject(request)
    expect(exported.sections.find((section) => section.key === 'contact_points')?.records).toEqual([
      {
        id: 'cp-1', kind: 'email', type: 'work', value: 'jane@example.com', isPrimary: true, deliveryStatus: 'bounced',
        deliveryStatusAt: stamp.toISOString(), deliverySource: 'mailer', createdAt: stamp.toISOString(), updatedAt: stamp.toISOString(), deletedAt: null,
      },
      {
        id: 'cp-2', kind: 'phone', type: null, value: '+48 600 123 456', isPrimary: false, deliveryStatus: 'unknown',
        deliveryStatusAt: null, deliverySource: null, createdAt: stamp.toISOString(), updatedAt: stamp.toISOString(), deletedAt: stamp.toISOString(),
      },
    ])
    expect(JSON.stringify(exported)).not.toContain('+48600123456')
  })

  it('finds CRM person by email via decrypting scan fallback when primary_email_hash is null (#12006)', async () => {
    findWithDecryptionMock
      // Indexed email lookup returns nothing (no primary_email_hash in pre-0.11 org)
      .mockResolvedValueOnce([])
      // Unindexed primaryEmailHash: null decrypting scan returns the decrypted person row
      .mockResolvedValueOnce([
        {
          id: personId,
          kind: 'person',
          primaryEmail: 'Legacy.Person@Example.com',
          primaryEmailHash: null,
        },
      ])

    const markScanIncomplete = jest.fn()
    const handler = createCustomersPrivacyHandler({} as any, null)
    const found = await handler.findSubjects!(
      { tenantId, organizationId: orgId },
      { identifiers: [{ kind: 'email', value: 'legacy.person@example.com' }] },
      { markScanIncomplete },
    )

    expect(found).toEqual([{ kind: 'customers:person', id: personId }])
    expect(markScanIncomplete).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      CustomerEntity,
      expect.objectContaining({
        tenantId,
        organizationId: orgId,
        kind: 'person',
        primaryEmail: { $ne: null },
        primaryEmailHash: null,
      }),
      expect.objectContaining({ orderBy: { id: 'asc' } }),
      { tenantId, organizationId: orgId },
    )
  })

  it('marks scanIncomplete when email fallback scan hits deadline or unreadable ciphertext (#12006)', async () => {
    const fakeDek = Buffer.alloc(32, 7).toString('base64')
    const encryptedEmail = encryptWithAesGcm('secret@example.com', fakeDek).value

    findWithDecryptionMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: personId,
          kind: 'person',
          primaryEmail: encryptedEmail,
          primaryEmailHash: null,
        },
      ])

    const markScanIncomplete = jest.fn()
    const handler = createCustomersPrivacyHandler({} as any, null)
    const found = await handler.findSubjects!(
      { tenantId, organizationId: orgId },
      { identifiers: [{ kind: 'email', value: 'secret@example.com' }] },
      { markScanIncomplete },
    )

    expect(found).toEqual([])
    expect(markScanIncomplete).toHaveBeenCalledTimes(1)

    findWithDecryptionMock.mockReset().mockResolvedValueOnce([])
    const markTimeout = jest.fn()
    await handler.findSubjects!(
      { tenantId, organizationId: orgId },
      { identifiers: [{ kind: 'email', value: 'secret@example.com' }] },
      { deadlineMs: Date.now() - 1, markScanIncomplete: markTimeout },
    )
    expect(markTimeout).toHaveBeenCalledTimes(1)
  })

  it('resolves customer_person_profile record IDs and maps them back to scoped customers:person subjects (#12007)', async () => {
    const profileId = '00000000-0000-4000-8000-000000000031'
    const otherOrgProfileId = '00000000-0000-4000-8000-000000000032'
    const companyProfileId = '00000000-0000-4000-8000-000000000033'
    const em = {
      find: jest.fn(async (entity: unknown, where: any) => {
        if (entity === CustomerPersonProfile && where.entity === personId) {
          return [{ id: profileId }]
        }
        if (entity === CustomerPersonProfile && where.id?.$in) {
          return [
            {
              id: profileId,
              entity: { id: personId, kind: 'person', tenantId, organizationId: orgId },
            },
            {
              id: otherOrgProfileId,
              entity: {
                id: '00000000-0000-4000-8000-000000000099',
                kind: 'person',
                tenantId,
                organizationId: '00000000-0000-4000-8000-000000000999',
              },
            },
            {
              id: companyProfileId,
              entity: {
                id: '00000000-0000-4000-8000-000000000098',
                kind: 'company',
                tenantId,
                organizationId: orgId,
              },
            },
          ]
        }
        return []
      }),
    } as any

    const recordIds = await customerPersonProfilePrivacyLink.resolveRecordIdsForSubject(
      em,
      { tenantId, organizationId: orgId },
      personId,
    )
    expect(recordIds).toEqual([profileId])

    const subjectMap = await customerPersonProfilePrivacyLink.resolveSubjectIdsForRecords(
      em,
      { tenantId, organizationId: orgId },
      [profileId, otherOrgProfileId, companyProfileId, 'not-a-uuid'],
    )
    expect(Array.from(subjectMap.entries())).toEqual([[profileId, personId]])
  })
})
