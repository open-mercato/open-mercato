/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '55555555-5555-4555-8555-555555555555'
const personId = '33333333-3333-4333-8333-333333333333'
const profileCompanyId = '44444444-4444-4444-8444-444444444444'
const linkedCompanyId = '66666666-6666-4666-8666-666666666666'
const linkId = '77777777-7777-4777-8777-777777777777'

const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

const em = {
  fork: jest.fn(),
}

const rbacService = {
  getGrantedFeatures: jest.fn(async (
    subjectId: string,
    scope: { tenantId: string; organizationId: string },
  ) => subjectId === userId && scope.tenantId === tenantId && scope.organizationId === organizationId
    ? ['customers.companies.view']
    : []),
}

const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return em
    if (token === 'rbacService') return rbacService
    throw new Error(`[internal] Unexpected container token: ${token}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: userId,
    tenantId,
    orgId: organizationId,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId],
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeGuard', () => ({
  isOrganizationReadAccessAllowed: jest.fn(() => true),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../../../../lib/personCompanyLinkTable', () => ({
  withActiveCustomerPersonCompanyLinkFilter: jest.fn(async () => ({ active: true })),
  filterActivePersonCompanyLinks: jest.fn((links: unknown[]) => links),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: jest.fn(() => ({ child: jest.fn().mockReturnThis(), error: jest.fn() })),
}))

import { GET } from '../route'

const person = {
  id: personId,
  kind: 'person',
  tenantId,
  organizationId,
}

function buildCompany(id: string, displayName: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    kind: 'company',
    displayName,
    tenantId,
    organizationId,
    deletedAt: null,
    status: null,
    lifecycleStage: null,
    temperature: null,
    renewalQuarter: null,
    ...overrides,
  }
}

function mockData(options: {
  links: Array<{ id: string; isPrimary: boolean; company: ReturnType<typeof buildCompany> }>
  profileCompany: ReturnType<typeof buildCompany> | null
  companyProfiles?: unknown[]
}) {
  mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
    if (entity?.name === 'CustomerPersonProfile') {
      return { id: 'profile-1', entity: person, company: options.profileCompany }
    }
    return person
  })
  mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
    if (entity?.name === 'CustomerPersonCompanyLink') return options.links
    if (entity?.name === 'CustomerCompanyProfile') return options.companyProfiles ?? []
    return []
  })
}

async function callRoute() {
  const response = await GET(
    new Request(`http://localhost/api/customers/people/${personId}/companies/enriched`),
    { params: { id: personId } },
  )
  return { status: response.status, body: await response.json() }
}

describe('GET /api/customers/people/[id]/companies/enriched profile company fallback (#8380)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetGrantedFeatures.mockResolvedValue(['customers.*'])
    em.fork.mockReturnValue(em)
  })

  it('lists the profile company as the primary row when the person has no link rows', async () => {
    const company = buildCompany(profileCompanyId, 'Seeded Corp')
    mockData({
      links: [],
      profileCompany: company,
      companyProfiles: [{ entity: { id: profileCompanyId }, industry: 'Retail' }],
    })

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body.total).toBe(1)
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      linkId: profileCompanyId,
      companyId: profileCompanyId,
      displayName: 'Seeded Corp',
      isPrimary: true,
      subtitle: 'Retail',
    })
    expect(body.items[0].profile).toMatchObject({ industry: 'Retail' })
  })

  it('does not duplicate the profile company when a link row already covers it', async () => {
    const company = buildCompany(profileCompanyId, 'Linked Corp')
    mockData({
      links: [{ id: linkId, isPrimary: true, company }],
      profileCompany: company,
    })

    const { body } = await callRoute()

    expect(body.total).toBe(1)
    expect(body.items[0]).toMatchObject({ linkId, companyId: profileCompanyId, isPrimary: true })
  })

  it('adds a profile-only company next to linked ones without stealing the primary flag', async () => {
    const linked = buildCompany(linkedCompanyId, 'Alpha Linked')
    const profileOnly = buildCompany(profileCompanyId, 'Beta Profile')
    mockData({
      links: [{ id: linkId, isPrimary: true, company: linked }],
      profileCompany: profileOnly,
    })

    const { body } = await callRoute()

    expect(body.total).toBe(2)
    expect(body.items).toEqual([
      expect.objectContaining({ linkId, companyId: linkedCompanyId, isPrimary: true }),
      expect.objectContaining({ linkId: profileCompanyId, companyId: profileCompanyId, isPrimary: false }),
    ])
  })

  it('ignores a soft-deleted profile company', async () => {
    mockData({
      links: [],
      profileCompany: buildCompany(profileCompanyId, 'Gone Corp', { deletedAt: new Date('2026-01-01T00:00:00.000Z') }),
    })

    const { body } = await callRoute()

    expect(body.total).toBe(0)
    expect(body.items).toEqual([])
  })

  it('ignores a profile company outside the person organization', async () => {
    mockData({
      links: [],
      profileCompany: buildCompany(profileCompanyId, 'Foreign Corp', {
        organizationId: '99999999-9999-4999-8999-999999999999',
      }),
    })

    const { body } = await callRoute()

    expect(body.total).toBe(0)
  })
})
