import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { findEntityIdsBySearchTokensCompat } from '@open-mercato/shared/lib/search/tokenLookup'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { Role, User } from '@open-mercato/core/modules/auth/data/entities'
import { GET, metadata } from '../route'

const owner = '33333333-3333-4333-8333-333333333333'
const auth = { sub: owner, tenantId: 'tenant-1', orgId: 'org-1' }
const em = { fork: () => em, getKysely: () => ({}) }

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => auth.orgId),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => em }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findAndCountWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/search/tokenLookup', () => ({ findEntityIdsBySearchTokensCompat: jest.fn() }))
jest.mock('@open-mercato/shared/lib/search/tokenKey', () => ({ resolveSearchTokenKeyDepsFromContainer: () => undefined }))
jest.mock('@open-mercato/core/modules/auth/lib/userDataSubject', () => ({ resolveUserDataSubject: jest.fn() }))

const findAndCount = jest.mocked(findAndCountWithDecryption)
const tokenLookup = jest.mocked(findEntityIdsBySearchTokensCompat)
const resolveSubject = jest.mocked(resolveUserDataSubject)

function get(query: string) {
  return GET(new Request(`http://localhost/api/dashboards/views/share-recipients?${query}`))
}

beforeEach(() => {
  jest.clearAllMocks()
  resolveSubject.mockResolvedValue(owner)
  findAndCount.mockResolvedValue([[], 0] as never)
})

test('only needs the share feature', () => {
  expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['dashboards.views.share'] })
})

test('pages people of the caller organization without the caller, returning id and label only', async () => {
  findAndCount.mockResolvedValue([[
    { id: 'u2', name: null, email: 'zed@example.com', passwordHash: 'secret' },
    { id: 'u1', name: 'Ada', email: 'ada@example.com', passwordHash: 'secret' },
  ], 41] as never)

  const response = await get('kind=user&page=3')
  const body = await response.json()

  expect(response.status).toBe(200)
  const [, entity, where, options, scope] = findAndCount.mock.calls[0]
  expect(entity).toBe(User)
  expect(where).toEqual({ tenantId: 'tenant-1', deletedAt: null, id: { $ne: owner }, organizationId: 'org-1' })
  expect(options).toEqual(expect.objectContaining({ limit: 20, offset: 40 }))
  expect(scope).toEqual({ tenantId: 'tenant-1', organizationId: 'org-1' })
  expect(body).toEqual({
    items: [
      { id: 'u1', label: 'Ada', sublabel: 'ada@example.com' },
      { id: 'u2', label: 'zed@example.com', sublabel: null },
    ],
    total: 41,
    page: 3,
    pageSize: 20,
  })
})

test('searches people by name or through search tokens of the encrypted email', async () => {
  tokenLookup.mockResolvedValue(['u9'])

  await get('kind=user&q=ada')

  expect(tokenLookup).toHaveBeenCalledWith(expect.objectContaining({ entityType: 'auth:user', query: 'ada', scope: { tenantId: 'tenant-1', organizationId: 'org-1' } }))
  expect(findAndCount.mock.calls[0][2]).toEqual(expect.objectContaining({
    $or: [{ name: { $ilike: '%ada%' } }, { id: { $in: ['u9'] } }],
  }))
})

test('resolves selected recipients by id and searches roles of the tenant by name', async () => {
  const selected = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  await get(`kind=user&ids=${selected}`)
  expect(findAndCount.mock.calls[0][2]).toEqual(expect.objectContaining({ id: { $in: [selected], $ne: owner } }))

  findAndCount.mockResolvedValue([[{ id: 'r1', name: 'Sales' }], 1] as never)
  const response = await get('kind=role&q=sal')
  expect(findAndCount.mock.calls[1][1]).toBe(Role)
  expect(findAndCount.mock.calls[1][2]).toEqual({ tenantId: 'tenant-1', deletedAt: null, name: { $ilike: '%sal%' } })
  expect((await response.json()).items).toEqual([{ id: 'r1', label: 'Sales', sublabel: null }])
})

test('rejects an unknown kind and an API key without a bound user', async () => {
  expect((await get('kind=group')).status).toBe(400)
  resolveSubject.mockResolvedValue(null)
  expect((await get('kind=user')).status).toBe(403)
  expect(findAndCount).not.toHaveBeenCalled()
})

test('looks up recipients in the organization selected by the dispatcher', async () => {
  jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockResolvedValueOnce('org-2')

  expect((await get('kind=user')).status).toBe(200)
  const [, , where, , scope] = findAndCount.mock.calls[0]
  expect(where).toMatchObject({ tenantId: 'tenant-1', organizationId: 'org-2' })
  expect(scope).toEqual({ tenantId: 'tenant-1', organizationId: 'org-2' })
})
