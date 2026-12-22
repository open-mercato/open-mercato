/** @jest-environment node */

import { normalizeReadScopeData } from '@open-mercato/shared/lib/auth/readScope'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockLoadCustomFieldValues = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockDecryptEntitiesWithFallbackScope = jest.fn()
const mockUserHasAllFeatures = jest.fn()

const mockEm = {
  find: jest.fn(),
  findOne: jest.fn(),
}

let mockActionLogService: unknown = null

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'actionLogService') return mockActionLogService
    if (token === 'em') return mockEm
    if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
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

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn((args: unknown) => mockLoadCustomFieldValues(args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/subscriber', () => ({
  decryptEntitiesWithFallbackScope: jest.fn((...args: unknown[]) => mockDecryptEntitiesWithFallbackScope(...args)),
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    customers: {
      customer_deal: 'customer_deal',
    },
  },
}), { virtual: true })

describe('GET /api/customers/deals/[id]?include=stages', () => {
  beforeEach(() => {
    jest.resetModules()
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockLoadCustomFieldValues.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockDecryptEntitiesWithFallbackScope.mockReset()
    mockUserHasAllFeatures.mockReset()
    mockEm.find.mockReset()
    mockEm.findOne.mockReset()
    mockContainer.resolve.mockClear()
    mockActionLogService = null

    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      email: 'viewer@example.com',
      isApiKey: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: ['org-1'],
      selectedId: 'org-1',
      tenantId: 'tenant-1',
    })
    mockUserHasAllFeatures.mockImplementation(async (_userId: string, [feature]: string[]) => feature !== 'customers.interactions.view')
    mockLoadCustomFieldValues.mockResolvedValue({
      '550e8400-e29b-41d4-a716-446655440000': {
        priority: 'high',
      },
    })
    mockDecryptEntitiesWithFallbackScope.mockResolvedValue(undefined)
  })

  it('returns closure, owner, pipeline stages, and stage transitions in the detail payload', async () => {
    const createdAt = new Date('2026-04-10T08:00:00.000Z')
    const updatedAt = new Date('2026-04-14T16:30:00.000Z')

    const dealRow = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: 'Renewal for Q2 expansion',
      status: 'qualified',
      pipelineStage: 'Discovery',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      pipelineStageId: '550e8400-e29b-41d4-a716-446655440011',
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 65,
      expectedCloseAt: new Date('2026-05-01T00:00:00.000Z'),
      ownerUserId: 'owner-1',
      source: 'Referral',
      closureOutcome: 'won',
      lossReasonId: null,
      lossNotes: null,
      createdAt,
      updatedAt,
      deletedAt: null,
    }
    const pipelineRow = {
      id: '550e8400-e29b-41d4-a716-446655440010',
      name: 'Default Pipeline',
      stageProbabilitiesEnabled: true,
    }
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }, where: Record<string, unknown>) => {
      if (entity?.name === 'User') {
        if (where?.id === 'user-1') {
          return { id: 'user-1', name: 'Viewer User', email: 'viewer@example.com' }
        }
        if (where?.id === 'owner-1') {
          return { id: 'owner-1', name: 'Owner User', email: 'owner@example.com' }
        }
        return null
      }
      if (entity?.name === 'CustomerPipeline') {
        return pipelineRow
      }
      if (entity?.name === 'CustomerDeal') {
        return dealRow
      }
      return null
    })

    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'CustomerDealPersonLink') {
        return [
          {
            person: {
              id: '550e8400-e29b-41d4-a716-446655440100',
              deletedAt: null,
              displayName: 'Ada Lovelace',
              primaryEmail: 'ada@example.com',
              primaryPhone: null,
              personProfile: { jobTitle: 'VP Partnerships' },
            },
          },
        ]
      }
      if (entity?.name === 'CustomerDealCompanyLink') {
        return [
          {
            company: {
              id: '550e8400-e29b-41d4-a716-446655440200',
              deletedAt: null,
              displayName: 'Brightside Solar',
              companyProfile: { domain: 'brightside.example' },
            },
          },
        ]
      }
      if (entity?.name === 'CustomerPipelineStage') {
        return [
          {
            id: '550e8400-e29b-41d4-a716-446655440011',
            pipelineId: '550e8400-e29b-41d4-a716-446655440010',
            label: 'Discovery',
            order: 1,
          },
          {
            id: '550e8400-e29b-41d4-a716-446655440012',
            pipelineId: '550e8400-e29b-41d4-a716-446655440010',
            label: 'Proposal',
            order: 2,
          },
        ]
      }
      if (entity?.name === 'CustomerDealStageTransition') {
        return [
          {
            id: 'transition-1',
            stageId: '550e8400-e29b-41d4-a716-446655440011',
            stageLabel: 'Discovery',
            stageOrder: 1,
            transitionedAt: new Date('2026-04-11T09:00:00.000Z'),
          },
        ]
      }
      if (entity?.name === 'CustomerDictionaryEntry') {
        return [
          {
            normalizedValue: 'discovery',
            label: 'Discovery',
            color: '#2563eb',
            icon: 'search',
          },
        ]
      }
      return []
    })
    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/deals/550e8400-e29b-41d4-a716-446655440000?include=stages'),
      { params: { id: '550e8400-e29b-41d4-a716-446655440000' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.deal).toEqual(expect.objectContaining({
      id: '550e8400-e29b-41d4-a716-446655440000',
      title: 'Expansion renewal',
      closureOutcome: 'won',
      ownerUserId: 'owner-1',
    }))
    expect(body.owner).toEqual({
      id: 'owner-1',
      name: 'Owner User',
      email: 'owner@example.com',
    })
    expect(body.customFields).toEqual({ priority: 'high' })
    expect(body.people).toEqual([
      expect.objectContaining({
        id: '550e8400-e29b-41d4-a716-446655440100',
        label: 'Ada Lovelace',
        subtitle: 'VP Partnerships',
        kind: 'person',
      }),
    ])
    expect(body.companies).toEqual([
      expect.objectContaining({
        id: '550e8400-e29b-41d4-a716-446655440200',
        label: 'Brightside Solar',
        subtitle: 'brightside.example',
        kind: 'company',
      }),
    ])
    expect(body.pipelineStages).toEqual([
      expect.objectContaining({
        id: '550e8400-e29b-41d4-a716-446655440011',
        label: 'Discovery',
        order: 1,
        color: '#2563eb',
        icon: 'search',
      }),
      expect.objectContaining({
        id: '550e8400-e29b-41d4-a716-446655440012',
        label: 'Proposal',
        order: 2,
        color: null,
        icon: null,
      }),
    ])
    expect(body.pipelineStageProbabilitiesEnabled).toBe(true)
    const transitionRead = mockFindWithDecryption.mock.calls.find(([, entity]) => entity.name === 'CustomerDealStageTransition')
    expect(transitionRead?.[2]).toEqual({
      deal: dealRow.id, tenantId: dealRow.tenantId, organizationId: dealRow.organizationId, deletedAt: null,
    })
    expect(body.stageTransitions).toEqual([
      {
        stageId: '550e8400-e29b-41d4-a716-446655440011',
        stageLabel: 'Discovery',
        stageOrder: 1,
        transitionedAt: '2026-04-11T09:00:00.000Z',
      },
    ])
  })

  it.each([
    { view: 'full', actorId: 'user-1', canViewPeople: false, canViewCompanies: true },
    { view: 'lite', actorId: 'user-1', canViewPeople: true, canViewCompanies: false },
    { view: 'full', actorId: 'api_key:key-1', canViewPeople: true, canViewCompanies: false },
  ])('checks related permissions independently for $actorId on $view deal detail', async ({
    view,
    actorId,
    canViewPeople,
    canViewCompanies,
  }) => {
    const dealId = '550e8400-e29b-41d4-a716-446655440000'
    const pipelineId = '550e8400-e29b-41d4-a716-446655440010'
    const pipelineStageId = '550e8400-e29b-41d4-a716-446655440011'
    const person = {
      id: '550e8400-e29b-41d4-a716-446655440100',
      displayName: 'Example contact',
      deletedAt: null,
      personProfile: { jobTitle: 'Example job title' },
    }
    const company = {
      id: '550e8400-e29b-41d4-a716-446655440200',
      displayName: 'Example company',
      deletedAt: null,
      companyProfile: { domain: 'company.example' },
    }
    mockGetAuthFromRequest.mockResolvedValue({
      sub: actorId,
      tenantId: 'tenant-1',
      orgId: actorId.startsWith('api_key:') ? null : 'org-home',
      isApiKey: actorId.startsWith('api_key:'),
    })
    mockUserHasAllFeatures.mockImplementation(async (_userId: string, [feature]: string[]) => (
      (feature === 'customers.people.view' && canViewPeople)
      || (feature === 'customers.companies.view' && canViewCompanies)
    ))
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: { name: string }) => {
      if (entity.name === 'CustomerDeal') {
        return {
          id: dealId,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          title: 'Example deal',
          pipelineId,
          pipelineStageId,
          pipelineStage: 'Discovery',
          createdAt: new Date('2026-04-10T08:00:00.000Z'),
          updatedAt: new Date('2026-04-14T16:30:00.000Z'),
        }
      }
      return null
    })
    mockFindWithDecryption.mockImplementation(async (
      _em: unknown,
      entity: { name: string },
      where: { id?: { $in?: string[] } },
      options?: { populate?: string[] },
    ) => {
      if (entity.name === 'CustomerDealPersonLink') {
        return [{ person: options?.populate?.length ? person : { id: person.id } }]
      }
      if (entity.name === 'CustomerDealCompanyLink') {
        return [{ company: options?.populate?.length ? company : { id: company.id } }]
      }
      if (entity.name === 'CustomerEntity') {
        return [person, company].filter((record) => where.id?.$in?.includes(record.id))
      }
      return []
    })

    const { GET } = await import('../route')
    const query = new URLSearchParams({ include: 'stages', view })
    const response = await GET(new Request(`http://localhost/api/customers/deals/${dealId}?${query}`), {
      params: { id: dealId },
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      deal: { id: dealId, pipelineId, pipelineStageId, pipelineStage: 'Discovery' },
      people: canViewPeople ? [{ id: person.id, label: person.displayName, subtitle: person.personProfile.jobTitle }] : [],
      companies: canViewCompanies ? [{ id: company.id, label: company.displayName, subtitle: company.companyProfile.domain }] : [],
      linkedPersonIds: [person.id],
      linkedCompanyIds: [company.id],
      counts: { people: 1, companies: 1 },
      pipelineName: null,
      pipelineStages: [],
      pipelineStageProbabilitiesEnabled: false,
      stageTransitions: [],
      viewer: { userId: actorId.startsWith('api_key:') ? null : actorId },
    })
    for (const feature of ['customers.people.view', 'customers.companies.view', 'customers.pipelines.view']) {
      expect(mockUserHasAllFeatures).toHaveBeenCalledWith(actorId, [feature], {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
    }
    const recordScope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    for (const [kind, linkEntity] of [
      ['person', 'CustomerDealPersonLink'], ['company', 'CustomerDealCompanyLink'],
    ]) {
      const linkRead = mockFindWithDecryption.mock.calls.find(([, entity]) => entity.name === linkEntity)
      expect(linkRead?.[2]).toEqual({ deal: dealId, [kind]: { ...recordScope, kind, deletedAt: null } })
    }
    if (view === 'lite') {
      const previewRead = mockFindWithDecryption.mock.calls.find(([, entity]) => entity.name === 'CustomerEntity')
      expect(previewRead?.[2]).toEqual({ id: { $in: [person.id] }, ...recordScope, kind: 'person', deletedAt: null })
    }
    const deniedLinkEntity = canViewPeople ? 'CustomerDealCompanyLink' : 'CustomerDealPersonLink'
    const deniedLinkReads = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity.name === deniedLinkEntity)
    expect(deniedLinkReads).toHaveLength(1)
    expect(deniedLinkReads[0][3]?.populate ?? []).toEqual([])
    const deniedRecordId = canViewPeople ? company.id : person.id
    expect(mockFindWithDecryption.mock.calls
      .filter(([, entity]) => entity.name === 'CustomerEntity')
      .flatMap(([, , where]) => where.id?.$in ?? [])).not.toContain(deniedRecordId)
    const fetchedEntities = [...mockFindWithDecryption.mock.calls, ...mockFindOneWithDecryption.mock.calls]
      .map(([, entity]) => entity.name)
    expect(fetchedEntities).not.toContain('CustomerPipeline')
    expect(fetchedEntities).not.toContain('CustomerPipelineStage')
    expect(fetchedEntities).not.toContain('CustomerDealStageTransition')
  })

  it('returns an empty transition history when the stage transition table is missing', async () => {
    const createdAt = new Date('2026-04-10T08:00:00.000Z')
    const updatedAt = new Date('2026-04-14T16:30:00.000Z')

    mockFindOneWithDecryption.mockResolvedValue({
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: null,
      status: 'qualified',
      pipelineStage: 'Discovery',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      pipelineStageId: '550e8400-e29b-41d4-a716-446655440011',
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 65,
      expectedCloseAt: null,
      ownerUserId: null,
      source: 'Referral',
      closureOutcome: null,
      lossReasonId: null,
      lossNotes: null,
      createdAt,
      updatedAt,
      deletedAt: null,
    })

    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'CustomerPipelineStage') {
        return [
          {
            id: '550e8400-e29b-41d4-a716-446655440011',
            pipelineId: '550e8400-e29b-41d4-a716-446655440010',
            label: 'Discovery',
            order: 1,
          },
        ]
      }
      if (entity?.name === 'CustomerDealStageTransition') {
        const error = new Error('relation "customer_deal_stage_transitions" does not exist') as Error & { code?: string }
        error.code = '42P01'
        throw error
      }
      return []
    })

    mockLoadCustomFieldValues.mockResolvedValue({})
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue(null)

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/deals/550e8400-e29b-41d4-a716-446655440000?include=stages'),
      { params: { id: '550e8400-e29b-41d4-a716-446655440000' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.pipelineStages).toHaveLength(1)
    // When the stage transition table is missing and no action logs are available,
    // the merge still surfaces the current stage as a single synthesized entry using
    // the deal's createdAt timestamp — this keeps the UI informative instead of blank.
    expect(body.stageTransitions).toEqual([
      {
        stageId: '550e8400-e29b-41d4-a716-446655440011',
        stageLabel: 'Discovery',
        stageOrder: 1,
        transitionedAt: '2026-04-10T08:00:00.000Z',
      },
    ])

    warnSpy.mockRestore()
  })

  it.each([
    ['Negotiation', 'Negotiation'],
    ['Marketing Qualified Lead', 'Marketing Qualified Lead'],
    ['marketing_qualified_lead', 'Marketing Qualified Lead'],
  ])('infers pipeline ids and stage progress for a legacy deal with %s', async (pipelineStage, stageLabel) => {
    const createdAt = new Date('2026-04-10T08:00:00.000Z')
    const updatedAt = new Date('2026-04-14T16:30:00.000Z')

    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }, where: Record<string, unknown>) => {
      if (entity?.name === 'CustomerDeal') {
        return {
          id: '550e8400-e29b-41d4-a716-446655440000',
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          title: 'Legacy deal',
          description: null,
          status: 'qualified',
          pipelineStage,
          pipelineId: null,
          pipelineStageId: null,
          valueAmount: '12000',
          valueCurrency: 'USD',
          probability: 65,
          expectedCloseAt: null,
          ownerUserId: null,
          source: 'Referral',
          closureOutcome: null,
          lossReasonId: null,
          lossNotes: null,
          createdAt,
          updatedAt,
          deletedAt: null,
        }
      }
      if (entity?.name === 'CustomerPipeline' && where?.id === 'pipeline-legacy') {
        return {
          id: 'pipeline-legacy',
          name: 'Enterprise Sales pipeline',
        }
      }
      return null
    })

    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }, where: Record<string, unknown>) => {
      if (entity?.name === 'CustomerPipelineStage' && !where?.pipelineId) {
        return [
          {
            id: 'stage-1',
            pipelineId: 'pipeline-legacy',
            label: 'Qualification',
            order: 1,
          },
          {
            id: 'stage-2',
            pipelineId: 'pipeline-legacy',
            label: 'Proposal',
            order: 2,
          },
          {
            id: 'stage-3',
            pipelineId: 'pipeline-legacy',
            label: stageLabel,
            order: 3,
          },
        ]
      }
      if (entity?.name === 'CustomerPipelineStage' && where?.pipelineId === 'pipeline-legacy') {
        return [
          {
            id: 'stage-1',
            pipelineId: 'pipeline-legacy',
            label: 'Qualification',
            order: 1,
          },
          {
            id: 'stage-2',
            pipelineId: 'pipeline-legacy',
            label: 'Proposal',
            order: 2,
          },
          {
            id: 'stage-3',
            pipelineId: 'pipeline-legacy',
            label: stageLabel,
            order: 3,
          },
        ]
      }
      if (entity?.name === 'CustomerDealStageTransition') {
        return []
      }
      return []
    })

    mockLoadCustomFieldValues.mockResolvedValue({})
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue(null)

    const { GET } = await import('../route')
    const response = await GET(
      new Request('http://localhost/api/customers/deals/550e8400-e29b-41d4-a716-446655440000?include=stages'),
      { params: { id: '550e8400-e29b-41d4-a716-446655440000' } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.deal.pipelineId).toBe('pipeline-legacy')
    expect(body.deal.pipelineStageId).toBe('stage-3')
    expect(body.pipelineName).toBe('Enterprise Sales pipeline')
    expect(body.pipelineStageProbabilitiesEnabled).toBe(false)
    expect(body.pipelineStages).toHaveLength(3)
  })

  it.each([
    {
      label: 'resolves a distinct active creator via deletedAt: null query',
      ownerUserId: 'owner-1',
      createdByUserId: 'creator-1',
      users: {
        'owner-1': { id: 'owner-1', name: 'Owner User', email: 'owner@example.com', deletedAt: null },
        'creator-1': { id: 'creator-1', name: '  Creator User  ', email: 'creator@example.com', deletedAt: null },
      },
      expectedCreatedByName: 'Creator User',
      expectedCreatorLookupCount: 1,
    },
    {
      label: 'reuses owner lookup when createdByUserId matches ownerUserId',
      ownerUserId: 'owner-1',
      createdByUserId: 'owner-1',
      users: {
        'owner-1': { id: 'owner-1', name: 'Owner Creator', email: 'owner@example.com', deletedAt: null },
      },
      expectedCreatedByName: 'Owner Creator',
      expectedCreatorLookupCount: 0,
    },
    {
      label: 'does not fall back to email when owner === creator has empty name',
      ownerUserId: 'owner-1',
      createdByUserId: 'owner-1',
      users: {
        'owner-1': { id: 'owner-1', name: null, email: 'owner-only@example.com', deletedAt: null },
      },
      expectedCreatedByName: null,
      expectedCreatorLookupCount: 0,
    },
    {
      label: 'returns null when owner === creator is soft-deleted',
      ownerUserId: 'owner-1',
      createdByUserId: 'owner-1',
      users: {
        'owner-1': { id: 'owner-1', name: 'Deleted Owner', email: 'deleted@example.com', deletedAt: new Date('2026-04-11T00:00:00.000Z') },
      },
      expectedCreatedByName: null,
      expectedCreatorLookupCount: 0,
    },
    {
      label: 'returns null when distinct creator is soft-deleted',
      ownerUserId: 'owner-1',
      createdByUserId: 'creator-deleted',
      users: {
        'owner-1': { id: 'owner-1', name: 'Owner User', email: 'owner@example.com', deletedAt: null },
        'creator-deleted': { id: 'creator-deleted', name: 'Deleted Creator', email: 'deleted@example.com', deletedAt: new Date('2026-04-11T00:00:00.000Z') },
      },
      expectedCreatedByName: null,
      expectedCreatorLookupCount: 1,
    },
  ])('deal.createdByName: $label', async ({
    ownerUserId,
    createdByUserId,
    users,
    expectedCreatedByName,
    expectedCreatorLookupCount,
  }) => {
    const dealId = '550e8400-e29b-41d4-a716-446655440000'
    const createdAt = new Date('2026-04-10T08:00:00.000Z')
    const creatorLookups: Array<Record<string, unknown>> = []

    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }, where: Record<string, unknown>) => {
      if (entity?.name === 'CustomerDeal') {
        return {
          id: dealId,
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          title: 'Creator Test Deal',
          ownerUserId,
          createdByUserId,
          createdAt,
          updatedAt: createdAt,
          deletedAt: null,
        }
      }
      if (entity?.name === 'User') {
        if ('deletedAt' in where) {
          creatorLookups.push(where)
        }
        const match = users[String(where.id) as keyof typeof users]
        if (!match) return null
        if (where.deletedAt === null && match.deletedAt != null) return null
        return match
      }
      return null
    })
    mockFindWithDecryption.mockResolvedValue([])
    mockLoadCustomFieldValues.mockResolvedValue({})

    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/deals/${dealId}`),
      { params: { id: dealId } },
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.deal.createdByUserId).toBe(createdByUserId)
    expect(body.deal.createdByName).toBe(expectedCreatedByName)
    expect(creatorLookups).toHaveLength(expectedCreatorLookupCount)
    if (expectedCreatorLookupCount === 1) {
      expect(creatorLookups[0]).toEqual({ id: createdByUserId, tenantId: 'tenant-1', deletedAt: null })
    }
  })
})

describe('GET /api/customers/deals/[id]?include=stages action-log fallback read scope', () => {
  const DEAL_ID = '550e8400-e29b-41d4-a716-446655440000'
  const DISCOVERY_ID = '550e8400-e29b-41d4-a716-446655440011'
  const PROPOSAL_ID = '550e8400-e29b-41d4-a716-446655440012'
  const stageLog = {
    id: 'log-1',
    executionState: 'done',
    snapshotBefore: { pipelineStageId: DISCOVERY_ID },
    snapshotAfter: { pipelineStageId: PROPOSAL_ID, pipelineStage: 'Proposal' },
    createdAt: new Date('2026-04-12T10:00:00.000Z'),
  }
  const logPage = { items: [stageLog], total: 1, page: 1, pageSize: 200, totalPages: 1 }

  beforeEach(() => {
    jest.resetModules()
    mockActionLogService = null
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: false })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ filterIds: ['org-1'], selectedId: 'org-1', tenantId: 'tenant-1' })
    mockUserHasAllFeatures.mockImplementation(async (_userId: string, [feature]: string[]) => feature !== 'customers.interactions.view')
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockDecryptEntitiesWithFallbackScope.mockResolvedValue(undefined)
    mockEm.find.mockResolvedValue([])
    mockEm.findOne.mockResolvedValue(null)
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name !== 'CustomerDeal') return null
      return {
        id: DEAL_ID,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        title: 'Expansion renewal',
        status: 'qualified',
        pipelineStage: 'Proposal',
        pipelineId: '550e8400-e29b-41d4-a716-446655440010',
        pipelineStageId: PROPOSAL_ID,
        createdAt: new Date('2026-04-10T08:00:00.000Z'),
        updatedAt: new Date('2026-04-14T16:30:00.000Z'),
        deletedAt: null,
      }
    })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'CustomerPipelineStage') {
        return [
          { id: DISCOVERY_ID, pipelineId: '550e8400-e29b-41d4-a716-446655440010', label: 'Discovery', order: 1 },
          { id: PROPOSAL_ID, pipelineId: '550e8400-e29b-41d4-a716-446655440010', label: 'Proposal', order: 2 },
        ]
      }
      return []
    })
  })

  async function readStageTransitions() {
    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/deals/${DEAL_ID}?include=stages`),
      { params: { id: DEAL_ID } },
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    return body.stageTransitions as Array<{ stageId: string; transitionedAt: string }>
  }

  const recoveredProposal = expect.arrayContaining([
    expect.objectContaining({ stageId: PROPOSAL_ID, transitionedAt: '2026-04-12T10:00:00.000Z' }),
  ])

  it('reads the deal history through listScoped with the deal record scope', async () => {
    const { ActionLogService } = await import('@open-mercato/core/modules/audit_logs/services/actionLogService')
    const service = Object.create(ActionLogService.prototype) as InstanceType<typeof ActionLogService>
    const listScoped = jest.spyOn(service, 'listScoped').mockResolvedValue(logPage as never)
    mockActionLogService = service

    await expect(readStageTransitions()).resolves.toEqual(recoveredProposal)

    expect(normalizeReadScopeData(listScoped.mock.calls[0][0])).toEqual({
      kind: 'tenant',
      tenantId: 'tenant-1',
      organizations: { kind: 'some', ids: ['org-1'] },
    })
    expect(listScoped.mock.calls[0][1]).toEqual(expect.objectContaining({ resourceKind: 'customers.deal', resourceId: DEAL_ID }))
  })

  it('reads through the deprecated list of a replacement service that only implements list', async () => {
    const list = jest.fn(async () => logPage)
    mockActionLogService = { list }

    await expect(readStageTransitions()).resolves.toEqual(recoveredProposal)

    expect(list).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'customers.deal',
      resourceId: DEAL_ID,
      limit: 200,
    }))
  })

  it('keeps the list override of a subclass that inherits listScoped', async () => {
    const { ActionLogService } = await import('@open-mercato/core/modules/audit_logs/services/actionLogService')
    const list = jest.fn(async () => logPage)
    class ListOverridingService extends ActionLogService {
      override async list(query: Parameters<InstanceType<typeof ActionLogService>['list']>[0]) {
        return list(query) as never
      }
    }
    const service = new ListOverridingService({} as never)
    const listScoped = jest.spyOn(ActionLogService.prototype, 'listScoped')
    mockActionLogService = service

    await expect(readStageTransitions()).resolves.toEqual(recoveredProposal)

    expect(list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }))
    expect(listScoped).not.toHaveBeenCalled()
    listScoped.mockRestore()
  })
})

