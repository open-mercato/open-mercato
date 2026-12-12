import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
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
  beforeEach(() => findWithDecryption.mockReset())

  it('returns nothing without an email lookup', async () => {
    const handler = createMessagesPrivacyHandler({} as never)
    expect(await handler.countSubject!({ scope, lookup: {} })).toEqual({ sections: [], files: 0 })
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('exports tenant/org scoped participants matched by email hash', async () => {
    findWithDecryption.mockResolvedValue([row])
    const handler = createMessagesPrivacyHandler({} as never)
    const result = await handler.exportSubject({ scope, lookup: { emails: ['A@example.com'] } })
    expect(result.sections[0].records[0]).toMatchObject({ id: 'p1', email: 'a@example.com', sentAt: '2026-01-01T00:00:00.000Z' })
    const where = findWithDecryption.mock.calls[0][2]
    expect(where).toMatchObject({ tenantId: scope.tenantId, organizationId: scope.organizationId })
    expect(where.emailHash.$in).toContain(hashForLookup('a@example.com'))
    expect(JSON.stringify(result)).not.toMatch(/hash/i)
  })

  it('omits the organization filter when the scope has no organization', async () => {
    findWithDecryption.mockResolvedValue([])
    const handler = createMessagesPrivacyHandler({} as never)
    await handler.countSubject!({ scope: { tenantId: scope.tenantId, organizationId: null }, lookup: { emails: ['a@example.com'] } })
    expect(findWithDecryption.mock.calls[0][2]).not.toHaveProperty('organizationId')
  })
})
