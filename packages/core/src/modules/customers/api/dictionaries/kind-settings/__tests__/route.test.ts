const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const em = {
  fork: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  flush: jest.fn(),
}

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const commandBusExecuteMock = jest.fn()
const userHasAllFeaturesMock = jest.fn(async () => true)

const commandBus = { execute: commandBusExecuteMock }
const containerResolve = (token: string) => {
  if (token === 'crudMutationGuardService') return mutationGuard
  if (token === 'commandBus') return commandBus
  if (token === 'rbacService') return { userHasAllFeatures: userHasAllFeaturesMock }
  return {}
}

jest.mock('../../context', () => {
  const actual = jest.requireActual('../../context')
  return {
    ...actual,
    resolveDictionaryRouteContext: jest.fn(async () => ({
      auth: { tenantId, sub: userId },
      container: { resolve: containerResolve },
      ctx: {
        container: { resolve: containerResolve },
        auth: { tenantId, sub: userId },
        organizationId,
        tenantId,
      },
      translate: (_key: string, fallback?: string) => fallback ?? 'error',
      em,
      organizationId,
      tenantId,
      readableOrganizationIds: [organizationId],
      cache: undefined,
    })),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import { GET, PATCH, metadata } from '../route'
import { CUSTOMER_DICTIONARY_READ_FEATURES, resolveDictionaryRouteContext } from '../../context'

describe('customer dictionary kind settings route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    userHasAllFeaturesMock.mockResolvedValue(true)
    em.fork.mockReturnValue(em)
    em.findOne.mockResolvedValue(null)
    em.create.mockImplementation((_entity: unknown, payload: Record<string, unknown>) => ({
      id: '44444444-4444-4444-8444-444444444444',
      ...payload,
    }))
    em.flush.mockResolvedValue(undefined)
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    commandBusExecuteMock.mockResolvedValue({
      result: {
        settingId: '44444444-4444-4444-8444-444444444444',
        created: true,
        kind: 'status',
        selectionMode: 'single',
        visibleInTags: false,
        sortOrder: 0,
      },
      logEntry: null,
    })
  })

  it('returns an empty list when the kind settings table is not installed yet', async () => {
    em.find.mockRejectedValueOnce({
      code: '42P01',
      message: 'relation "customer_dictionary_kind_settings" does not exist',
    })

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/kind-settings'),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [] })
  })

  it('passes organization overrides through to the kind settings context resolver', async () => {
    em.find.mockResolvedValueOnce([])

    await GET(
      new Request(`http://localhost/api/customers/dictionaries/kind-settings?organizationId=${organizationId}`),
    )

    expect(resolveDictionaryRouteContext).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ selectedId: organizationId }),
    )
  })

  it('requires settings manage access and runs the mutation guard for PATCH', async () => {
    const response = await PATCH(
      new Request('http://localhost/api/customers/dictionaries/kind-settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'status', visibleInTags: false }),
      }),
    )

    expect(metadata.PATCH.requireFeatures).toEqual(['customers.settings.manage'])
    expect(response.status).toBe(200)
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.settings',
        resourceId: organizationId,
        operation: 'custom',
      }),
    )
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.settings',
        resourceId: organizationId,
        operation: 'custom',
      }),
    )
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'customers.dictionaryKindSettings.upsert',
      expect.objectContaining({
        input: expect.objectContaining({
          tenantId,
          organizationId,
          kind: 'status',
          visibleInTags: false,
        }),
      }),
    )
  })

  it('rejects a kind longer than 100 characters with 400', async () => {
    const response = await PATCH(
      new Request('http://localhost/api/customers/dictionaries/kind-settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'k'.repeat(101) }),
      }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Validation failed')
    expect(Array.isArray(body.details)).toBe(true)
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('rejects a malformed organizationId query with 400', async () => {
    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/kind-settings?organizationId=not-a-uuid'),
    )

    expect(response.status).toBe(400)
  })

  it('still reports unexpected PATCH failures as 500', async () => {
    commandBusExecuteMock.mockRejectedValueOnce(new Error('boom'))

    const response = await PATCH(
      new Request('http://localhost/api/customers/dictionaries/kind-settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'status' }),
      }),
    )

    expect(response.status).toBe(500)
  })

  it('requires only authentication in GET metadata while keeping settings.manage on PATCH', () => {
    expect(metadata.GET).toEqual({ requireAuth: true })
    expect(metadata.PATCH).toEqual({ requireAuth: true, requireFeatures: ['customers.settings.manage'] })
  })

  it.each([
    'customers.deals.view',
    'customers.companies.view',
    'customers.people.view',
    'customers.settings.manage',
  ])('allows %s to read kind settings', async (grantedFeature) => {
    userHasAllFeaturesMock.mockImplementation(async (_actor: string, required: string[]) => required[0] === grantedFeature)
    em.find.mockResolvedValueOnce([])

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/kind-settings'),
    )

    expect(response.status).toBe(200)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, [grantedFeature], { tenantId, organizationId })
  })

  it('denies callers without any dictionary read feature before querying the database', async () => {
    userHasAllFeaturesMock.mockResolvedValue(false)

    const response = await GET(
      new Request('http://localhost/api/customers/dictionaries/kind-settings'),
    )

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'Forbidden',
      requiredFeatures: [...CUSTOMER_DICTIONARY_READ_FEATURES],
    })
    expect(em.find).not.toHaveBeenCalled()
  })

  describe('GET organization scope for callers without an organization (#13950)', () => {
    const otherOrganizationId = '55555555-5555-4555-8555-555555555555'

    function mockOrgLessContext(organizationScope: Record<string, unknown>) {
      const auth = { tenantId, sub: 'api_key:key-1', orgId: null, isApiKey: true }
      ;(resolveDictionaryRouteContext as jest.Mock).mockResolvedValueOnce({
        auth,
        container: { resolve: containerResolve },
        ctx: { container: { resolve: containerResolve }, auth, organizationScope, selectedOrganizationId: null },
        translate: (_key: string, fallback?: string) => fallback ?? 'error',
        em,
        organizationId: null,
        tenantId,
        readableOrganizationIds: [],
        cache: undefined,
      })
    }

    it('limits an org-less API key to the organizations its role allows', async () => {
      mockOrgLessContext({ selectedId: null, filterIds: [otherOrganizationId], allowedIds: [otherOrganizationId], tenantId })
      em.find.mockResolvedValueOnce([])

      const response = await GET(new Request('http://localhost/api/customers/dictionaries/kind-settings'))

      expect(response.status).toBe(200)
      expect(em.find).toHaveBeenCalledWith(
        expect.anything(),
        { tenantId, organizationId: { $in: [otherOrganizationId] } },
        expect.anything(),
      )
    })

    it('keeps tenant-wide settings for an org-less API key whose role covers all organizations', async () => {
      mockOrgLessContext({ selectedId: null, filterIds: null, allowedIds: null, tenantId })
      em.find.mockResolvedValueOnce([])

      await GET(new Request('http://localhost/api/customers/dictionaries/kind-settings'))

      expect(em.find).toHaveBeenCalledWith(expect.anything(), { tenantId }, expect.anything())
    })

    it('keeps a caller with an organization on that organization', async () => {
      em.find.mockResolvedValueOnce([])

      await GET(new Request('http://localhost/api/customers/dictionaries/kind-settings'))

      expect(em.find).toHaveBeenCalledWith(expect.anything(), { tenantId, organizationId }, expect.anything())
    })
  })
})
