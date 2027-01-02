/** @jest-environment node */
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { loadSalesSettings } from '../../../../commands/settings'
import { ensureSalesDictionary } from '../../../../lib/dictionaries'
import { GET, PUT } from '../route'

const mockCommandBus = { execute: jest.fn() }
const mockEm = { find: jest.fn() }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'commandBus') return mockCommandBus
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

jest.mock('../../../../lib/dictionaries', () => ({
  ensureSalesDictionary: jest.fn(),
}))

const USER_ID = '33333333-3333-4333-8333-333333333333'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_ORG_ID = '55555555-5555-4555-8555-555555555555'

function makeGetRequest(cookie?: string) {
  return new Request('http://localhost/api/sales/settings/order-editing', {
    method: 'GET',
    headers: cookie ? { cookie } : undefined,
  })
}

function makePutRequest(bodyOverrides: Record<string, unknown> = {}, cookie?: string) {
  return new Request('http://localhost/api/sales/settings/order-editing', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({
      orderCustomerEditableStatuses: ['draft'],
      orderAddressEditableStatuses: ['draft', 'confirmed'],
      ...bodyOverrides,
    }),
  })
}

describe('/api/sales/settings/order-editing authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(false)
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    jest.mocked(loadSalesSettings).mockResolvedValue({
      orderCustomerEditableStatuses: ['draft'],
      orderAddressEditableStatuses: ['draft'],
      orderNumberFormat: 'ORD-{seq}',
      quoteNumberFormat: 'Q-{seq}',
    } as never)
    jest.mocked(ensureSalesDictionary).mockResolvedValue({ id: 'dict-1' } as never)
    mockEm.find.mockResolvedValue([
      { id: '77777777-7777-4777-8777-777777777777', value: 'draft', label: 'Draft' },
    ])
    mockCommandBus.execute.mockResolvedValue({
      result: {
        orderCustomerEditableStatuses: ['draft'],
        orderAddressEditableStatuses: ['draft', 'confirmed'],
      },
    })
  })

  it.each([
    ['null auth', null],
    ['missing sub', { sub: '', tenantId: TENANT_ID, orgId: HOME_ORG_ID }],
    ['missing tenantId for non-superadmin', { sub: USER_ID, tenantId: null, orgId: HOME_ORG_ID }],
  ])('returns 401 on GET and PUT for %s', async (_label, authValue) => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(authValue as never)

    expect((await GET(makeGetRequest())).status).toBe(401)
    expect((await PUT(makePutRequest())).status).toBe(401)
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid and clears om_selected_org on GET when selectionRejected is true', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const response = await GET(makeGetRequest(`om_selected_org=${OTHER_ORG_ID}`))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    expect(loadSalesSettings).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid without clearing cookie on PUT when selectionRejected is true', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const response = await PUT(makePutRequest({}, `om_selected_org=${OTHER_ORG_ID}`))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie on GET and PUT when selectionRejected is caused by feature scope', async () => {
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(true)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const getRes = await GET(makeGetRequest(`om_selected_org=${HOME_ORG_ID}`))
    const putRes = await PUT(makePutRequest({}, `om_selected_org=${HOME_ORG_ID}`))

    expect(getRes.status).toBe(403)
    expect(putRes.status).toBe(403)
    expect(getRes.headers.get('set-cookie')).toBeNull()
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['empty allowedIds', { selectedId: null, filterIds: [HOME_ORG_ID], allowedIds: [], tenantId: TENANT_ID }],
    ['empty filterIds', { selectedId: null, filterIds: [], allowedIds: [HOME_ORG_ID], tenantId: TENANT_ID }],
  ])('returns 403 on GET and PUT for explicitly empty scope (%s)', async (_label, scope) => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(scope)

    expect((await GET(makeGetRequest())).status).toBe(403)
    expect((await PUT(makePutRequest())).status).toBe(403)
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on GET and PUT when om_selected_org=__all__', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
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
    await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(putRes.status).toBe(400)
    await expect(putRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 403 instead of falling back to home auth.orgId when unselected home org is outside allowed org scope (#13898)', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const getRes = await GET(makeGetRequest())
    const putRes = await PUT(makePutRequest())

    expect(getRes.status).toBe(403)
    expect(putRes.status).toBe(403)
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when selectedId is null and home org is missing for non-superadmin', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const getRes = await GET(makeGetRequest())
    const putRes = await PUT(makePutRequest())

    expect(getRes.status).toBe(400)
    await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(putRes.status).toBe(400)
    await expect(putRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on __all__ cookie for non-superadmin whose home org is outside allowed scope', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const getRes = await GET(makeGetRequest('om_selected_org=__all__'))
    const putRes = await PUT(makePutRequest({}, 'om_selected_org=__all__'))

    expect(getRes.status).toBe(400)
    await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(putRes.status).toBe(400)
    await expect(putRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 403 on GET and PUT when non-superadmin scope tenantId differs from auth tenantId', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: FOREIGN_TENANT_ID,
    })

    expect((await GET(makeGetRequest())).status).toBe(403)
    expect((await PUT(makePutRequest())).status).toBe(403)
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['forged organizationId', { organizationId: HOME_ORG_ID }, 403],
    ['forged organization_id', { organization_id: HOME_ORG_ID }, 403],
    ['forged tenantId', { tenantId: FOREIGN_TENANT_ID }, 403],
    ['forged tenant_id', { tenant_id: FOREIGN_TENANT_ID }, 403],
    ['empty organizationId', { organizationId: '' }, 400],
    ['non-string tenantId', { tenantId: 42 }, 400],
    ['conflicting organizationId and organization_id', { organizationId: SELECTED_ORG_ID, organization_id: HOME_ORG_ID }, 400],
    ['conflicting tenantId and tenant_id', { tenantId: TENANT_ID, tenant_id: FOREIGN_TENANT_ID }, 400],
  ])('rejects PUT with %s (%i)', async (_label, bodyOverrides, expectedStatus) => {
    const response = await PUT(makePutRequest(bodyOverrides))

    expect(response.status).toBe(expectedStatus)
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('scopes GET and PUT to the selected authorized org and passes narrowed command context', async () => {
    const getRes = await GET(makeGetRequest(`om_selected_org=${SELECTED_ORG_ID}`))
    expect(getRes.status).toBe(200)
    expect(loadSalesSettings).toHaveBeenCalledWith(mockEm, {
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
    })
    expect(ensureSalesDictionary).toHaveBeenCalledWith({
      em: mockEm,
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      kind: 'order-status',
    })

    const putRes = await PUT(makePutRequest({}, `om_selected_org=${SELECTED_ORG_ID}`))
    expect(putRes.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: {
        tenantId: TENANT_ID,
        organizationId: SELECTED_ORG_ID,
        userId: USER_ID,
      },
      input: expect.objectContaining({
        resourceId: SELECTED_ORG_ID,
      }),
    }))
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
          organizationScope: expect.objectContaining({
            tenantId: TENANT_ID,
            selectedId: SELECTED_ORG_ID,
            allowedIds: [SELECTED_ORG_ID],
            filterIds: [SELECTED_ORG_ID],
          }),
        }),
      }),
    )
  })

  it('denies superadmin cross-tenant default fallback when actorTenantId differs from target tenantId without cookie', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: FOREIGN_TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: HOME_ORG_ID,
      isSuperAdmin: true,
    } as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: FOREIGN_TENANT_ID,
    })

    const getRes = await GET(makeGetRequest())
    const putRes = await PUT(makePutRequest())

    expect(getRes.status).toBe(400)
    await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(putRes.status).toBe(400)
    await expect(putRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(loadSalesSettings).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('allows superadmin without cookie to fall back to validated home organization', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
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

    const response = await GET(makeGetRequest())

    expect(response.status).toBe(200)
    expect(loadSalesSettings).toHaveBeenCalledWith(mockEm, {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
    })
  })
})
