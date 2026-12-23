import type { EntityManager } from '@mikro-orm/postgresql'
import * as findMod from '@open-mercato/shared/lib/encryption/find'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { CustomerContactPoint, CustomerEmailThreadSummary, CustomerEntity, CustomerPersonProfile } from '../../data/entities'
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

  describe('email thread summaries of the subject', () => {
    const otherPersonId = '00000000-0000-4000-8000-000000000021'
    const otherOrgId = '00000000-0000-4000-8000-000000000003'
    const summaryRows = [
      {
        id: 'summary-1',
        tenantId,
        organizationId: orgId,
        entityId: personId,
        threadKey: 'thread-1',
        messageSetDigest: 'a'.repeat(64),
        locale: 'pl',
        summary: 'Jane asks for a revised offer by Friday.',
        sentiment: 'positive',
        messageCount: 4,
        createdAt: new Date('2026-12-10T09:00:00.000Z'),
        updatedAt: new Date('2026-12-10T09:00:00.000Z'),
      },
      {
        id: 'summary-2',
        tenantId,
        organizationId: orgId,
        entityId: personId,
        threadKey: 'thread-1',
        messageSetDigest: 'b'.repeat(64),
        locale: 'en',
        summary: 'Jane complains about the delayed delivery.',
        sentiment: 'negative',
        messageCount: 6,
        createdAt: new Date('2026-12-11T09:00:00.000Z'),
        updatedAt: new Date('2026-12-11T09:00:00.000Z'),
      },
      {
        id: 'summary-other-person',
        tenantId,
        organizationId: orgId,
        entityId: otherPersonId,
        threadKey: 'thread-9',
        messageSetDigest: 'c'.repeat(64),
        locale: 'en',
        summary: 'A thread of another person that happens to quote Jane.',
        sentiment: 'neutral',
        messageCount: 2,
        createdAt: new Date('2026-12-12T09:00:00.000Z'),
        updatedAt: new Date('2026-12-12T09:00:00.000Z'),
      },
      {
        id: 'summary-other-organization',
        tenantId,
        organizationId: otherOrgId,
        entityId: personId,
        threadKey: 'thread-1',
        messageSetDigest: 'd'.repeat(64),
        locale: 'en',
        summary: 'The same person id in another organization.',
        sentiment: 'neutral',
        messageCount: 1,
        createdAt: new Date('2026-12-13T09:00:00.000Z'),
        updatedAt: new Date('2026-12-13T09:00:00.000Z'),
      },
    ]

    function matchingSummaries(where: unknown) {
      const filter = (where ?? {}) as Record<string, unknown>
      return summaryRows.filter((row) =>
        row.entityId === filter.entityId
        && row.tenantId === filter.tenantId
        && (filter.organizationId === undefined || row.organizationId === filter.organizationId),
      )
    }

    function buildSummaryHarness() {
      findOneWithDecryptionMock.mockResolvedValue({
        id: personId,
        tenantId,
        organizationId: orgId,
        kind: 'person',
        displayName: 'Jane Doe',
        isActive: true,
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-01T10:00:00.000Z'),
        deletedAt: null,
      })
      findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: unknown) =>
        entity === CustomerEmailThreadSummary ? matchingSummaries(where) : [],
      )
      const count = jest.fn(async (entity: unknown, where: unknown) =>
        entity === CustomerEmailThreadSummary ? matchingSummaries(where).length : 0,
      )
      const em = { getKysely: () => createInteractionKysely([], []), count } as unknown as EntityManager
      const request = {
        scope: { tenantId, organizationId: orgId },
        subject: { kind: 'customers:person', id: personId },
        lookup: {},
      }
      return { handler: createCustomersPrivacyHandler(em, null), count, request }
    }

    it('exports the decrypted summaries of the person and nobody else', async () => {
      const { handler, request } = buildSummaryHarness()

      const exported = await handler.exportSubject(request)

      const section = exported.sections.find((entry) => entry.key === 'email_thread_summaries')
      expect(section?.records).toEqual([
        {
          id: 'summary-1',
          entityId: personId,
          locale: 'pl',
          summary: 'Jane asks for a revised offer by Friday.',
          sentiment: 'positive',
          messageCount: 4,
          createdAt: '2026-12-10T09:00:00.000Z',
        },
        {
          id: 'summary-2',
          entityId: personId,
          locale: 'en',
          summary: 'Jane complains about the delayed delivery.',
          sentiment: 'negative',
          messageCount: 6,
          createdAt: '2026-12-11T09:00:00.000Z',
        },
      ])
      const serialized = JSON.stringify(exported)
      expect(serialized).not.toContain('summary-other-person')
      expect(serialized).not.toContain('A thread of another person')
      expect(serialized).not.toContain('summary-other-organization')
    })

    it('reads the summaries through the decrypting finder, filtered by the person and the request scope', async () => {
      const { handler, request } = buildSummaryHarness()

      await handler.exportSubject(request)

      const summaryReads = findWithDecryptionMock.mock.calls.filter((call) => call[1] === CustomerEmailThreadSummary)
      expect(summaryReads).toHaveLength(1)
      expect(summaryReads[0][2]).toEqual({ entityId: personId, tenantId, organizationId: orgId })
      expect(summaryReads[0][4]).toEqual({ tenantId, organizationId: orgId })
    })

    it('never exports the message set digest or the thread key', async () => {
      const { handler, request } = buildSummaryHarness()

      const exported = await handler.exportSubject(request)

      const section = exported.sections.find((entry) => entry.key === 'email_thread_summaries')
      for (const record of section?.records ?? []) {
        expect(Object.keys(record).sort()).toEqual([
          'createdAt',
          'entityId',
          'id',
          'locale',
          'messageCount',
          'sentiment',
          'summary',
        ])
      }
      const serialized = JSON.stringify(exported)
      expect(serialized).not.toContain('messageSetDigest')
      expect(serialized).not.toContain('message_set_digest')
      expect(serialized).not.toContain('a'.repeat(64))
      expect(serialized).not.toContain('b'.repeat(64))
    })

    it('counts exactly the rows it exports', async () => {
      const { handler, count, request } = buildSummaryHarness()

      const counted = await handler.countSubject!(request)
      const exported = await handler.exportSubject(request)

      const exportedRecords = exported.sections.find((entry) => entry.key === 'email_thread_summaries')?.records ?? []
      expect(counted.sections).toContainEqual({ key: 'email_thread_summaries', records: 2 })
      expect(exportedRecords).toHaveLength(2)
      expect(count).toHaveBeenCalledWith(CustomerEmailThreadSummary, {
        entityId: personId,
        tenantId,
        organizationId: orgId,
      })
    })

    it('omits the section from the count and the export when the person has no summary', async () => {
      const { handler, request } = buildSummaryHarness()
      const withoutSummaries = { ...request, subject: { kind: 'customers:person', id: '00000000-0000-4000-8000-000000000022' } }
      findOneWithDecryptionMock.mockResolvedValue({
        id: withoutSummaries.subject.id,
        tenantId,
        organizationId: orgId,
        kind: 'person',
        displayName: 'No Summaries',
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        updatedAt: new Date('2026-12-01T10:00:00.000Z'),
        deletedAt: null,
      })

      const counted = await handler.countSubject!(withoutSummaries)
      const exported = await handler.exportSubject(withoutSummaries)

      expect(counted.sections.map((entry) => entry.key)).not.toContain('email_thread_summaries')
      expect(exported.sections.map((entry) => entry.key)).not.toContain('email_thread_summaries')
    })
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
