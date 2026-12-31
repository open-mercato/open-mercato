const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const otherOrganizationId = '22222222-2222-4222-8222-222222222223'
const userId = '33333333-3333-4333-8333-333333333333'

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const getValueMock = jest.fn()
const setValueMock = jest.fn()
const resolveOrganizationScopeMock = jest.fn()

let configsEnabled = true

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return mutationGuard
    if (name === 'moduleConfigService' && configsEnabled) {
      return {
        getValue: (...args: unknown[]) => getValueMock(...args),
        setValue: (...args: unknown[]) => setValueMock(...args),
      }
    }
    if (name === 'rbacService') {
      return { resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }) }
    }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

let authValue: Record<string, unknown> | null = { tenantId, sub: userId, orgId: organizationId }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authValue),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { GET, PUT } from '../route'

const makePutRequest = (unitPriceDisplayEnabled: boolean) =>
  new Request('http://localhost/api/catalog/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ unitPriceDisplayEnabled }),
  })

describe('catalog settings route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    authValue = { tenantId, sub: userId, orgId: organizationId }
    configsEnabled = true
    resolveOrganizationScopeMock.mockResolvedValue({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
      tenantId,
    })
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    getValueMock.mockResolvedValue(undefined)
    setValueMock.mockResolvedValue(undefined)
  })

  it('defaults unitPriceDisplayEnabled to true when no config row exists', async () => {
    const response = await GET(new Request('http://localhost/api/catalog/settings'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ unitPriceDisplayEnabled: true })
    expect(getValueMock).toHaveBeenCalledWith(
      'catalog',
      'unit_price_display_enabled',
      expect.objectContaining({ defaultValue: true, scope: { tenantId } }),
    )
  })

  it('returns the stored tenant value when set to false', async () => {
    getValueMock.mockResolvedValue(false)
    const response = await GET(new Request('http://localhost/api/catalog/settings'))
    await expect(response.json()).resolves.toEqual({ unitPriceDisplayEnabled: false })
  })

  it('rejects unauthenticated requests', async () => {
    authValue = null
    const response = await GET(new Request('http://localhost/api/catalog/settings'))
    expect(response.status).toBe(401)
  })

  it('persists the tenant-scoped value and runs the mutation guard', async () => {
    const response = await PUT(makePutRequest(false))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ unitPriceDisplayEnabled: false })
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'catalog.settings',
        resourceId: 'unit_price_display_enabled',
        operation: 'custom',
        requestMethod: 'PUT',
      }),
    )
    expect(setValueMock).toHaveBeenCalledWith('catalog', 'unit_price_display_enabled', false, { tenantId })
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKind: 'catalog.settings', metadata: { token: 'guard' } }),
    )
  })

  it('aborts the write before persisting when the guard blocks it', async () => {
    mutationGuard.validateMutation.mockResolvedValue({ ok: false, status: 409, body: { error: 'Conflict' } })

    const response = await PUT(makePutRequest(true))

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'Conflict' })
    expect(setValueMock).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  describe('without the configs module', () => {
    beforeEach(() => {
      configsEnabled = false
    })

    it('GET returns the default instead of failing', async () => {
      const response = await GET(new Request('http://localhost/api/catalog/settings'))
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual({ unitPriceDisplayEnabled: true })
    })

    it('PUT returns 503 with a translated message before running the mutation guard', async () => {
      const response = await PUT(makePutRequest(false))
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toEqual({
        error: 'Catalog settings cannot be saved because the configs module is not enabled.',
      })
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
    })
  })

  describe('authorized organization scope enforcement', () => {
    it('returns 422 and expires om_selected_org on GET when selectionRejected is true', async () => {
      resolveOrganizationScopeMock.mockResolvedValueOnce({
        selectedId: null,
        filterIds: [organizationId],
        allowedIds: [organizationId],
        tenantId,
        selectionRejected: true,
      })

      const response = await GET(new Request('http://localhost/api/catalog/settings'))
      expect(response.status).toBe(422)
      await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(response.headers.get('set-cookie')).toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
      expect(getValueMock).not.toHaveBeenCalled()
    })

    it('returns 422 without expiring om_selected_org on PUT when selectionRejected is true', async () => {
      resolveOrganizationScopeMock.mockResolvedValueOnce({
        selectedId: null,
        filterIds: [organizationId],
        allowedIds: [organizationId],
        tenantId,
        selectionRejected: true,
      })

      const response = await PUT(makePutRequest(false))
      expect(response.status).toBe(422)
      await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(response.headers.get('set-cookie')).toBeNull()
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
    })

    it('returns 403 on GET and PUT when organization scope is explicitly empty', async () => {
      resolveOrganizationScopeMock.mockResolvedValueOnce({
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId,
      })
      expect((await GET(new Request('http://localhost/api/catalog/settings'))).status).toBe(403)
      expect(getValueMock).not.toHaveBeenCalled()

      resolveOrganizationScopeMock.mockResolvedValueOnce({
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId,
        selectionRejected: true,
      })
      expect((await PUT(makePutRequest(false))).status).toBe(403)
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(setValueMock).not.toHaveBeenCalled()
    })

    it('passes scope-derived organizationId (never raw auth.orgId) to mutation guard on PUT', async () => {
      resolveOrganizationScopeMock.mockResolvedValueOnce({
        selectedId: otherOrganizationId,
        filterIds: [otherOrganizationId],
        allowedIds: [organizationId, otherOrganizationId],
        tenantId,
      })

      const response = await PUT(makePutRequest(false))
      expect(response.status).toBe(200)
      expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: otherOrganizationId }),
      )

      mutationGuard.validateMutation.mockClear()
      resolveOrganizationScopeMock.mockResolvedValueOnce({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId,
      })

      const allOrgsResponse = await PUT(makePutRequest(true))
      expect(allOrgsResponse.status).toBe(200)
      expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: null }),
      )
    })
  })
})
