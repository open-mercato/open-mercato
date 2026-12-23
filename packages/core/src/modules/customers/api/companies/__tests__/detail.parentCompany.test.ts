/** @jest-environment node */

import { CustomerCompanyProfile, CustomerEntity } from '../../../data/entities'
import { GET, openApi } from '../[id]/route'

const scope = {
  tenantId: 'a8107700-0000-4000-8000-000000000001',
  organizationId: 'a8107700-0000-4000-8000-000000000002',
}
const childId = 'a8107700-0000-4000-8000-000000000003'
const childProfileId = 'a8107700-0000-4000-8000-000000000004'
const parentId = 'a8107700-0000-4000-8000-000000000005'
const parentProfileId = 'a8107700-0000-4000-8000-000000000006'
const parent = {
  id: parentId,
  displayName: 'Decrypted parent',
  isActive: false,
  updatedAt: new Date('2026-10-22T09:30:00Z'),
  companyProfile: { id: parentProfileId, updatedAt: new Date('2026-10-21T08:00:00Z') },
}
const mockEm = {}
const mockCache = new Map<string, unknown>()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (token: string) => token === 'moduleConfigService' ? undefined : token === 'em'
      ? mockEm
      : { getGrantedFeatures: async () => ['customers.companies.view'], userHasAllFeatures: async () => false },
  }),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'api_key:test', tenantId: scope.tenantId, isApiKey: true }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: null, allowedIds: null, tenantId: scope.tenantId }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  isCrudCacheEnabled: () => true,
  resolveCrudCache: () => mockCache,
}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: async () => ({}) }))
jest.mock('../../../lib/customFieldRouting', () => ({
  resolveCompanyCustomFieldRouting: async () => new Map(),
  mergeCompanyCustomFieldValues: () => ({}),
}))
jest.mock('../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: async () => ({ unified: false }),
}))

function setChildParent(parentCompanyId: string | null, taxId: string | null = null, updatedAt = new Date('2026-10-22T13:00:00Z')) {
  const profile = { ...scope, id: childProfileId, parentCompanyId, legalName: 'Child Ltd.', taxId }
  const child = {
    ...scope,
    id: childId,
    companyProfile: profile,
    displayName: 'Child',
    isActive: true,
    createdAt: new Date('2026-10-22T12:00:00Z'),
    updatedAt,
  }
  mockFindOneWithDecryption.mockImplementation(async (_em, entity) => {
    if (entity === CustomerEntity) return child
    if (entity === CustomerCompanyProfile) return profile
    return null
  })
}

async function getDetail() {
  const response = await GET(new Request(`http://localhost/api/customers/companies/${childId}`), { params: { id: childId } })
  expect(response.status).toBe(200)
  return response.json()
}

describe('company detail parent', () => {
  beforeEach(() => {
    mockCache.clear()
    mockFindWithDecryption.mockReset().mockImplementation(async (_em, entity) => entity === CustomerEntity ? [parent] : [])
    setChildParent(parentId)
  })

  it('returns a scoped, decrypted parent reference and the parent ID on the profile', async () => {
    const detail = await getDetail()
    expect(detail.parentCompanyId).toBe(parentId)
    expect(detail.parentCompany).toEqual({
      id: parentId,
      displayName: parent.displayName,
      isActive: false,
      updatedAt: parent.updatedAt.toISOString(),
    })
    expect(detail.profile).toEqual({ id: childProfileId, legalName: 'Child Ltd.', taxId: null, parentCompanyId: parentId })
    const parentReads = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === CustomerEntity)
    expect(parentReads).toEqual([[
      mockEm,
      CustomerEntity,
      { ...scope, id: { $in: [parentId] }, kind: 'company', deletedAt: null },
      expect.anything(),
      scope,
    ]])
    const schema = openApi.methods?.GET?.responses?.find((response) => response.status === 200)?.schema
    expect(schema?.parse(detail)).toMatchObject({ parentCompanyId: parentId, parentCompany: detail.parentCompany })
  })

  it('keeps the tax mirror out of cached detail and supplies the current scoped value on a hit', async () => {
    setChildParent(parentId, 'DE00999')
    expect((await getDetail()).profile.taxId).toBe('DE00999')
    expect(mockCache.size).toBe(1)
    expect(JSON.stringify([...mockCache.values()])).not.toContain('DE00999')
    setChildParent(parentId, 'DE00111')
    expect((await getDetail()).profile.taxId).toBe('DE00111')
    expect(JSON.stringify([...mockCache.values()])).not.toContain('DE00111')
  })

  it('never pairs a fresh VAT ID with the company version cached before the edit', async () => {
    setChildParent(parentId, 'DE00999')
    await getDetail()
    const newer = new Date('2026-10-22T13:00:01Z')
    setChildParent(parentId, 'DE00444', newer)
    expect(await getDetail()).toMatchObject({ company: { updatedAt: newer.toISOString() }, profile: { taxId: 'DE00444' } })
    expect(JSON.stringify([...mockCache.values()])).not.toContain('DE00444')
  })

  it('preserves the stored id when a previously cached parent becomes ineligible, then reflects an edge clear', async () => {
    expect((await getDetail()).parentCompany?.id).toBe(parentId)
    expect([...mockCache.values()]).toEqual([expect.objectContaining({ parentCompanyId: parentId, parentCompany: null })])
    mockFindWithDecryption.mockResolvedValue([])
    expect(await getDetail()).toMatchObject({ parentCompanyId: parentId, parentCompany: null })
    setChildParent(null)
    mockFindWithDecryption.mockClear()
    expect(await getDetail()).toMatchObject({ parentCompanyId: null, parentCompany: null })
    expect(mockFindWithDecryption.mock.calls.some(([, entity]) => entity === CustomerEntity)).toBe(false)
  })
})
