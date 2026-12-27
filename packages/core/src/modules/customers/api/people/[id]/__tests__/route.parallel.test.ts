/** @jest-environment node */

import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'

let mockCacheEnabled = false
const mockCache = { get: jest.fn(), set: jest.fn() }
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  isCrudCacheEnabled: () => mockCacheEnabled,
  resolveCrudCache: () => mockCacheEnabled ? mockCache : null,
}))


// Regression coverage for issue #3203: the people detail route must dispatch its
// independent enrichment reads in parallel instead of awaiting them one after
// another. The test makes findWithDecryption hang until all expected calls are
// in flight, which can only resolve if the route started them concurrently.

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveCustomerInteractionFeatureFlags = jest.fn()
const mockLoadCustomFieldValues = jest.fn()
const mockResolvePersonCustomFieldRouting = jest.fn()
const mockMergePersonCustomFieldValues = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockLoadPersonCompanyLinks = jest.fn()

const mockEm = {
  findOne: jest.fn(),
  find: jest.fn(),
  count: jest.fn(),
  createQueryBuilder: jest.fn(),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return {
      getGrantedFeatures: async () => ['customers.*'],
      userHasAllFeatures: async (_userId: string, [feature]: string[]) => feature !== 'customers.interactions.view',
    }
    if (token === 'queryEngine') return { query: jest.fn(async () => ({ items: [] })) }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeGuard', () => ({
  isOrganizationReadAccessAllowed: jest.fn(() => true),
}))

jest.mock('../../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn((...args: unknown[]) => mockResolveCustomerInteractionFeatureFlags(...args)),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn((args: unknown) => mockLoadCustomFieldValues(args)),
}))