describe('GET /api/customers/deals/[id] structural tenant scope (#2825)', () => {
  const dealId = '550e8400-e29b-41d4-a716-446655440000'

  beforeEach(() => {
    jest.resetModules()
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockFindWithDecryption.mockReset()
    mockLoadCustomFieldValues.mockReset()
    mockUserHasAllFeatures.mockReset()
    mockEm.find.mockReset()
    mockEm.findOne.mockReset()
  })

  it('denies non-super-admin principals with null tenantId before querying or decrypting', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'api-key-1',
      tenantId: null,
      orgId: null,
      isApiKey: true,
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: null,
      selectedId: null,
      tenantId: null,
    })

    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/deals/${dealId}`),
      { params: { id: dealId } },
    )

    expect(response.status).toBe(404)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockEm.findOne).not.toHaveBeenCalled()
  })

  it('injects caller tenantId directly into the WHERE clause for tenant-bound reads', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isApiKey: false,
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: ['org-1'],
      selectedId: 'org-1',
      tenantId: 'tenant-1',
    })
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/deals/${dealId}`),
      { params: { id: dealId } },
    )

    expect(response.status).toBe(404)
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({
      id: dealId,
      deletedAt: null,
      tenantId: 'tenant-1',
    })
  })

  it('allows explicit super-admin with null tenantId to query without a tenantId filter', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'super-1',
      tenantId: null,
      orgId: null,
      isApiKey: false,
      isSuperAdmin: true,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: null,
      selectedId: null,
      tenantId: null,
    })
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const { GET } = await import('../route')
    const response = await GET(
      new Request(`http://localhost/api/customers/deals/${dealId}`),
      { params: { id: dealId } },
    )

    expect(response.status).toBe(404)
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({
      id: dealId,
      deletedAt: null,
    })
    expect(mockFindOneWithDecryption.mock.calls[0][2]).not.toHaveProperty('tenantId')
  })
})
