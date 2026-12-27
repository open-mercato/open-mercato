/** @jest-environment node */

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveCustomerInteractionFeatureFlags = jest.fn()
const mockLoadCustomFieldValues = jest.fn()
const mockResolveCompanyCustomFieldRouting = jest.fn()
const mockMergeCompanyCustomFieldValues = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

const mockEm = {
  findOne: jest.fn(),
  find: jest.fn(),
  count: jest.fn(),
  createQueryBuilder: jest.fn(() => ({
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
  })),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return { userHasAllFeatures: async () => false, getGrantedFeatures: async () => ['customers.*'] }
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

jest.mock('../../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn((...args: unknown[]) => mockResolveCustomerInteractionFeatureFlags(...args)),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn((args: unknown) => mockLoadCustomFieldValues(args)),
}))

jest.mock('../../../../lib/customFieldRouting', () => ({
  resolveCompanyCustomFieldRouting: jest.fn((...args: unknown[]) => mockResolveCompanyCustomFieldRouting(...args)),
  mergeCompanyCustomFieldValues: jest.fn((...args: unknown[]) => mockMergeCompanyCustomFieldValues(...args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('../../../../lib/interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(async () => []),
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    customers: {
      customer_entity: 'customer_entity',
      customer_company_profile: 'customer_company_profile',
    },
  },
}), { virtual: true })

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback: string) =>
      key === 'customers.errors.invalid_company_id'
        ? 'Nieprawidłowy identyfikator firmy'
        : fallback,
  })),
}))

describe('GET /api/customers/companies/[id] — company payload fields', () => {
  beforeEach(() => {
    jest.resetModules()
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockResolveCustomerInteractionFeatureFlags.mockReset()
    mockLoadCustomFieldValues.mockReset()
    mockResolveCompanyCustomFieldRouting.mockReset()
    mockMergeCompanyCustomFieldValues.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockEm.findOne.mockReset()
    mockEm.find.mockReset()
    mockEm.count.mockReset()
    mockEm.count.mockResolvedValue(0)
    mockContainer.resolve.mockClear()

    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isApiKey: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: ['org-1'],
      selectedId: 'org-1',
      tenantId: 'tenant-1',
    })
    mockResolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified: false })
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockResolveCompanyCustomFieldRouting.mockResolvedValue({})
    mockMergeCompanyCustomFieldValues.mockReturnValue({})
    mockEm.find.mockResolvedValue([])
  })

  it('serializes temperature, renewal quarter and relationship health on the company without the lookup hash', async () => {
    const createdAt = new Date('2026-04-10T08:00:00.000Z')

    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: '2408107d-0000-4000-8000-000000000001',
        kind: 'company',
        deletedAt: null,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        companyProfile: null,
        displayName: 'Acme Corp',
        description: null,
        ownerUserId: null,
        primaryEmail: null,
        primaryPhone: null,
        status: null,
        lifecycleStage: null,
        source: null,
        nextInteractionAt: null,
        nextInteractionName: null,
        nextInteractionRefId: null,
        nextInteractionIcon: null,
        nextInteractionColor: null,
        isActive: true,
        temperature: 'hot',
        renewalQuarter: 'Q3',
        relationshipHealth: 'at_risk',
        relationshipHealthHash: 'hidden',
        createdAt,
        updatedAt: createdAt,
      })
      .mockResolvedValueOnce(null)

    mockFindWithDecryption.mockResolvedValue([])

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/companies/2408107d-0000-4000-8000-000000000001'),
      { params: { id: '2408107d-0000-4000-8000-000000000001' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.company.temperature).toBe('hot')
    expect(body.company.renewalQuarter).toBe('Q3')
    expect(body.company.relationshipHealth).toBe('at_risk')
    expect(body.company).not.toHaveProperty('relationshipHealthHash')
  })

  it('serializes null temperature and renewalQuarter when unset', async () => {
    const createdAt = new Date('2026-04-10T08:00:00.000Z')

    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: '2408107d-0000-4000-8000-000000000002',
        kind: 'company',
        deletedAt: null,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        companyProfile: null,
        displayName: 'Beta Inc',
        description: null,
        ownerUserId: null,
        primaryEmail: null,
        primaryPhone: null,
        status: null,
        lifecycleStage: null,
        source: null,
        nextInteractionAt: null,
        nextInteractionName: null,
        nextInteractionRefId: null,
        nextInteractionIcon: null,
        nextInteractionColor: null,
        isActive: true,
        temperature: null,
        renewalQuarter: null,
        createdAt,
        updatedAt: createdAt,
      })
      .mockResolvedValueOnce(null)

    mockFindWithDecryption.mockResolvedValue([])

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/companies/2408107d-0000-4000-8000-000000000002'),
      { params: { id: '2408107d-0000-4000-8000-000000000002' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.company.temperature).toBeNull()
    expect(body.company.renewalQuarter).toBeNull()
    expect(body.company.relationshipHealth).toBeNull()
    expect(body.company.createdByName).toBeNull()
  })

  it.each([
    {
      label: 'resolves an active same-tenant creator display name',
      createdByUserId: 'creator-active',
      userRow: { id: 'creator-active', tenantId: 'tenant-1', deletedAt: null, name: 'Grace Hopper', email: 'grace@example.com' },
      expectedName: 'Grace Hopper',
    },
    {
      label: 'returns null for a soft-deleted creator',
      createdByUserId: 'creator-deleted',
      userRow: { id: 'creator-deleted', tenantId: 'tenant-1', deletedAt: new Date('2026-04-11T00:00:00.000Z'), name: 'Deleted User', email: 'deleted@example.com' },
      expectedName: null,
    },
    {
      label: 'returns null without email fallback when creator name is empty',
      createdByUserId: 'creator-email-only',
      userRow: { id: 'creator-email-only', tenantId: 'tenant-1', deletedAt: null, name: null, email: 'emailonly@example.com' },
      expectedName: null,
    },
    {
      label: 'returns null for a cross-tenant creator',
      createdByUserId: 'creator-foreign',
      userRow: { id: 'creator-foreign', tenantId: 'tenant-2', deletedAt: null, name: 'Other Tenant', email: 'other@example.com' },
      expectedName: null,
    },
  ])('company.createdByName: $label', async ({ createdByUserId, userRow, expectedName }) => {
    const createdAt = new Date('2026-04-10T08:00:00.000Z')
    const { User } = await import('@open-mercato/core/modules/auth/data/entities')

    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: '2408107d-0000-4000-8000-000000000003',
        kind: 'company',
        deletedAt: null,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        companyProfile: null,
        displayName: 'Gamma Corp',
        description: null,
        ownerUserId: null,
        createdByUserId,
        primaryEmail: null,
        primaryPhone: null,
        status: null,
        lifecycleStage: null,
        source: null,
        nextInteractionAt: null,
        nextInteractionName: null,
        nextInteractionRefId: null,
        nextInteractionIcon: null,
        nextInteractionColor: null,
        isActive: true,
        createdAt,
        updatedAt: createdAt,
      })
      .mockResolvedValueOnce(null)

    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === User) {
        return userRow.tenantId === where.tenantId ? [userRow] : []
      }
      return []
    })

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/companies/2408107d-0000-4000-8000-000000000003'),
      { params: { id: '2408107d-0000-4000-8000-000000000003' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.company.createdByUserId).toBe(createdByUserId)
    expect(body.company.createdByName).toBe(expectedName)
  })
})