jest.mock('../../../../lib/customFieldRouting', () => ({
  resolvePersonCustomFieldRouting: jest.fn((...args: unknown[]) => mockResolvePersonCustomFieldRouting(...args)),
  mergePersonCustomFieldValues: jest.fn((...args: unknown[]) => mockMergePersonCustomFieldValues(...args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('../../../../lib/interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(async () => []),
}))

jest.mock('../../../../lib/personCompanies', () => ({
  loadPersonCompanyLinks: jest.fn((...args: unknown[]) => mockLoadPersonCompanyLinks(...args)),
  summarizePersonCompanies: jest.fn(() => []),
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    customers: {
      customer_entity: 'customer_entity',
      customer_person_profile: 'customer_person_profile',
    },
  },
}), { virtual: true })

const PERSON_ID = '2408107d-0000-4000-8000-000000000010'

function buildPerson() {
  const createdAt = new Date('2026-04-10T08:00:00.000Z')
  return {
    id: PERSON_ID,
    kind: 'person',
    deletedAt: null,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    displayName: 'Ada Lovelace',
    description: null,
    ownerUserId: null,
    primaryEmail: null,
    primaryPhone: null,
    status: null,
    lifecycleStage: null,
    source: null,
    temperature: null,
    renewalQuarter: null,
    nextInteractionAt: null,
    nextInteractionName: null,
    nextInteractionRefId: null,
    nextInteractionIcon: null,
    nextInteractionColor: null,
    isActive: true,
    createdAt,
    updatedAt: createdAt,
  }
}

describe('GET /api/customers/people/[id] — parallel enrichment (issue #3203)', () => {
  afterEach(() => registerResponseEnrichers([]))
  beforeEach(() => {
    mockCacheEnabled = false
    mockCache.get.mockReset()
    mockCache.set.mockReset()
    jest.resetModules()
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockResolveCustomerInteractionFeatureFlags.mockReset()
    mockLoadCustomFieldValues.mockReset()
    mockResolvePersonCustomFieldRouting.mockReset()
    mockMergePersonCustomFieldValues.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockLoadPersonCompanyLinks.mockReset()
    mockEm.findOne.mockReset()
    mockEm.find.mockReset()
    mockEm.count.mockReset()
    mockEm.count.mockResolvedValue(0)
    mockEm.createQueryBuilder.mockReset()
    mockEm.createQueryBuilder.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
    })
    mockContainer.resolve.mockClear()

    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: false })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ filterIds: ['org-1'], selectedId: 'org-1', tenantId: 'tenant-1' })
    mockResolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified: false })
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockResolvePersonCustomFieldRouting.mockResolvedValue(new Map())
    mockMergePersonCustomFieldValues.mockReturnValue({})
    mockLoadPersonCompanyLinks.mockResolvedValue([])
    mockFindOneWithDecryption
      .mockResolvedValueOnce(buildPerson())
      .mockResolvedValue(null)
    mockFindWithDecryption.mockResolvedValue([])
  })

  it('dispatches the independent tag/label/interaction reads concurrently', async () => {
    let inFlight = 0
    let maxInFlight = 0
    let releaseGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })

    // The first batch of independent reads (tags, labels, and — with the include
    // flags below — comments + canonical interactions) all run through
    // findWithDecryption. Hold the first few open simultaneously: if the route
    // awaited them serially, only one would ever be in flight at a time and the
    // gate (released once two are concurrent) would never trip, hanging the test.
    mockFindWithDecryption.mockImplementation(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      if (maxInFlight >= 2) releaseGate()
      await gate
      inFlight -= 1
      return []
    })

    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/people/${PERSON_ID}?include=comments,interactions`),
      { params: { id: PERSON_ID } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.person.id).toBe(PERSON_ID)
    expect(maxInFlight).toBeGreaterThanOrEqual(2)
  })

  it.each(['monitor', null])('returns relationship health %s on the person without the lookup hash', async (relationshipHealth) => {
    mockFindOneWithDecryption.mockReset()
      .mockResolvedValueOnce({ ...buildPerson(), relationshipHealth, relationshipHealthHash: 'hidden' })
      .mockResolvedValue(null)
    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/people/${PERSON_ID}`),
      { params: { id: PERSON_ID } },
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.person.relationshipHealth).toBe(relationshipHealth)
    expect(body.person).not.toHaveProperty('relationshipHealthHash')
  })

  it('counts adapter-created tasks without loading the task preview (#6068)', async () => {
    mockEm.count.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) =>
      where.source === 'adapter:todo' ? 2 : 0,
    )

    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/people/${PERSON_ID}`),
      { params: { id: PERSON_ID } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.counts.todos).toBe(2)
    expect(body.todos).toEqual([])
  })

  it('preserves same-tenant cross-organization and offboarded authors on people details', async () => {
    const { CustomerActivity } = await import('../../../../data/entities')
    const { User } = await import('@open-mercato/core/modules/auth/data/entities')
    const authors = [
      { id: 'local-author', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null, name: 'Local author', email: 'local@example.com' },
      { id: 'foreign-author', tenantId: 'tenant-2', organizationId: 'org-2', deletedAt: null, name: 'Foreign author', email: 'foreign@example.com' },
      { id: 'other-org-author', tenantId: 'tenant-1', organizationId: 'org-2', deletedAt: null, name: 'Other org author', email: 'other-org@example.com' },
      { id: 'deleted-author', tenantId: 'tenant-1', organizationId: 'org-2', deletedAt: new Date(), name: 'Offboarded author', email: 'offboarded@example.com' },
    ]
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CustomerActivity) return authors.map((author) => ({
        id: `activity-${author.id}`, activityType: 'call', authorUserId: author.id,
        createdAt: new Date('2026-10-28T12:00:00Z'),
      }))
      if (entity === User) return authors.filter((author) =>
        (where.tenantId === undefined || author.tenantId === where.tenantId)
        && (where.organizationId === undefined || author.organizationId === where.organizationId)
        && (where.deletedAt === undefined || author.deletedAt === where.deletedAt))
      return []
    })

    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/people/${PERSON_ID}?include=activities`),
      { params: { id: PERSON_ID } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.activities).toEqual(expect.arrayContaining([
      expect.objectContaining({ authorUserId: 'local-author', authorName: 'Local author', authorEmail: 'local@example.com' }),
      expect.objectContaining({ authorUserId: 'deleted-author', authorName: 'Offboarded author', authorEmail: 'offboarded@example.com' }),
      expect.objectContaining({ authorUserId: 'foreign-author', authorName: null, authorEmail: null }),
      expect.objectContaining({ authorUserId: 'other-org-author', authorName: 'Other org author', authorEmail: 'other-org@example.com' }),
    ]))
    expect(mockFindWithDecryption).toHaveBeenCalledWith(mockEm, User, expect.objectContaining({
      tenantId: 'tenant-1',
    }), {}, { tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('enriches person cold/cache-hit reads and preserves cached native data', async () => {
    mockCacheEnabled = true
    mockCache.get.mockResolvedValue(null)
    let priority = 'high'
    const enrichOne = jest.fn(async (record: Record<string, unknown>) => ({ ...record, _example: { priority } }))
    registerResponseEnrichers([{ moduleId: 'example', enrichers: [{ id: 'example.priority', targetEntity: 'customers.person', timeout: 10, enrichOne }] }])
    const { GET } = await import('../route')
    const request = new Request(`http://localhost/api/customers/people/${PERSON_ID}`)
    const cold = await GET(request, { params: { id: PERSON_ID } })
    expect(await cold.json()).toMatchObject({ _example: { priority: 'high' }, person: { _example: { priority: 'high' } } })
    const base = mockCache.set.mock.calls[0][1] as Record<string, unknown>
    expect(base).not.toHaveProperty('_example')
    priority = 'critical'
    mockCache.get.mockResolvedValue(base)
    mockFindOneWithDecryption.mockResolvedValueOnce(buildPerson())
    const hit = await GET(request, { params: { id: PERSON_ID } })
    expect(await hit.json()).toMatchObject({ _example: { priority: 'critical' } })
    expect(base).not.toHaveProperty('_example')
    expect(base.person).not.toHaveProperty('_example')
    expect(enrichOne).toHaveBeenCalledTimes(2)
  })

  it.each([
    {
      label: 'resolves an active same-tenant creator display name',
      createdByUserId: 'creator-active',
      userRow: { id: 'creator-active', tenantId: 'tenant-1', deletedAt: null, name: '  Ada Lovelace  ', email: 'ada@example.com' },
      expectedName: 'Ada Lovelace',
    },
    {
      label: 'returns null for a soft-deleted creator',
      createdByUserId: 'creator-deleted',
      userRow: { id: 'creator-deleted', tenantId: 'tenant-1', deletedAt: new Date('2026-04-11T00:00:00.000Z'), name: 'Offboarded Creator', email: 'off@example.com' },
      expectedName: null,
    },
    {
      label: 'returns null without email fallback when creator has no display name',
      createdByUserId: 'creator-email-only',
      userRow: { id: 'creator-email-only', tenantId: 'tenant-1', deletedAt: null, name: '   ', email: 'secret@example.com' },
      expectedName: null,
    },
    {
      label: 'returns null when creator display name is a raw UUID',
      createdByUserId: 'creator-uuid-name',
      userRow: { id: 'creator-uuid-name', tenantId: 'tenant-1', deletedAt: null, name: '11111111-1111-4111-8111-111111111111', email: 'uuid@example.com' },
      expectedName: null,
    },
    {
      label: 'returns null for a cross-tenant creator',
      createdByUserId: 'creator-foreign',
      userRow: { id: 'creator-foreign', tenantId: 'tenant-2', deletedAt: null, name: 'Foreign Creator', email: 'foreign@example.com' },
      expectedName: null,
    },
  ])('person.createdByName: $label', async ({ createdByUserId, userRow, expectedName }) => {
    const { User } = await import('@open-mercato/core/modules/auth/data/entities')
    mockFindOneWithDecryption.mockReset()
    mockFindOneWithDecryption
      .mockResolvedValueOnce({ ...buildPerson(), createdByUserId })
      .mockResolvedValue(null)
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === User) {
        return userRow.tenantId === where.tenantId ? [userRow] : []
      }
      return []
    })

    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/people/${PERSON_ID}`),
      { params: { id: PERSON_ID } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.person.createdByUserId).toBe(createdByUserId)
    expect(body.person.createdByName).toBe(expectedName)
  })

})
