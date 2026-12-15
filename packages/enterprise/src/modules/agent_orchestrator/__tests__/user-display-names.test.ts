/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { displayNameOf, loadUserDisplayNames } from '../lib/identity/userDisplayNames'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: jest.fn(() => ({ api_keys: { api_key: 'api_keys:api_key' } })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string, params?: Record<string, string>) =>
      fallback.replace('{name}', params?.name ?? ''),
  })),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const NAMED = '33333333-3333-4333-8333-333333333333'
const EMAIL_ONLY = '44444444-4444-4444-8444-444444444444'
const API_KEY = '55555555-5555-4555-8555-555555555555'
const REVOKED_KEY = '66666666-6666-4666-8666-666666666666'
const FOREIGN = '77777777-7777-4777-8777-777777777777'

const em = {} as EntityManager

async function findMock() {
  const { findWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
  return findWithDecryption as jest.Mock
}

describe('loadUserDisplayNames', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('skips the lookup when no uuid is given', async () => {
    const find = await findMock()
    expect(await loadUserDisplayNames(em, { tenantId: TENANT }, ['rule:threshold', null, undefined, ''])).toEqual({})
    expect(find).not.toHaveBeenCalled()
  })

  it('binds the user and API-key lookups to the caller tenant', async () => {
    const find = await findMock()
    find.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'User') {
        return [
          { id: NAMED, name: 'Ada Operator', email: 'ada@example.com' },
          { id: EMAIL_ONLY, name: null, email: 'ops@example.com' },
        ]
      }
      if (entity?.name === 'ApiKey') {
        return [
          { id: API_KEY, name: 'ci', deletedAt: null },
          { id: REVOKED_KEY, name: 'old', deletedAt: new Date('2026-01-01T00:00:00.000Z') },
        ]
      }
      return []
    })

    const names = await loadUserDisplayNames(
      em,
      { tenantId: TENANT, organizationId: ORG },
      [NAMED, EMAIL_ONLY, API_KEY, REVOKED_KEY, FOREIGN, NAMED, 'rule:threshold'],
    )

    expect(names).toEqual({
      [NAMED]: 'Ada Operator',
      [EMAIL_ONLY]: 'ops@example.com',
      [API_KEY]: 'API key: ci',
      [REVOKED_KEY]: 'API key: old (revoked)',
    })
    const userCall = find.mock.calls.find((call) => (call[1] as { name?: string }).name === 'User')!
    expect(userCall[2]).toEqual({
      id: { $in: [NAMED, EMAIL_ONLY, API_KEY, REVOKED_KEY, FOREIGN] },
      tenantId: TENANT,
      deletedAt: null,
    })
    expect(userCall[4]).toEqual({ tenantId: TENANT, organizationId: ORG })
    const apiKeyCall = find.mock.calls.find((call) => (call[1] as { name?: string }).name === 'ApiKey')!
    expect(apiKeyCall[2]).toEqual({ id: { $in: [API_KEY, REVOKED_KEY, FOREIGN] }, tenantId: TENANT })
    expect(displayNameOf(names, FOREIGN)).toBeNull()
  })

  it('does not query API keys when every id resolved to a user', async () => {
    const find = await findMock()
    find.mockResolvedValueOnce([{ id: NAMED, name: 'Ada Operator', email: 'ada@example.com' }])

    expect(await loadUserDisplayNames(em, { tenantId: TENANT }, [NAMED])).toEqual({ [NAMED]: 'Ada Operator' })
    expect(find).toHaveBeenCalledTimes(1)
  })
})