describe('GET /api/customers/companies/[id]?include=people', () => {
  beforeEach(() => {
    jest.resetModules()
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockResolveCustomerInteractionFeatureFlags.mockReset()
    mockLoadCustomFieldValues.mockReset()
    mockResolveCompanyCustomFieldRouting.mockReset()
    mockMergeCompanyCustomFieldValues.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockEm.findOne.mockReset()
    mockEm.find.mockReset()
    mockEm.count.mockReset()
    mockEm.count.mockResolvedValue(0)
    mockContainer.resolve.mockClear()

    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isApiKey: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: ['org-1'],
      selectedId: 'org-1',
      tenantId: 'tenant-1',
    })
    mockResolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified: false })
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockResolveCompanyCustomFieldRouting.mockResolvedValue({})
    mockMergeCompanyCustomFieldValues.mockReturnValue({})
    mockEm.find.mockResolvedValue([])
  })

  it.each(['selected', 'authorized outside home'])('returns decrypted linked people in the company detail payload (%s)', async (mode) => {
    if (mode === 'authorized outside home') {
      mockGetAuthFromRequest.mockResolvedValue({
        sub: 'user-1', tenantId: 'tenant-1', orgId: 'other-home', isApiKey: false,
      })
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        filterIds: ['org-1'], allowedIds: ['org-1'], selectedId: null, tenantId: 'tenant-1',
      })
    }
    const createdAt = new Date('2026-04-10T08:00:00.000Z')
    const linkedAt = new Date('2026-04-13T09:15:00.000Z')

    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: '2408107d-0000-4000-8000-000000000000',
        kind: 'company',
        deletedAt: null,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        companyProfile: null,
        displayName: 'Brightside Solar',
        description: null,
        ownerUserId: null,
        primaryEmail: null,
        primaryPhone: null,
        status: null,
        lifecycleStage: null,
        source: null,
        nextInteractionAt: null,
        nextInteractionName: null,
        nextInteractionRefId: null,
        nextInteractionIcon: null,
        nextInteractionColor: null,
        isActive: true,
        createdAt,
        updatedAt: createdAt,
      })
      .mockResolvedValueOnce(null)

    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'CustomerTagAssignment') {
        return []
      }
      if (entity?.name === 'CustomerPersonCompanyLink') {
        return [
          {
            id: 'link-1',
            createdAt: linkedAt,
            person: {
              id: 'person-1',
              kind: 'person',
              deletedAt: null,
              displayName: 'Ada Lovelace',
              primaryEmail: 'ada@example.com',
              primaryPhone: '+1 555-0100',
              status: 'active',
              lifecycleStage: 'customer',
              source: 'Customer referral',
              temperature: 'warm',
              createdAt,
              organizationId: 'org-1',
              personProfile: {
                id: 'profile-1',
                jobTitle: 'VP Partnerships',
                department: 'Partnerships',
              },
            },
          },
        ]
      }
      if (entity?.name === 'CustomerPersonProfile') {
        return []
      }
      return []
    })

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/companies/2408107d-0000-4000-8000-000000000000?include=people'),
      { params: { id: '2408107d-0000-4000-8000-000000000000' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.people).toEqual([
      expect.objectContaining({
        id: 'person-1',
        displayName: 'Ada Lovelace',
        primaryEmail: 'ada@example.com',
        primaryPhone: '+1 555-0100',
        status: 'active',
        lifecycleStage: 'customer',
        jobTitle: 'VP Partnerships',
        department: 'Partnerships',
        source: 'Customer referral',
        temperature: 'warm',
        linkedAt: '2026-04-13T09:15:00.000Z',
      }),
    ])
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.any(Function),
      expect.objectContaining({
        company: '2408107d-0000-4000-8000-000000000000',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      }),
      expect.objectContaining({
        populate: ['person', 'person.personProfile'],
      }),
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
    )
  })
})

