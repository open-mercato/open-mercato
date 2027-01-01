import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { loadSalesSettings } from '../../../../commands/settings'
import { GET, PUT } from '../route'

const mockCommandBus = { execute: jest.fn() }
const mockGenerator = { peekSequences: jest.fn() }
const mockEm = {}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'commandBus') return mockCommandBus
      if (token === 'salesDocumentNumberGenerator') return mockGenerator
      if (token === 'em') return mockEm
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    runAfterSuccess: jest.fn(async () => {}),
  })),
}))

jest.mock('../../../../commands/settings', () => ({
  loadSalesSettings: jest.fn(),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444'

function makeGetRequest(cookie?: string) {
  return new Request('http://localhost/api/sales/settings/document-numbers', {
    method: 'GET',
    headers: cookie ? { cookie } : undefined,
  })
}

function makePutRequest(bodyOverrides: Record<string, unknown> = {}, cookie?: string) {
  return new Request('http://localhost/api/sales/settings/document-numbers', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({
      orderNumberFormat: 'ORD-{seq}',
      quoteNumberFormat: 'Q-{seq}',
      ...bodyOverrides,
    }),
  })
}

describe('/api/sales/settings/document-numbers authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(false)
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    jest.mocked(loadSalesSettings).mockResolvedValue({
      orderNumberFormat: 'ORD-{seq}',
      quoteNumberFormat: 'Q-{seq}',
    } as never)
    mockGenerator.peekSequences.mockResolvedValue({ order: 5, quote: 2 })
    mockCommandBus.execute.mockResolvedValue({
      result: {
        settingsId: '77777777-7777-4777-8777-777777777777',
        orderNumberFormat: 'ORD-{seq}',
        quoteNumberFormat: 'Q-{seq}',
        nextOrderNumber: 5,
        nextQuoteNumber: 2,
      },
    })
  })

  it.each([
    ['null auth', null],
    ['missing sub', { sub: '', tenantId: TENANT_ID, orgId: HOME_ORG_ID }],
    ['missing tenantId for non-superadmin', { sub: 'user-1', tenantId: null, orgId: HOME_ORG_ID }],
  ])('returns 401 on GET and PUT for %s', async (_label, authValue) => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(authValue as never)

    expect((await GET(makeGetRequest())).status).toBe(401)
    expect((await PUT(makePutRequest())).status).toBe(401)
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when single org is missing without falling back to auth.orgId', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      allowedIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const getRes = await GET(makeGetRequest())
    const putRes = await PUT(makePutRequest())

    expect(getRes.status).toBe(400)
    expect(await getRes.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(putRes.status).toBe(400)
    expect(await putRes.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on explicit __all__ cookie', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'super-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    const getRes = await GET(makeGetRequest('om_selected_org=__all__'))
    const putRes = await PUT(makePutRequest({}, 'om_selected_org=__all__'))

    expect(getRes.status).toBe(400)
    expect(await getRes.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(putRes.status).toBe(400)
    expect(await putRes.json()).toMatchObject({ code: 'organization_scope_required' })
  })

  it.each([
    ['empty allowedIds', { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID }],
    ['empty filterIds', { selectedId: SELECTED_ORG_ID, filterIds: [], allowedIds: [SELECTED_ORG_ID], tenantId: TENANT_ID }],
    ['selectedId outside allowedIds', { selectedId: OTHER_ORG_ID, filterIds: [OTHER_ORG_ID], allowedIds: [SELECTED_ORG_ID], tenantId: TENANT_ID }],
    ['cross-tenant scope for non-superadmin', { selectedId: SELECTED_ORG_ID, filterIds: [SELECTED_ORG_ID], allowedIds: [SELECTED_ORG_ID], tenantId: FOREIGN_TENANT_ID }],
  ])('returns 403 on GET and PUT for %s', async (_label, scopeValue) => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(scopeValue)

    expect((await GET(makeGetRequest())).status).toBe(403)
    expect((await PUT(makePutRequest())).status).toBe(403)
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie when selection is rejected by feature scope', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(true)

    const getRes = await GET(makeGetRequest(`om_selected_org=${SELECTED_ORG_ID}`))
    const putRes = await PUT(makePutRequest({}, `om_selected_org=${SELECTED_ORG_ID}`))

    expect(getRes.status).toBe(403)
    expect(getRes.headers.get('set-cookie')).toBeNull()
    expect(putRes.status).toBe(403)
    expect(putRes.headers.get('set-cookie')).toBeNull()
  })

  it('returns 422 organization_selection_invalid clearing stale cookie on GET only', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const getRes = await GET(makeGetRequest(`om_selected_org=${OTHER_ORG_ID}`))
    expect(getRes.status).toBe(422)
    expect(await getRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(getRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(getRes.headers.get('set-cookie')).toContain('Max-Age=0')

    const putRes = await PUT(makePutRequest({}, `om_selected_org=${OTHER_ORG_ID}`))
    expect(putRes.status).toBe(422)
    expect(await putRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['mismatched organizationId', { organizationId: HOME_ORG_ID }, 403],
    ['mismatched organization_id', { organization_id: HOME_ORG_ID }, 403],
    ['mismatched tenantId', { tenantId: FOREIGN_TENANT_ID }, 403],
    ['mismatched tenant_id', { tenant_id: FOREIGN_TENANT_ID }, 403],
    ['non-string organizationId', { organizationId: 123 }, 400],
    ['blank organizationId', { organizationId: '  ' }, 400],
    ['non-string tenantId', { tenantId: false }, 400],
    ['blank tenant_id', { tenant_id: '' }, 400],
  ])('rejects PUT body with %s (%i)', async (_label, bodyOverrides, expectedStatus) => {
    const response = await PUT(makePutRequest(bodyOverrides))

    expect(response.status).toBe(expectedStatus)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('resolves superadmin default home org via validated scope when no cookie is present', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'super-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    jest.mocked(resolveOrganizationScopeForRequest)
      .mockResolvedValueOnce({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_ID,
      })
      .mockResolvedValueOnce({
        selectedId: HOME_ORG_ID,
        filterIds: [HOME_ORG_ID],
        allowedIds: null,
        tenantId: TENANT_ID,
      })

    const getRes = await GET(makeGetRequest())

    expect(getRes.status).toBe(200)
    expect(loadSalesSettings).toHaveBeenCalledWith(mockEm, {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
    })
  })

  it('rejects superadmin switched to a foreign tenant without an explicit organization selection (400 organization_scope_required)', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'super-1',
      tenantId: FOREIGN_TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    } as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: FOREIGN_TENANT_ID,
    })

    const getRes = await GET(makeGetRequest())

    expect(getRes.status).toBe(400)
    expect(await getRes.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(loadSalesSettings).not.toHaveBeenCalled()
  })

  it('scopes GET and PUT to the authorized selected organization without falling back to raw auth.orgId', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: null,
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const getRes = await GET(makeGetRequest())
    expect(getRes.status).toBe(200)
    expect(loadSalesSettings).toHaveBeenCalledWith(mockEm, {
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
    })
    expect(mockGenerator.peekSequences).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
    })

    const putRes = await PUT(makePutRequest())
    expect(putRes.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: {
          tenantId: TENANT_ID,
          organizationId: SELECTED_ORG_ID,
          userId: 'user-1',
        },
      }),
    )
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'sales.settings.save',
      expect.objectContaining({
        input: expect.objectContaining({
          tenantId: TENANT_ID,
          organizationId: SELECTED_ORG_ID,
        }),
        ctx: expect.objectContaining({
          selectedOrganizationId: SELECTED_ORG_ID,
          organizationIds: [SELECTED_ORG_ID],
          auth: expect.objectContaining({
            tenantId: TENANT_ID,
            orgId: SELECTED_ORG_ID,
          }),
        }),
      }),
    )
  })
})
