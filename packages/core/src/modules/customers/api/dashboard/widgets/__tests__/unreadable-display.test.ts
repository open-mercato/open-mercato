import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { GET as getNewCustomers } from '../new-customers/route'
import { GET as getNewDeals } from '../new-deals/route'

const mockFind = jest.fn()

jest.mock('../utils', () => ({
  resolveWidgetScope: async () => ({
    container: {
      resolve: (name: string) => {
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        return null
      },
    },
    em: { find: mockFind },
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationIds: ['22222222-2222-4222-8222-222222222222'],
    auth: { sub: 'user-1', tenantId: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222' },
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

describe.each([
  { get: getNewCustomers, field: 'displayName' },
  { get: getNewDeals, field: 'title' },
])('dashboard widget display for $field', ({ get, field }) => {
  it('marks a partial response and keeps the original value intact', async () => {
    const sealed = encryptWithAesGcm('Unavailable label', Buffer.alloc(32, 7).toString('base64')).raw
    const first = { id: 'unreadable', [field]: sealed, createdAt: new Date('2026-01-01') }
    const second = { id: 'readable', [field]: 'Readable label', createdAt: new Date('2026-01-01') }
    mockFind.mockResolvedValueOnce([first, second])

    const response = await get(new Request('http://localhost/api?limit=5'))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [{ id: first.id, [field]: null }, { id: second.id, [field]: second[field] }],
      meta: { degraded: true },
    })
    expect(first[field]).toBe(sealed)
  })
})
