import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { MessageExternalParticipant } from '../../data/entities'
import { createMessagesPrivacyHandler } from '../privacy'

const findWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const row = {
  id: 'p1', messageId: 'm1', role: 'to', email: 'a@example.com', name: null, deliveryStatus: 'sent', emailHash: 'stored-hash',
  sentAt: new Date('2026-01-01T00:00:00Z'), createdAt: new Date('2026-01-01T00:00:00Z'),
}

describe('messages privacy handler', () => {
  const participantWhere = () =>
    findWithDecryption.mock.calls.find((call) => call[1] === MessageExternalParticipant)?.[2]
  const resolveRows = (rows: unknown[]) =>
    findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) =>
      entity === MessageExternalParticipant ? rows : [])

  beforeEach(() => findWithDecryption.mockReset())

  it('returns nothing without an email lookup', async () => {
    const handler = createMessagesPrivacyHandler({} as never)
    expect(await handler.countSubject!({ scope, lookup: {} })).toEqual({ sections: [], files: 0 })
    expect(participantWhere()).toBeUndefined()
  })

  it('exports tenant/org scoped participants matched by email hash', async () => {
    resolveRows([row])
    const handler = createMessagesPrivacyHandler({} as never)
    const result = await handler.exportSubject({ scope, lookup: { emails: ['A@example.com'] } })
    const section = result.sections.find((entry) => entry.key === 'message_external_participants')
    expect(section?.records[0]).toMatchObject({ id: 'p1', email: 'a@example.com', sentAt: '2026-01-01T00:00:00.000Z' })
    const where = participantWhere()
    expect(where).toMatchObject({ tenantId: scope.tenantId, $or: [{ organizationId: scope.organizationId }, { organizationId: null }] })
    expect(where.emailHash.$in).toContain(hashForLookup('a@example.com'))
    expect(JSON.stringify(result)).not.toMatch(/hash/i)
  })

  it('deletes matched participants on erase', async () => {
    resolveRows([{ ...row, organizationId: scope.organizationId }])
    const em = { nativeDelete: jest.fn(), flush: jest.fn() }
    const handler = createMessagesPrivacyHandler(em as never)
    const result = await handler.eraseSubject({ scope, lookup: { emails: ['a@example.com'] } } as never, {} as never)
    expect(em.nativeDelete).toHaveBeenCalledWith(MessageExternalParticipant, { id: { $in: ['p1'] } })
    expect(result.deleted).toBe(1)
    expect(result.tableBreakdown).toContainEqual({ table: 'message_external_participants', action: 'delete', count: 1 })
  })

  it('omits the organization filter when the scope has no organization', async () => {
    resolveRows([])
    const handler = createMessagesPrivacyHandler({} as never)
    await handler.countSubject!({ scope: { tenantId: scope.tenantId, organizationId: null }, lookup: { emails: ['a@example.com'] } })
    expect(participantWhere()).not.toHaveProperty('$or')
  })
})