// #5114: without `include=people` the payload still reports `counts.people`, and that
// number has to describe the same set the People tab lists — link rows plus profile-only
// assignments — instead of the link rows alone.
describe('GET /api/customers/companies/[id] — people count without include=people', () => {
  beforeEach(() => {
    jest.resetModules()
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockResolveCustomerInteractionFeatureFlags.mockReset()
    mockLoadCustomFieldValues.mockReset()
    mockResolveCompanyCustomFieldRouting.mockReset()
    mockMergeCompanyCustomFieldValues.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockEm.findOne.mockReset()
    mockEm.find.mockReset()
    mockEm.count.mockReset()
    mockEm.count.mockResolvedValue(0)
    mockContainer.resolve.mockClear()

    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isApiKey: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: ['org-1'],
      selectedId: 'org-1',
      tenantId: 'tenant-1',
    })
    mockResolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified: false })
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockResolveCompanyCustomFieldRouting.mockResolvedValue({})
    mockMergeCompanyCustomFieldValues.mockReturnValue({})
    mockFindWithDecryption.mockResolvedValue([])
  })

  it('counts the union of link rows and profile-only assignments', async () => {
    const createdAt = new Date('2026-04-10T08:00:00.000Z')

    mockFindOneWithDecryption
      .mockResolvedValueOnce({
        id: '2408107d-0000-4000-8000-000000000002',
        kind: 'company',
        deletedAt: null,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        companyProfile: null,
        displayName: 'Brightside Solar',
        description: null,
        ownerUserId: null,
        primaryEmail: null,
        primaryPhone: null,
        status: null,
        lifecycleStage: null,
        source: null,
        nextInteractionAt: null,
        nextInteractionName: null,
        nextInteractionRefId: null,
        nextInteractionIcon: null,
        nextInteractionColor: null,
        isActive: true,
        createdAt,
        updatedAt: createdAt,
      })
      .mockResolvedValueOnce(null)

    // The count path reads through the EM directly: it projects the foreign keys only,
    // so no person row is hydrated or decrypted just to produce a number.
    mockEm.find.mockImplementation(async (entity: { name?: string }) => {
      if (entity?.name === 'CustomerPersonCompanyLink') {
        return [{ person: { id: 'person-linked' }, deletedAt: null }, { person: { id: 'person-both' }, deletedAt: null }]
      }
      if (entity?.name === 'CustomerPersonProfile') {
        return [{ entity: { id: 'person-both' } }, { entity: { id: 'person-profile-only' } }]
      }
      return []
    })

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/companies/2408107d-0000-4000-8000-000000000002'),
      { params: { id: '2408107d-0000-4000-8000-000000000002' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.counts.people).toBe(3)
    // The people list itself stays empty without `include=people` — only the count is served.
    expect(body.people).toEqual([])
  })

  it('returns a localized 400 error for a malformed company id (#6176)', async () => {
    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/companies/not-a-uuid'),
      { params: { id: 'not-a-uuid' } },
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Nieprawidłowy identyfikator firmy' })
  })
})
