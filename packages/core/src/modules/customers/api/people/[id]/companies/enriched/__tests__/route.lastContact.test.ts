/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '55555555-5555-4555-8555-555555555555'
const personId = '33333333-3333-4333-8333-333333333333'
const companyAId = '44444444-4444-4444-8444-444444444444'
const companyBId = '66666666-6666-4666-8666-666666666666'

const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockGetGrantedFeatures = jest.fn()
const mockResolveLastContactAccess = jest.fn()
const mockLoadLastContactedAt = jest.fn()

const em = {
  fork: jest.fn(),
}

const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'moduleConfigService') return undefined
    if (token === 'em') return em
    if (token === 'rbacService') return { getGrantedFeatures: mockGetGrantedFeatures }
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

jest.mock('../../../../../../lib/interactionRecency', () => ({
  LAST_CONTACT_REQUIRED_FEATURE: 'customers.interactions.view',
  resolveLastContactAccess: (...args: unknown[]) => mockResolveLastContactAccess(...args),
  loadLastContactedAt: (...args: unknown[]) => mockLoadLastContactedAt(...args),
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

const companyA = {
  id: companyAId,
  kind: 'company',
  displayName: 'Alpha Corp',
  tenantId,
  organizationId,
  deletedAt: null,
  status: null,
  lifecycleStage: null,
  temperature: null,
  renewalQuarter: null,
}

const companyB = {
  id: companyBId,
  kind: 'company',
  displayName: 'Beta Corp',
  tenantId,
  organizationId,
  deletedAt: null,
  status: null,
  lifecycleStage: null,
  temperature: null,
  renewalQuarter: null,
}

function callRoute(query = '') {
  const url = `http://localhost/api/customers/people/${personId}/companies/enriched${query}`
  return GET(new Request(url), { params: { id: personId } })
}

describe('GET /api/customers/people/[id]/companies/enriched lastContactAt ACL and privacy (#13962)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.fork.mockReturnValue(em)
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'CustomerPersonProfile') return null
      return person
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'CustomerPersonCompanyLink') {
        return [
          { id: 'link-a', isPrimary: true, company: companyA },
          { id: 'link-b', isPrimary: false, company: companyB },
        ]
      }
      return []
    })
  })

  it('returns null lastContactAt and skips interaction recency queries without customers.interactions.view', async () => {
    mockGetGrantedFeatures.mockResolvedValue(['customers.people.view', 'customers.companies.view'])

    const response = await callRoute('?sort=recent')
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(mockResolveLastContactAccess).not.toHaveBeenCalled()
    expect(mockLoadLastContactedAt).not.toHaveBeenCalled()
    expect(body.items.map((item: { companyId: string; lastContactAt: string | null }) => ({
      companyId: item.companyId,
      lastContactAt: item.lastContactAt,
    }))).toEqual([
      { companyId: companyAId, lastContactAt: null },
      { companyId: companyBId, lastContactAt: null },
    ])
  })

  it('delegates lastContactAt loading to interactionRecency with private-mail filtering when customers.interactions.view is granted', async () => {
    const visibleAt = '2026-03-01T10:00:00.000Z'
    const access = {
      allowedOrganizationIds: [organizationId],
      viewerUserId: userId,
      accessPredicate: null,
      sharedChannelRelation: null,
    }
    mockGetGrantedFeatures.mockResolvedValue([
      'customers.people.view',
      'customers.companies.view',
      'customers.interactions.view',
    ])
    mockResolveLastContactAccess.mockResolvedValue(access)
    // Company B has a visible interaction; Company A only had a colleague's private email (filtered out -> null).
    mockLoadLastContactedAt.mockResolvedValue(
      new Map<string, string | null>([
        [companyAId, null],
        [companyBId, visibleAt],
      ]),
    )

    const response = await callRoute('?sort=recent')
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mockResolveLastContactAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        container,
        em,
        tenantId,
        target: 'entity',
        organizationIds: [organizationId],
      }),
    )
    expect(mockLoadLastContactedAt).toHaveBeenCalledWith(
      expect.objectContaining({
        em,
        target: 'entity',
        tenantId,
        access,
        parents: [
          { id: companyAId, organizationId },
          { id: companyBId, organizationId },
        ],
      }),
    )
    expect(body.items.map((item: { companyId: string; lastContactAt: string | null }) => ({
      companyId: item.companyId,
      lastContactAt: item.lastContactAt,
    }))).toEqual([
      { companyId: companyBId, lastContactAt: visibleAt },
      { companyId: companyAId, lastContactAt: null },
    ])
  })

  it('returns null lastContactAt when resolveLastContactAccess denies access (e.g. field-level guard)', async () => {
    mockGetGrantedFeatures.mockResolvedValue([
      'customers.people.view',
      'customers.companies.view',
      'customers.interactions.view',
    ])
    mockResolveLastContactAccess.mockResolvedValue({
      allowedOrganizationIds: [],
      viewerUserId: userId,
      accessPredicate: null,
      sharedChannelRelation: null,
    })

    const response = await callRoute()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mockResolveLastContactAccess).toHaveBeenCalledTimes(1)
    expect(mockLoadLastContactedAt).not.toHaveBeenCalled()
    expect(body.items.every((item: { lastContactAt: string | null }) => item.lastContactAt === null)).toBe(true)
  })
})
